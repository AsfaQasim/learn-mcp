import { env } from "cloudflare:workers";
import { createApp, type App } from "./app";

// One app per isolate, created with the first request. It holds configuration and handles, never
// user data: the next request may reach another copy of the Worker.
let app: App | undefined;

export default {
  fetch(request, _env, ctx) {
    app ??= createApp(env);
    return app.fetch(request, ctx);
  },
} satisfies ExportedHandler<Env>;

// Cloudflare finds the Durable Object's class by name here (cloudflare.config.ts, exports).
export { UserState } from "./user-state";
