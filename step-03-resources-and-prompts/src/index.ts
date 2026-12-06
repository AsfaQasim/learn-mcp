import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once per isolate. The handler is routing configuration plus the
// subscriptions/listen router; it holds no notes. For every request it calls
// the factory, which builds a fresh McpServer (see server.ts).
//
// The SDK's factory receives no Worker env, so the KV binding comes from
// "cloudflare:workers". A binding is a handle to the shared store, not data:
// no note is ever kept in this Worker's memory.
//
// After a note is created or deleted, the tools call handler.notify, which
// sends notifications/resources/list_changed on every subscriptions/listen
// stream open on THIS handler. Its event bus lives in this isolate's memory, so
// a client listening on another copy of the Worker is not told. That is fine
// for this step: the notification is only a hint to re-list, and resources/list
// always reads KV, so a client that misses one still sees the change next time
// it lists. A shared bus (for example a Durable Object) would fix this later.
const handler = createMcpHandler(
  () => createServer(env.NOTES, { onNotesChanged: () => handler.notify.resourcesChanged() }),
  { route: "/mcp" },
);

export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
