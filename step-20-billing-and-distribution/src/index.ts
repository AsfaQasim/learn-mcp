import { env } from "cloudflare:workers";
import { createApp, type App } from "./app";
import { handleEvents, isEventsQueue, sweepOutboxes } from "./event-delivery";
import { handleQueue } from "./queue";

// One app per isolate, created on the first request. It holds configuration and
// handles to the shared stores (D1, Neon), never user data: every sale and every
// session lives in Neon or D1, because the next request may reach another copy of
// the Worker. The caller of each request is resolved per request (see app.ts).
let app: App | undefined;

export default {
  fetch(request, _env, ctx) {
    app ??= createApp(env);
    return app.fetch(request, ctx);
  },
  // Step 12: the same Worker consumes its own queues (cloudflare.config.ts, triggers).
  queue(batch, env) {
    return isEventsQueue(batch.queue) ? handleEvents(batch, env) : handleQueue(batch, env);
  },
  // Step 15: the daily safety net for events whose queue message was lost.
  scheduled(_controller, env) {
    return sweepOutboxes(env);
  },
} satisfies ExportedHandler<Env>;

// Cloudflare finds these classes by name among the entry module's exports (cloudflare.config.ts,
// exports): step 11's per-user Durable Object, step 20's per-company counter and step 13's Workflow.
export { UserState } from "./user-state";
export { CompanyUsage } from "./usage";
export { SalesReportWorkflow } from "./report-workflow";
