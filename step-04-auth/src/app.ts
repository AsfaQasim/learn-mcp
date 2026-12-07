import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { AUTH_BASE_PATH, createAuth, mcpResourceFor, type Auth } from "./auth";
import {
  currentIdentity,
  identityKey,
  requireIdentity,
  resolveIdentity,
  runAs,
  type IdentityResult,
} from "./identity";
import { renderPage, type PageName } from "./pages";
import { createServer } from "./server";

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
 */

export interface AppOptions {
  /** Injectable for tests: the transport used to fetch Client ID Metadata Documents. */
  cimdFetch?: typeof fetch;
}

const PAGES: Record<string, PageName> = {
  "/sign-in": "sign-in",
  "/select-company": "select-company",
  "/consent": "consent",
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
    });

  // One MCP handler per caller ("org:<orgId>:user:<userId>"), kept in a small
  // per-isolate cache. Why not one handler for everyone: a handler's
  // notify.resourcesChanged() reaches EVERY subscriptions/listen stream open on
  // it, so with one shared handler, user A saving a note would ping user B (in
  // any company). With a handler per caller, a notification reaches only that
  // caller's own streams. The handlers hold routing config and open listen
  // streams, never notes: every note is in KV. An evicted handler only means an
  // open stream misses a hint; clients still see changes when they re-list.
  type Handler = ReturnType<typeof createMcpHandler>;
  const handlers = new Map<string, Handler>();
  const MAX_HANDLERS = 500;

  const handlerFor = (key: string): Handler => {
    const cached = handlers.get(key);
    if (cached) {
      // Move to the end: the Map's insertion order is the eviction order.
      handlers.delete(key);
      handlers.set(key, cached);
      return cached;
    }
    const handler: Handler = createMcpHandler(
      () => {
        // The factory runs for every request, inside runAs(), so each request's
        // McpServer is built for exactly one verified caller: this handler's.
        const identity = requireIdentity();
        if (identityKey(identity) !== key) throw new Error("Handler used for the wrong caller");
        return createServer(env.NOTES, {
          identity,
          authDb: env.AUTH_DB,
          onNotesChanged: () => handler.notify.resourcesChanged(),
        });
      },
      { route: "/mcp" },
    );
    handlers.set(key, handler);
    if (handlers.size > MAX_HANDLERS) {
      const oldest = handlers.keys().next().value;
      if (oldest !== undefined) handlers.delete(oldest);
    }
    return handler;
  };

  // Answers CORS preflights only; it never builds a server (no token, no caller).
  const preflight = createMcpHandler(
    () => {
      throw new Error("Preflight handler must not serve MCP requests");
    },
    { route: "/mcp" },
  );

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
        const identity = result.identity;
        return runAs(identity, () => handlerFor(identityKey(identity))(request, env, ctx));
      },
      { resource },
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

      const page = PAGES[path];
      if (page && request.method === "GET") return renderPage(page);

      if (path === "/" && request.method === "GET") {
        return new Response("Stockroom notes MCP server (step 04). Connect an MCP client to /mcp.\n", {
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
      return new Response("Not Found", { status: 404 });
    },
  };
}

export type App = ReturnType<typeof createApp>;
