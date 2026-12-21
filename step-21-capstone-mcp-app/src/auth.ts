import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { APIError, betterAuth, type BetterAuthOptions } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { adminAc, memberAc } from "better-auth/plugins/organization/access";
import { createCimdFetch } from "./cimd-fetch";
import { EmailNotConfigured, type SendEmail, verificationEmail } from "./email";
import { SCOPES } from "./scopes";

/**
 * Better Auth: the one authorization server for this MCP server.
 *
 * - mcp() is the OAuth 2.1 provider (authorize, token, consent, metadata). It is
 *   built on oauthProvider(), so oauthProvider() is NOT added as well.
 * - cimd() lets a client identify itself with a Client ID Metadata Document:
 *   its client_id is an HTTPS URL to its own description (preferred by the
 *   2026-07-28 spec).
 * - Dynamic Client Registration stays on only as the fallback the spec still
 *   allows for clients that have not moved to CIMD.
 * - jwt() supplies the signing keys, so access tokens are JWTs bound to this
 *   server's /mcp resource (the audience), checked on every request.
 * - organization() puts every user in a company (tenant) with a role.
 */

export const AUTH_BASE_PATH = "/api/auth";

/** The MCP endpoint is the protected resource: every token's audience. */
export const mcpResourceFor = (baseUrl: string) => `${baseUrl}/mcp`;

/** The two roles this step uses. The plugin's third default role, owner, is not offered. */
export const ROLES = ["admin", "member"] as const;
export type Role = (typeof ROLES)[number];

export interface AuthConfig {
  /** The Worker's public origin, e.g. https://learn-mcp-step-21.<subdomain>.workers.dev */
  baseUrl: string;
  /** BETTER_AUTH_SECRET: signs cookies and the OAuth query, encrypts signing keys. */
  secret: string;
  /** The D1 binding (or, for the schema CLI only, a local SQLite database). */
  database: NonNullable<BetterAuthOptions["database"]>;
  /** Injectable for tests; production uses the Worker's fetch. */
  cimdFetch?: typeof fetch;
  /** Sends the verification email (src/email.ts). Absent in the schema CLI, where nothing is sent. */
  sendEmail?: SendEmail;
}

/**
 * The few database-adapter calls this file makes. Better Auth's adapter type is
 * generic over the full options object, so the helpers below depend on this
 * small structural slice of it instead.
 */
export interface Adapter {
  findOne<T>(query: { model: string; where: { field: string; value: string }[] }): Promise<T | null>;
  findMany<T>(query: {
    model: string;
    where: { field: string; value: string }[];
    sortBy?: { field: string; direction: "asc" | "desc" };
  }): Promise<T[]>;
  create<T>(query: { model: string; data: Record<string, unknown> }): Promise<T>;
  delete(query: { model: string; where: { field: string; value: string }[] }): Promise<void>;
}

/** The adapter of an auth instance, for code outside this file (step 08's company tools). */
export async function adapterOf(auth: { $context: Promise<unknown> }): Promise<Adapter> {
  // Cast: the same structural slice of Better Auth's adapter as above.
  return ((await auth.$context) as { adapter: unknown }).adapter as Adapter;
}

interface MemberRow {
  id: string;
  organizationId: string;
  userId: string;
  role: string;
}

/** Every company the user belongs to, oldest membership first. */
export async function membershipsOf(adapter: Adapter, userId: string): Promise<MemberRow[]> {
  const rows = await adapter.findMany<MemberRow>({
    model: "member",
    where: [{ field: "userId", value: userId }],
    sortBy: { field: "createdAt", direction: "asc" },
  });
  return rows;
}

/**
 * Makes sure the user has a personal company with them as its admin.
 *
 * Idempotent and safe under concurrency: the company's slug is derived from the
 * user ID and the slug column is UNIQUE, so two concurrent calls cannot create
 * two companies. The loser of a race sees the unique-constraint error, reads the
 * winner's row and carries on. D1 has no interactive transactions, so the
 * company and the membership are two writes; if the second one ever failed, the
 * next sign-in repairs it, because this runs on every new session too.
 */
