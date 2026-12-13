import { env } from "cloudflare:workers";
import { createApp, type App } from "./app";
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
    return handleQueue(batch, env);
  },
} satisfies ExportedHandler<Env>;

// Step 11: the per-user Durable Object class must be exported from the Worker's entry module.
export { UserState } from "./user-state";
