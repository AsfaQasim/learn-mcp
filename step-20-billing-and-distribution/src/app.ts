import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { adapterOf, AUTH_BASE_PATH, createAuth, mcpResourceFor, type Auth } from "./auth";
import { emailSender, type EmailBindings } from "./email";
import { embedderFor } from "./embed";
import { currentIdentity, requireIdentity, resolveIdentity, runAs, type Identity, type IdentityResult } from "./identity";
import { renderPage, type PageName } from "./pages";
import { SCOPES } from "./scopes";
import { handleWebhook, NotAllowed, paymentPage, readUpgradeLink, upgradeLink } from "./billing";
import { companyPlan } from "./plans";
import { createServer } from "./server";
import { stripeClient } from "./stripe";
import { companyUsageOf } from "./usage";
import { logIfNotArrived } from "./audit";
import { POLICY } from "./guard";
import { inSpan } from "./spans";
import { requireTenant, resolveTenant, runAsTenant, tenantData, TenantResolutionError } from "./tenant";
import { userStateOf } from "./user-state";

/** The request as the tools may see it: everything but the caller's access token. */
export function withoutToken(request: Request): Request {
  const headers = new Headers(request.headers);
  headers.delete("authorization");
  return new Request(request, { headers });
}

/**
 * The whole Worker in one place:
 *
 *   /api/auth/*          Better Auth: sign-in, OAuth (authorize, token, consent,
 *                        register), JWKS, organizations
 *   /.well-known/*       OAuth discovery: protected-resource metadata (RFC 9728)
 *                        and authorization-server metadata (RFC 8414 / OIDC)
 *   /sign-in, /consent,
 *   /select-company      the pages the OAuth flow sends the browser to
 *   /mcp                 the MCP server, only with a valid access token
 *   /upgrade             step 20: a sealed link from the chat, which goes on to Stripe's page
 *   /billing/*           where Stripe sends the customer back to
 *   /stripe/webhook      signed messages from Stripe, the only thing that changes a plan
 */

export interface AppOptions {
  /** Injectable for tests: the transport used to fetch Client ID Metadata Documents. */
  cimdFetch?: typeof fetch;
  /** Injectable for tests: the transport used to talk to Stripe. */
  stripeFetch?: typeof fetch;
}

