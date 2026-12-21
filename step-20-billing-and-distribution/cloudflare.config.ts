import { bindings, defineConfig, exports, triggers } from "cf/config";
import { environmentFor } from "./environments.ts";

// Step 18: the Worker's whole configuration, once per mode. `cf deploy --mode staging` and
// `cf deploy --mode production` each get a complete configuration with their own names and IDs
// (environments.ts); nothing is shared or merged between them. Every other mode (cf dev, the
// tests, cf workers types) is development, which exists only on this computer.
// Nothing here is a secret: IDs only name resources.
export default defineConfig(({ mode }) => {
  const e = environmentFor(mode);
  return {
  // Steps 11 on live on a second free Cloudflare account, because the first one is close to its
  // limit of 10 Hyperdrive configs (docs/costs-and-cleanup.md). Pinning the account makes a
  // command run with the wrong sign-in fail instead of deploying to the first account.
  accountId: "d1d3e012ff010f5bd9dee78c034d0562",
  worker: {
    // Each step deploys as its own Worker, so earlier steps stay live while graded.
    name: e.worker,
    ...(e.domains.length > 0 ? { domains: e.domains } : {}),
    entrypoint: "src/index.ts",
    // The day this step was created, in UTC. No Node.js compatibility flag is needed: it is
    // on by default for compatibility dates from 2026-08-04.
    compatibilityDate: "2026-12-15",
    // Step 15: requests to other people's webhook addresses always take the public internet,
    // never a shortcut inside Cloudflare to a Worker or zone of this account.
    compatibilityFlags: ["global_fetch_strictly_public"],
    env: {
      // The Worker's public origin. Better Auth uses it as the OAuth issuer base, and the MCP
      // resource (the token audience) is this URL plus /mcp. Local dev overrides it in .dev.vars.
      BETTER_AUTH_URL: bindings.text(e.origin),
      // Signs sessions and encrypts the token signing key. Only its name is here; the value is
      // uploaded with the first deploy, so no request can ever run without it.
      BETTER_AUTH_SECRET: bindings.secret(),
      // Which service sends the verification email (src/email.ts). "none" until one is set up:
      // invitations then can't be accepted, because no address can be verified.
      EMAIL_PROVIDER: bindings.text("none"),
      // Step 16: seals the confirmations of destructive tools (src/confirm.ts). A key of its own,
      // so it can be changed at any time: only confirmations of the last five minutes are lost.
      CONFIRMATION_KEY: bindings.secret(),
      // Step 16: 120 calls a minute per user and company, reads included (src/guard.ts). Changes
      // keep their own, exact limit of 20 a minute in the user's UserState object.
      CALL_LIMIT: bindings.rateLimit({ namespace: e.rateLimitNamespace, simple: { limit: 120, period: 60 } }),
      // real: embeddings from bge-m3 on Workers AI. test: a deterministic local embedder
      // (tests and CI only, no network).
      EMBEDDINGS_MODE: bindings.text("real"),
      // D1 holds auth data only: users, sessions, companies, members, invitations, OAuth
      // clients, tokens and signing keys. Its migrations are in migrations/ (db:migrate:*).
      AUTH_DB: bindings.d1({ name: `${e.worker}-auth`, id: e.d1 }),
      // Per-company settings and the tenant tier, cached under company-scoped keys
      // (org:<orgId>:settings, org:<orgId>:tenant). Neon stays the source of truth.
      TENANT_CACHE: bindings.kv({ id: e.kv }),
      // Workers AI, for bge-m3 embeddings (@cf/baai/bge-m3, 1,024 dimensions). Never called in tests.
      AI: bindings.ai({}),
      // Business data lives in Neon, reached ONLY through Hyperdrive, as the connector role
      // (stockroom_app: no BYPASSRLS, no schema rights), with query caching OFF. The tenant
      // router (src/tenant.ts) picks the binding per company:
      //   HYPERDRIVE             the shared database (stockroom), kept apart by row-level security
      //   HYPERDRIVE_ENTERPRISE  the dedicated database (stockroom_enterprise) of the enterprise tier
      // Locally, scripts/dev.ts passes the dev connection strings in environment variables.
      HYPERDRIVE: bindings.hyperdrive({ id: e.hyperdrive }),
      HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({ id: e.hyperdriveEnterprise }),
      // One UserState Durable Object per signed-in user per company (src/user-state.ts), named
      // org:<orgId>:user:<userId>: the draft order, the write rate limit and, from step 15, the
      // user's event subscriptions. It runs in this
      // same Worker as /mcp, which stays stateless.
      USER_STATE: bindings.durableObject({ worker: e.worker, exportName: "UserState" }),
      // Step 20: one counter per company, named org:<orgId>: the units used this month (src/usage.ts).
      COMPANY_USAGE: bindings.durableObject({ worker: e.worker, exportName: "CompanyUsage" }),
      // Step 20: Stripe, in test mode only (src/stripe.ts refuses any other key). The webhook
      // secret proves that an event came from Stripe.
      STRIPE_SECRET_KEY: bindings.secret(),
      STRIPE_WEBHOOK_SECRET: bindings.secret(),
      // "off" for a listing in ChatGPT's directory, which allows limits but no plans, upgrades or
      // checkout links inside the chat (DISTRIBUTION.md). The limits stay the same.
      UPGRADE_LINKS: bindings.text(e.upgradeLinks),
      // Step 12: bulk_import_orders sends batches of 50 rows here and answers at once. The step
      // number in the name keeps later steps, which copy this config, off this step's messages.
      ORDER_IMPORTS: bindings.queue({ name: `${e.worker}-order-imports` }),
      // Step 15: "this company has new events" and "send this event to this subscriber".
      EVENTS_QUEUE: bindings.queue({ name: `${e.worker}-events` }),
      // Step 13: start_sales_report starts runs here; the class is in this same Worker.
      SALES_REPORT: bindings.workflow({ worker: e.worker, exportName: "SalesReportWorkflow", name: `${e.worker}-generate-sales-report` }),
    },
    // Step 17: every log line and every trace is kept (three days on the free plan). Query strings
    // are removed, because the sign-in pages carry OAuth parameters in theirs.
    observability: { enabled: true, headSamplingRate: 1, redactQueryString: true, logs: { enabled: true }, traces: { enabled: true, headSamplingRate: 1 } },
    // Step 12: this Worker also consumes the rows it queues (src/queue.ts).
    triggers: [
      // Step 15: publishes events and sends each one to each subscriber (src/event-delivery.ts).
      // A short wait, so an event arrives within seconds. Up to 10 deliveries run side by side.
      // No dead-letter queue: after the last try the event is still in the outbox, where
      // events/poll and list_recent_events read it.
      triggers.queue({ name: `${e.worker}-events`, maxBatchSize: 10, maxBatchTimeout: 1, maxConcurrency: 2, maxRetries: 5 }),
      // Once a day: publishes events whose queue message was lost. Once, because each run wakes
      // the Neon database, and the free plan counts its hours.
      ...(e.dailySweep ? [triggers.scheduled({ schedule: "0 3 * * *" })] : []),
      triggers.queue({
        name: `${e.worker}-order-imports`,
        // Up to 5 messages (250 rows) per call, or whatever has arrived after 2 seconds, so a
        // small import starts quickly and a big one needs few calls.
        maxBatchSize: 5,
        maxBatchTimeout: 2,
        // Batches of one company take turns on its order-number lock anyway.
        maxConcurrency: 2,
        // Three more tries (src/queue.ts spaces them out), then the dead-letter queue.
        maxRetries: 3,
        deadLetterQueue: `${e.worker}-order-imports-dlq`,
      }),
      // Marks the rows of messages that ran out of tries as failed, so every import finishes.
      // With no consumer, a dead-letter queue holds its messages for a day (Workers Free), then drops them.
      triggers.queue({ name: `${e.worker}-order-imports-dlq`, maxBatchSize: 10, maxBatchTimeout: 5, maxRetries: 50 }),
    ],
    // SQLite-backed storage: the only kind on Workers Free. This entry creates the class
    // (it replaces Wrangler's `migrations` list).
    exports: {
      UserState: exports.durableObject({ storage: "sqlite" }),
      // Step 20: the company's usage counter.
      CompanyUsage: exports.durableObject({ storage: "sqlite" }),
      // Step 13: the generate_sales_report Workflow (src/report-workflow.ts).
      SalesReportWorkflow: exports.workflow({ name: `${e.worker}-generate-sales-report` }),
    },
  },
};
});
