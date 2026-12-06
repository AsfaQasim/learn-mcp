import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once per isolate. The handler is only routing configuration and holds
// no request data, so sharing it is safe. For every request it calls the
// factory, which builds a fresh McpServer (see server.ts).
const handler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