export async function ensurePersonalCompany(
  adapter: Adapter,
  user: { id: string; name?: string | null },
): Promise<string> {
  const slug = `personal-${user.id.toLowerCase()}`;
  const findOrg = () =>
    adapter.findOne<{ id: string }>({ model: "organization", where: [{ field: "slug", value: slug }] });

  let org = await findOrg();
  if (!org) {
    try {
      org = await adapter.create<{ id: string }>({
        model: "organization",
        data: { name: `${user.name?.trim() || "My"} company`.slice(0, 100), slug, createdAt: new Date() },
      });
    } catch (error) {
      org = await findOrg();
      if (!org) throw error;
    }
  }

  const existing = await adapter.findOne<MemberRow>({
    model: "member",
    where: [
      { field: "organizationId", value: org.id },
      { field: "userId", value: user.id },
    ],
  });
  if (!existing) {
    try {
      await adapter.create({
        model: "member",
        data: { organizationId: org.id, userId: user.id, role: "admin", createdAt: new Date() },
      });
    } catch (error) {
      // A concurrent call won the race; the unique (organizationId, userId)
      // index (migration 0002) stopped this duplicate. Anything else is real.
      const now = await adapter.findOne<MemberRow>({
        model: "member",
        where: [
          { field: "organizationId", value: org.id },
          { field: "userId", value: user.id },
        ],
      });
      if (!now) throw error;
    }
  }
  return org.id;
}

