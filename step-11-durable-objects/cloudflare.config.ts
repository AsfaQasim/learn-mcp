import { bindings, defineConfig, exports } from "cf/config";

// The Worker's whole configuration, typed. `cf dev`, `cf deploy`, `cf workers types` and the
// Vitest plugin all read this file. Nothing here is a secret: IDs only name resources.
export default defineConfig({
  // Step 11 lives on a second free Cloudflare account, because the first one is close to its
  // limit of 10 Hyperdrive configs (docs/costs-and-cleanup.md). Pinning the account makes a
  // command run with the wrong sign-in fail instead of deploying to the first account.
  accountId: "d1d3e012ff010f5bd9dee78c034d0562",
  worker: {
    // Each step deploys as its own Worker, so earlier steps stay live while graded.
    name: "learn-mcp-step-11",
    entrypoint: "src/index.ts",
    // The day this step was created, in UTC. No Node.js compatibility flag is needed: it is
    // on by default for compatibility dates from 2026-08-04.
    compatibilityDate: "2026-12-11",
    env: {
      // The Worker's public origin. Better Auth uses it as the OAuth issuer base, and the MCP
      // resource (the token audience) is this URL plus /mcp. Local dev overrides it in .dev.vars.
      BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-11.asfaqasim-mcp2.workers.dev"),
      // Signs sessions and encrypts the token signing key. Only its name is here; the value is
      // uploaded with the first deploy, so no request can ever run without it.
      BETTER_AUTH_SECRET: bindings.secret(),
      // Which service sends the verification email (src/email.ts). "none" until one is set up:
      // invitations then can't be accepted, because no address can be verified.
      EMAIL_PROVIDER: bindings.text("none"),
      // real: embeddings from bge-m3 on Workers AI. test: a deterministic local embedder
      // (tests and CI only, no network).
      EMBEDDINGS_MODE: bindings.text("real"),
      // D1 holds auth data only: users, sessions, companies, members, invitations, OAuth
      // clients, tokens and signing keys. Its migrations are in migrations/ (db:migrate:*).
      AUTH_DB: bindings.d1({ name: "learn-mcp-step-11-auth", id: "b35ed5bc-4d7a-429b-bdf3-ad9145b6d850" }),
      // Per-company settings and the tenant tier, cached under company-scoped keys
      // (org:<orgId>:settings, org:<orgId>:tenant). Neon stays the source of truth.
      TENANT_CACHE: bindings.kv({ id: "f6c47461bbad4a3d9bb445112b3c7ebf" }),
      // Workers AI, for bge-m3 embeddings (@cf/baai/bge-m3, 1,024 dimensions). Never called in tests.
      AI: bindings.ai({}),
      // Business data lives in Neon, reached ONLY through Hyperdrive, as the connector role
      // (stockroom_app: no BYPASSRLS, no schema rights), with query caching OFF. The tenant
      // router (src/tenant.ts) picks the binding per company:
      //   HYPERDRIVE             the shared database (stockroom), kept apart by row-level security
      //   HYPERDRIVE_ENTERPRISE  the dedicated database (stockroom_enterprise) of the enterprise tier
      // Locally, scripts/dev.ts passes the dev connection strings in environment variables.
      HYPERDRIVE: bindings.hyperdrive({ id: "378efb7b43fa4e9183615cde69458967" }),
      HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({ id: "90e3d6ab418b4dcdad72972d6ff7783e" }),
      // One UserState Durable Object per signed-in user per company (src/user-state.ts), named
      // org:<orgId>:user:<userId>: the draft order and the write rate limit. It runs in this
      // same Worker as /mcp, which stays stateless.
      USER_STATE: bindings.durableObject({ worker: "learn-mcp-step-11", exportName: "UserState" }),
    },
    // SQLite-backed storage: the only kind on Workers Free. This entry creates the class
    // (it replaces Wrangler's `migrations` list).
    exports: {
      UserState: exports.durableObject({ storage: "sqlite" }),
    },
  },
});