const text = (status: number, body: string) => new Response(`${body}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

const PAGES: Record<string, PageName> = {
  "/sign-in": "sign-in",
  "/select-company": "select-company",
  "/consent": "consent",
  "/accept-invitation": "accept-invitation",
};

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
}

/** The answer when a verified token still can't be used (no company, or no longer a member). */
function identityFailure(result: Extract<IdentityResult, { ok: false }>, baseUrl: string): Response {
  const body = { jsonrpc: "2.0", error: { code: -32000, message: result.description }, id: null };
  if (result.status === 401) {
    // Same challenge shape as requireMcpAuth's, so the client knows to sign in again.
    const metadata = `${baseUrl}/.well-known/oauth-protected-resource/mcp`;
    return json(401, body, {
      "www-authenticate": `Bearer error="invalid_token", error_description="${result.description}", resource_metadata="${metadata}"`,
    });
  }
  return json(403, body);
}

/** Logs which client-registration method a client used, as evidence (no secrets: client IDs are public). */
function logRegistration(url: URL, request: Request): void {
  if (url.pathname === `${AUTH_BASE_PATH}/oauth2/register` && request.method === "POST") {
    console.log(JSON.stringify({ event: "oauth_client_registration", method: "dcr" }));
  }
  if (url.pathname === `${AUTH_BASE_PATH}/oauth2/authorize`) {
    const clientId = url.searchParams.get("client_id") ?? "";
    const method = clientId.startsWith("https://") ? "cimd" : "registered_client_id";
    console.log(
      JSON.stringify({ event: "oauth_authorize", method, ...(method === "cimd" ? { clientIdUrl: clientId } : {}) }),
    );
  }
}

export function createApp(env: Env, options: AppOptions = {}) {
  const baseUrl = env.BETTER_AUTH_URL.replace(/\/+$/, "");
  const resource = mcpResourceFor(baseUrl);

  // A NEW Better Auth instance for every request, as Better Auth advises for
  // Workers. betterAuth() starts an initialisation promise as soon as it is
  // built; with Workers' cross-request promise rule, a promise started in one
  // request can never settle in another. A shared instance created during a
  // request that did not wait for it (a 404, a page, a proxy ping) broke every
  // later request with "This promise was created by a request that has since
  // ended". Building one per request costs a little CPU and keeps each request
  // self-contained. (resourceSeedScope "process" in auth.ts avoids re-seeding.)
  const makeAuth = (): Auth =>
    createAuth({
      baseUrl,
      secret: env.BETTER_AUTH_SECRET,
      database: env.AUTH_DB,
      cimdFetch: options.cimdFetch,
      // The email setup is read here, because only app.ts reads secrets (src/email.ts). Built per
      // email, so a missing setup fails only the "send me the link" request.
      sendEmail: async (message) => {
        const mail: EmailBindings = env;
        return emailSender({ baseUrl, provider: mail.EMAIL_PROVIDER, from: mail.EMAIL_FROM, brevoApiKey: mail.BREVO_API_KEY, binding: mail.EMAIL, outbox: env.TENANT_CACHE })(message);
      },
    });

  // Read as text: the generated type knows only the value in today's config.
  const linksOff = (env.UPGRADE_LINKS as string) === "off";
  const stripe = () => stripeClient(env.STRIPE_SECRET_KEY, options.stripeFetch);

  /** Opens a link from upgradeLink(). The link says who; the role is asked again before anything is made. */
  const openUpgradeLink = async (url: URL): Promise<Response> => {
    if (linksOff) return text(404, "Not Found");
    const link = readUpgradeLink(env.CONFIRMATION_KEY, url.searchParams.get("t") ?? "");
    if (!link) return text(400, "This link has expired. Ask for a new one in the chat.");
    try {
      const page = await paymentPage(env, stripe(), link, link.plan, baseUrl);
      return new Response(null, { status: 303, headers: { location: page, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
    } catch (error) {
      if (error instanceof NotAllowed) return text(403, error.message);
      console.error(JSON.stringify({ event: "checkout_failed", message: error instanceof Error ? error.message : "unknown" }));
      return text(503, "The payment page is not available right now. Nothing was charged. Try again in a minute.");
    }
  };

  // One stateless MCP handler for everyone, created once. Step 04 kept one
  // handler per caller only so resource-change notifications reached just
  // that caller; this step has no resources or notifications, so one is enough.
  // The handler holds routing config only, never data: every sale is in Neon.
  // Its factory runs for EVERY request, inside runAs(), so each request's
  // McpServer is built for exactly one verified caller.
  const mcpHandler = createMcpHandler(
    () => {
      const { ctx, data } = requireTenant();
      return createServer({
        tenant: ctx,
        scopes: requireIdentity().scopes,
        data,
        authDb: env.AUTH_DB,
        authAdapter: () => adapterOf(makeAuth()),
        cache: env.TENANT_CACHE,
        baseUrl,
        embedder: () => {
          const embedder = embedderFor(env);
          return { ...embedder, embed: (texts) => inSpan("ai.embed", { request_id: ctx.requestId, texts: texts.length }, () => embedder.embed(texts)) };
        },
        // Step 11: the user's own Durable Object, named from the verified company and user.
        userState: () => userStateOf(env.USER_STATE, ctx),
        // Step 12: where bulk_import_orders sends its rows.
        importQueue: env.ORDER_IMPORTS,
        // Step 13: where start_sales_report starts its runs.
        reportWorkflow: env.SALES_REPORT,
        confirmationKey: env.CONFIRMATION_KEY,
        callLimit: env.CALL_LIMIT,
        // Step 20: the company's plan, its usage counter, and the way to Stripe.
        billing: {
          plan: () => companyPlan(env, ctx),
          usage: companyUsageOf(env.COMPANY_USAGE, ctx),
          upgradeLink: linksOff ? null : (plan) => upgradeLink(env.CONFIRMATION_KEY, baseUrl, ctx, plan),
          paymentPage: (plan) => paymentPage(env, stripe(), ctx, plan, baseUrl),
        },
        // Step 15: where events are queued, and where each subscriber's subscriptions live.
        events: env,
      });
    },
    { route: "/mcp" },
  );

  // Answers CORS preflights only; it never builds a server (no token, no caller).
  const preflight = createMcpHandler(
    () => {
      throw new Error("Preflight handler must not serve MCP requests");
    },
    { route: "/mcp" },
  );

  // What the SDK's per-tool scope check reads (guard.ts). Only the scopes and the client ID go in,
  // from the token verified above. The token itself stays out, here and in the request a tool can
  // look at (withoutToken): no tool needs it, and a tool that cannot see it cannot pass it on.
  const withScopes = (ctx: ExecutionContext, identity: Identity): ExecutionContext =>
    Object.assign(Object.create(ctx) as ExecutionContext, {
      waitUntil: (work: Promise<unknown>) => ctx.waitUntil(work),
      props: {},
      auth: { token: "not-forwarded", audience: resource, scope: identity.scopes, clientId: identity.clientId },
    });

  // Verifies the bearer token's signature (against this server's own keys),
  // issuer, audience (= this /mcp resource), expiry and azp. Anything else gets
  // 401 with a WWW-Authenticate header pointing at the protected-resource
  // metadata. Only then is the caller resolved and the MCP request served.
  const protectedMcp = (ctx: ExecutionContext) =>
    requireMcpAuth(
      makeAuth(),
      async (request, claims) => {
        const result = await resolveIdentity(env.AUTH_DB, claims);
        if (!result.ok) return identityFailure(result, baseUrl);
        // One tenant context per request: company, user, current role, tier and a request
        // ID. The tenant router picks the company's database once, here.
        let tenant;
        try {
          tenant = await resolveTenant(env, result.identity, crypto.randomUUID());
        } catch (error) {
          const message = error instanceof TenantResolutionError ? error.message : "tenant directory unavailable";
          console.error(JSON.stringify({ event: "tenant_resolution_failed", message }));
          // Fail closed: no tier, no data access. 503 tells the client to retry later.
          return json(503, { jsonrpc: "2.0", error: { code: -32000, message: "The server cannot reach your company's data right now. Try again in a minute." }, id: null });
        }
        const data = tenantData(env, tenant.ctx, tenant.placement);
        // A copy for the log line of a call that no tool ever sees (audit.ts).
        const copy = request.method === "POST" ? withoutToken(request.clone() as Request) : null;
        const started = performance.now();
        const response = await runAs(result.identity, () => runAsTenant(tenant.ctx, data, () => mcpHandler(withoutToken(request), env, withScopes(ctx, result.identity))));
        if (copy) ctx.waitUntil(logIfNotArrived(tenant.ctx, copy, response.clone(), (name) => name in POLICY, started).catch(() => {}));
        return response;
      },
      // Without the read scope a connection can do nothing here. The 401 and 403 challenges name
      // every scope, so an app can ask the user for all it needs in one go.
      { resource, requiredScopes: [SCOPES.read], challengeScopes: Object.values(SCOPES) },
    );

  return {
    /** A fresh auth instance (server-side APIs for tests and scripts). */
    get auth(): Auth {
      return makeAuth();
    },
    resource,
    async fetch(request: Request, ctx: ExecutionContext): Promise<Response> {
      const url = new URL(request.url);
      const path = url.pathname;

      if (path === "/mcp") {
        // A CORS preflight carries no token and reaches no tool: let the MCP
        // handler answer it. Every other method needs a valid token.
        if (request.method === "OPTIONS") return preflight(request, env, ctx);
        // Defensive: no identity may leak in from an outer context.
        if (currentIdentity()) return json(500, { error: "unexpected_identity" });
        return protectedMcp(ctx)(request);
      }

      if (path.startsWith(`${AUTH_BASE_PATH}/`) || path.startsWith("/.well-known/")) {
        logRegistration(url, request);
        return makeAuth().handler(request);
      }

      // No token here: the signature is the proof, and it is checked before anything is read.
      if (path === "/stripe/webhook" && request.method === "POST") return handleWebhook(request, env, env.STRIPE_WEBHOOK_SECRET);
      if (path === "/upgrade" && request.method === "GET") return openUpgradeLink(url);
      if (path === "/billing/done") return text(200, "Thank you. Your plan changes as soon as Stripe confirms it, usually within seconds. You can go back to your chat.");
      if (path === "/billing/cancelled") return text(200, "Nothing was charged and your plan has not changed. You can go back to your chat.");

      const page = PAGES[path];
      if (page && request.method === "GET") return renderPage(page);

      if (path === "/" && request.method === "GET") {
        return new Response("Stockroom sales MCP server (step 20). Connect an MCP client to /mcp.\n", {
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
      return new Response("Not Found", { status: 404 });
    },
  };
}

export type App = ReturnType<typeof createApp>;
