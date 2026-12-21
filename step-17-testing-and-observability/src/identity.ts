import { AsyncLocalStorage } from "node:async_hooks";
import type { JWTPayload } from "jose";
import type { Role } from "./auth";

/**
 * Who is calling, as the server trusts it: resolved once per request from the
 * VERIFIED access token plus a fresh membership lookup in D1. Tools, resources
 * and prompts read it from here. Nothing the model or the client sends (tool
 * arguments, headers, query strings) can set or change it.
 */
export interface Identity {
  /** The token's `sub`: the signed-in user. */
  userId: string;
  /** The token's `org_id`: the company chosen when the user connected. */
  orgId: string;
  /** The user's CURRENT role in that company, read from D1 on this request. */
  role: Role;
  /** The token's `azp`: the OAuth client (Claude, ChatGPT, ...). For logs only. */
  clientId: string;
  /** The token's `scope`: what the user allowed this connection to do (step 16, guard.ts). */
  scopes: string[];
}

const storage = new AsyncLocalStorage<Identity>();

/** Runs `fn` with `identity` as the caller for everything it does. */
export function runAs<T>(identity: Identity, fn: () => T): T {
  return storage.run(identity, fn);
}

/** The caller of the current request, or undefined outside an authenticated request. */
export function currentIdentity(): Identity | undefined {
  return storage.getStore();
}

/** Same, but fails closed: code that needs a caller never runs without one. */
export function requireIdentity(): Identity {
  const identity = storage.getStore();
  if (!identity) throw new Error("No authenticated caller for this request");
  return identity;
}

/** A stable key for "this user in this company", used to scope storage and notifications. */
export const identityKey = (identity: Pick<Identity, "orgId" | "userId">) =>
  `org:${identity.orgId}:user:${identity.userId}`;

export type IdentityResult =
  | { ok: true; identity: Identity }
  | { ok: false; status: 401 | 403; error: string; description: string };

// IDs Better Auth generates: letters, digits, '-' and '_'. Anything else in a
// claim is refused rather than built into a storage key.
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** Turns a membership row's role (possibly "admin,member") into this step's role. */
export function roleFrom(raw: string): Role | null {
  const roles = raw.split(",").map((r) => r.trim());
  if (roles.includes("admin") || roles.includes("owner")) return "admin";
  if (roles.includes("member")) return "member";
  return null;
}

/**
 * The user's role in the company RIGHT NOW, or null when they are not a member. Requests ask
 * on every call, and background work (step 12 on) asks again before it writes.
 */
export async function currentRole(db: D1Database, orgId: string, userId: string): Promise<Role | null> {
  const row = await db
    .prepare('SELECT "role" FROM "member" WHERE "organizationId" = ?1 AND "userId" = ?2 LIMIT 1')
    .bind(orgId, userId)
    .first<{ role: string }>();
  return row ? roleFrom(row.role) : null;
}

/**
 * Resolves the caller from claims that requireMcpAuth has ALREADY verified
 * (signature, issuer, audience = this /mcp resource, expiry, azp present).
 *
 * The role is not taken from the token: it is looked up now, so removing a
 * member or changing their role takes effect on their very next request.
 */
export async function resolveIdentity(db: D1Database, claims: JWTPayload): Promise<IdentityResult> {
  const userId = claims.sub;
  const orgId = claims.org_id;
  const clientId = claims.azp;

  if (typeof userId !== "string" || !ID_PATTERN.test(userId) || typeof clientId !== "string") {
    return { ok: false, status: 401, error: "invalid_token", description: "The access token has no valid subject." };
  }
  if (typeof orgId !== "string" || !ID_PATTERN.test(orgId)) {
    return {
      ok: false,
      status: 401,
      error: "invalid_token",
      description: "The access token names no company. Reconnect the server and choose a company.",
    };
  }

  const role = await currentRole(db, orgId, userId);
  if (!role) {
    return {
      ok: false,
      status: 403,
      error: "forbidden",
      description:
        "You are not a member of the company this connection was made for. Ask its admin, or reconnect and choose another company.",
    };
  }

  const scopes = typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [];
  return { ok: true, identity: { userId, orgId, role, clientId, scopes } };
}
