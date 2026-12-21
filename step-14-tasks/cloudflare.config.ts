import { bindings, defineConfig, exports, triggers } from "cf/config";

// The Worker's whole configuration, typed. `cf dev`, `cf deploy`, `cf workers types` and the
// Vitest plugin all read this file. Nothing here is a secret: IDs only name resources.
export default defineConfig({
  // Steps 11 on live on a second free Cloudflare account, because the first one is close to its
  // limit of 10 Hyperdrive configs (docs/costs-and-cleanup.md). Pinning the account makes a
  // command run with the wrong sign-in fail instead of deploying to the first account.
  accountId: "d1d3e012ff010f5bd9dee78c034d0562",
  worker: {
    // Each step deploys as its own Worker, so earlier steps stay live while graded.
    name: "learn-mcp-step-14",
    entrypoint: "src/index.ts",
    // The day this step was created, in UTC. No Node.js compatibility flag is needed: it is
    // on by default for compatibility dates from 2026-08-04.
    compatibilityDate: "2026-12-12",
    env: {
      // The Worker's public origin. Better Auth uses it as the OAuth issuer base, and the MCP
      // resource (the token audience) is this URL plus /mcp. Local dev overrides it in .dev.vars.
      BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-14.asfaqasim-mcp2.workers.dev"),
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
      AUTH_DB: bindings.d1({ name: "learn-mcp-step-14-auth", id: "b0c17d33-b0e1-44f9-8b6b-d3a76dcb5bde" }),
      // Per-company settings and the tenant tier, cached under company-scoped keys
      // (org:<orgId>:settings, org:<orgId>:tenant). Neon stays the source of truth.
      TENANT_CACHE: bindings.kv({ id: "7d397b38ec5748bdb53b131e540a64b8" }),
      // Workers AI, for bge-m3 embeddings (@cf/baai/bge-m3, 1,024 dimensions). Never called in tests.
      AI: bindings.ai({}),
      // Business data lives in Neon, reached ONLY through Hyperdrive, as the connector role
      // (stockroom_app: no BYPASSRLS, no schema rights), with query caching OFF. The tenant
      // router (src/tenant.ts) picks the binding per company:
      //   HYPERDRIVE             the shared database (stockroom), kept apart by row-level security
      //   HYPERDRIVE_ENTERPRISE  the dedicated database (stockroom_enterprise) of the enterprise tier
      // Locally, scripts/dev.ts passes the dev connection strings in environment variables.
      HYPERDRIVE: bindings.hyperdrive({ id: "466960abc3b84a4c92643e1444db4e38" }),
      HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({ id: "371cda2097ff427493e2bc8a70d7a482" }),
      // One UserState Durable Object per signed-in user per company (src/user-state.ts), named
      // org:<orgId>:user:<userId>: the draft order and the write rate limit. It runs in this
      // same Worker as /mcp, which stays stateless.
      USER_STATE: bindings.durableObject({ worker: "learn-mcp-step-14", exportName: "UserState" }),
      // Step 12: bulk_import_orders sends batches of 50 rows here and answers at once. The step
      // number in the name keeps later steps, which copy this config, off this step's messages.
      ORDER_IMPORTS: bindings.queue({ name: "learn-mcp-step-14-order-imports" }),
      // Step 13: start_sales_report starts runs here; the class is in this same Worker.
      SALES_REPORT: bindings.workflow({ worker: "learn-mcp-step-14", exportName: "SalesReportWorkflow", name: "learn-mcp-step-14-generate-sales-report" }),
    },
    // Step 12: this Worker also consumes the rows it queues (src/queue.ts).
    triggers: [
      triggers.queue({
        name: "learn-mcp-step-14-order-imports",
        // Up to 5 messages (250 rows) per call, or whatever has arrived after 2 seconds, so a
        // small import starts quickly and a big one needs few calls.
        maxBatchSize: 5,
        maxBatchTimeout: 2,
        // Batches of one company take turns on its order-number lock anyway.
        maxConcurrency: 2,
        // Three more tries (src/queue.ts spaces them out), then the dead-letter queue.
        maxRetries: 3,
        deadLetterQueue: "learn-mcp-step-14-order-imports-dlq",
      }),
      // Marks the rows of messages that ran out of tries as failed, so every import finishes.
      // With no consumer, a dead-letter queue holds its messages for a day (Workers Free), then drops them.
      triggers.queue({ name: "learn-mcp-step-14-order-imports-dlq", maxBatchSize: 10, maxBatchTimeout: 5, maxRetries: 50 }),
    ],
    // SQLite-backed storage: the only kind on Workers Free. This entry creates the class
    // (it replaces Wrangler's `migrations` list).
    exports: {
      UserState: exports.durableObject({ storage: "sqlite" }),
      // Step 13: the generate_sales_report Workflow (src/report-workflow.ts).
      SalesReportWorkflow: exports.workflow({ name: "learn-mcp-step-14-generate-sales-report" }),
    },
  },
});
