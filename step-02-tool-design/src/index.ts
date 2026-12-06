import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once per isolate. The handler is only routing configuration and holds
// no request data, so sharing it is safe. For every request it calls the
// factory, which builds a fresh McpServer (see server.ts).
//
// The SDK's factory receives no Worker env, so the KV binding comes from
// "cloudflare:workers". A binding is a handle to the shared store, not data:
// no note is ever kept in this Worker's memory.
const handler = createMcpHandler(() => createServer(env.NOTES), { route: "/mcp" });

export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
