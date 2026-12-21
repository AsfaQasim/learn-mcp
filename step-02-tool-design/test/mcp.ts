import { exports } from "cloudflare:workers";

/** A tool as tools/list describes it. */
export interface ListedTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: { type: string; properties?: Record<string, Record<string, unknown>>; required?: string[] };
  outputSchema?: { type: string; properties?: Record<string, unknown> };
  annotations?: Record<string, boolean>;
}

/** The shape of the JSON-RPC replies these tests read. */
export interface RpcReply {
  jsonrpc: "2.0";
  id: number;
  result?: {
    content?: { type: string; text: string }[];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
    tools?: ListedTool[];
  };
  error?: { code: number; message: string };
}

/** Anything that answers a Request the way the Worker does. */
export type Fetcher = (request: Request) => Promise<Response>;

// By default, requests go to this step's real Worker, with its real NOTES binding.
const worker: Fetcher = (request) => {
  const handler = exports.default;
  if (!handler?.fetch) throw new Error("Worker default fetch export is unavailable in the test runtime.");
  return handler.fetch(request);
};

/**
 * Sends one stateless MCP request (spec 2026-07-28) to /mcp, the way a client
 * would: no session and no initialize handshake. The protocol version and
 * client details travel in every request.
 */
export async function rpc(
  id: number,
  method: string,
  params: Record<string, unknown> = {},
  fetcher: Fetcher = worker,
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

  const response = await fetcher(
    new Request("http://localhost/mcp", {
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
    }),
  );

  if (response.status !== 200) {
    throw new Error(`Expected HTTP 200, got ${response.status}: ${await response.text()}`);
  }
  return (await response.json()) as RpcReply;
}

/** Calls one tool and returns the reply. */
export function callTool(id: number, name: string, args: Record<string, unknown>, fetcher?: Fetcher) {
  return rpc(id, "tools/call", { name, arguments: args }, fetcher);
}

/** The text of a reply's first content block. */
export function textOf(reply: RpcReply): string {
  return reply.result?.content?.[0]?.text ?? "";
}

/** Creates a note through the real tool and returns its structured result. */
export async function createNote(args: Record<string, unknown>) {
  const reply = await callTool(1, "create_note", args);
  if (reply.result?.isError) throw new Error(`create_note failed: ${textOf(reply)}`);
  return reply.result?.structuredContent as {
    id: string;
    account: string;
    category: string;
    text: string;
    createdAt: string;
  };
}
