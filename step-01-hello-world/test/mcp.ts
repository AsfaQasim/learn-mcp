import { exports } from "cloudflare:workers";

/** The shape of the JSON-RPC replies these tests read. */
export interface RpcReply {
  jsonrpc: "2.0";
  id: number;
  result?: {
    content?: { type: string; text: string }[];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
    tools?: { name: string; annotations?: Record<string, boolean> }[];
  };
  error?: { code: number; message: string };
}

/**
 * Sends one stateless MCP request (spec 2026-07-28) to this Worker's /mcp
 * endpoint, the way a client would: no session and no initialize handshake.
 * The protocol version and client details travel in every request.
 */
export async function rpc(
  id: number,
  method: string,
  params: Record<string, unknown> = {},
): Promise<RpcReply> {
  const headers: Record<string, string> = {
    // Real HTTP clients always send Host; an in-process fetch does not, and the
    // handler rejects requests without it (DNS-rebinding protection).
    Host: "localhost",
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
  };
  if (typeof params.name === "string") headers["Mcp-Name"] = params.name;

  const worker = exports.default;
  if (!worker?.fetch) throw new Error("Worker default fetch export is unavailable in the test runtime.");
  const response = await worker.fetch("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
        },
      },
    }),
  });

  if (response.status !== 200) {
    throw new Error(`Expected HTTP 200, got ${response.status}: ${await response.text()}`);
  }
  return (await response.json()) as RpcReply;
}

/** Calls one tool and returns the reply. */
export function callTool(id: number, name: string, args: Record<string, unknown>) {
  return rpc(id, "tools/call", { name, arguments: args });
}