export function createAuth(config: AuthConfig) {
  const resource = mcpResourceFor(config.baseUrl);
  // Cast: see the Adapter interface above; the calls are the adapter's public API.
  const adapter = async () => (await auth.$context).adapter as unknown as Adapter;

  const auth = betterAuth({
    appName: "Stockroom",
    baseURL: config.baseUrl,
    basePath: AUTH_BASE_PATH,
    secret: config.secret,
    database: config.database,
    // Only this Worker's own pages may post sign-in forms (CSRF/origin check).
    trustedOrigins: [config.baseUrl],
    telemetry: { enabled: false },
    // Better Auth only rate-limits by default when NODE_ENV is "production",
    // which a Worker does not set, so it is switched on here. The built-in rules
    // allow 3 sign-in or sign-up attempts per 10 seconds per IP. The counters
    // live in each isolate's memory: a brake on password guessing, not a hard
    // global limit (see NOTES.md). On Cloudflare the client's address is in
    // cf-connecting-ip, which the client cannot forge.
    // Asking for a verification email is limited too: each one costs the free email quota.
    rateLimit: { enabled: true, customRules: { "/send-verification-email": { window: 60, max: 3 } } },
    advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },
    // Accounts sign up with email and password, and can sign in before verifying their address:
    // connecting Claude or ChatGPT works as before. A verified address is needed only to accept
    // or decline an invitation to a company (requireEmailVerificationOnInvitation below).
    emailAndPassword: { enabled: true, minPasswordLength: 12, maxPasswordLength: 128, autoSignIn: true },
    // The only way an address becomes verified: its owner opens Better Auth's signed, expiring
    // link, sent by the configured email service (src/email.ts). Nothing marks it verified otherwise.
    emailVerification: {
      sendOnSignUp: false,
      autoSignInAfterVerification: true,
      expiresIn: 3600,
      sendVerificationEmail: async ({ user, url }) => {
        try {
          if (!config.sendEmail) throw new EmailNotConfigured("no email sender in this context");
          await config.sendEmail(verificationEmail(user.email, url));
        } catch (error) {
          // A clear, recoverable message for the page; never the address or the link in a log.
          const message = error instanceof EmailNotConfigured ? error.message : "The verification email could not be sent. Try again in a minute.";
          throw new APIError("SERVICE_UNAVAILABLE", { message });
        }
      },
    },
    // The jwt() plugin's /token route hands out session JWTs signed with the
    // same key as access tokens; MCP access tokens must come only from OAuth.
    disabledPaths: ["/token"],
    databaseHooks: {
      user: {
        create: {
          // First sign-up: create the user's personal company, with them as admin.
          after: async (user) => {
            await ensurePersonalCompany(await adapter(), user);
          },
        },
      },
      session: {
        create: {
          // Every new session starts in a company the user belongs to: the
          // personal one, or their oldest membership. This also repairs a
          // missing personal company (see ensurePersonalCompany).
          before: async (session) => {
            const db = await adapter();
            const memberships = await membershipsOf(db, session.userId);
            let orgId = memberships[0]?.organizationId;
            if (!orgId) {
              const user = await db.findOne<{ id: string; name: string }>({
                model: "user",
                where: [{ field: "id", value: session.userId }],
              });
              orgId = await ensurePersonalCompany(db, user ?? { id: session.userId });
            }
            return { data: { ...session, activeOrganizationId: orgId } };
          },
        },
      },
    },
    plugins: [
      // Signing keys (EdDSA by default) stored in D1, encrypted with the secret.
      // No set-auth-jwt header: session JWTs must not exist beside access tokens.
      jwt({ disableSettingJwtHeader: true }),
      organization({
        // Companies are created for users (their personal one), not by them.
        allowUserToCreateOrganization: false,
        creatorRole: "admin",
        // A company is deleted by Stockroom, not by one of its admins: deleting
        // it would cut every member off and orphan their stock records.
        disableOrganizationDeletion: true,
        // Only admin and member exist, so nobody can be made "owner".
        roles: { admin: adminAc, member: memberAc },
        // The server's own email check (README): an invitation is accepted, declined or opened
        // only by a signed-in user whose VERIFIED email matches the invited address.
        requireEmailVerificationOnInvitation: true,
      }),
      mcp({
        resource,
        loginPage: "/sign-in",
        consentPage: "/consent",
        // Sign-in scopes, and (step 16) what the connection may do: read, add, administer. The
        // role still decides what the USER may do (src/guard.ts).
        scopes: ["openid", "profile", "email", "offline_access", ...Object.values(SCOPES)],
        // Fallback for clients without CIMD. Open registration is what the spec's
        // DCR means for public clients (PKCE stays required); CIMD is preferred.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        // On Workers each isolate builds its own auth instance: seed the resource
        // row once per isolate, not on every request.
        resourceSeedScope: "process",
        // After sign-in and before consent, the user picks which company this
        // connection is for, whenever they belong to more than one.
        postLogin: {
          page: "/select-company",
          shouldRedirect: async ({ user, session, isContinuation }) => {
            const memberships = await membershipsOf(await adapter(), user.id);
            const active = session.activeOrganizationId as string | null | undefined;
            const activeIsMine = memberships.some((m) => m.organizationId === active);
            if (!activeIsMine) return true;
            // isContinuation is client-controlled, so it only skips the page
            // once the active company has been checked as a real membership.
            return memberships.length > 1 && !isContinuation;
          },
          // The chosen company becomes the consent's reference ID, and so the
          // org_id claim of every token issued under it (including refreshes).
          consentReferenceId: async ({ user, session }) => {
            const active = session.activeOrganizationId as string | null | undefined;
            const memberships = await membershipsOf(await adapter(), user.id);
            if (!active || !memberships.some((m) => m.organizationId === active)) {
              throw new APIError("FORBIDDEN", { message: "Choose a company you belong to before connecting." });
            }
            return active;
          },
        },
        customAccessTokenClaims: async ({ referenceId }) => (referenceId ? { org_id: referenceId } : {}),
      }),
      cimd({
        fetchClientMetadataResource: createCimdFetch(config.cimdFetch),
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  });
  return auth;
}

export type Auth = ReturnType<typeof createAuth>;
