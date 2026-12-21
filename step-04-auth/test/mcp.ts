import { env, exports } from "cloudflare:workers";
import { peekClaims } from "./oauth-flow";

/** A tool as tools/list describes it. */
export interface ListedTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: { type: string; properties?: Record<string, Record<string, unknown>>; required?: string[] };
  outputSchema?: { type: string; properties?: Record<string, unknown> };
  annotations?: Record<string, boolean>;
}

/** A note as resources/list describes it. */
export interface ListedResource {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
  annotations?: { audience?: string[]; lastModified?: string };
}

/** A prompt as prompts/list describes it. */
export interface ListedPrompt {
  name: string;
  title?: string;
  description?: string;
  arguments?: { name: string; description?: string; required?: boolean }[];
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
    resources?: ListedResource[];
    resourceTemplates?: { name: string; uriTemplate: string; title?: string; description?: string; mimeType?: string }[];
    contents?: { uri: string; mimeType?: string; text?: string; blob?: string }[];
    prompts?: ListedPrompt[];
    description?: string;
    messages?: { role: string; content: { type: string; text: string } }[];
    capabilities?: Record<string, Record<string, unknown>>;
    nextCursor?: string;
    ttlMs?: number;
    cacheScope?: string;
  };
  error?: { code: number; message: string; data?: Record<string, unknown> };
}

/** Anything that answers a Request the way the Worker does. */
export type Fetcher = (request: Request) => Promise<Response>;

/** The origin the tests use; it matches BETTER_AUTH_URL in vitest.config.ts. */
export const BASE = "http://localhost:8787";

/** This step's real Worker, with its real (local) NOTES and AUTH_DB bindings. */
// The generated types mark the default export optional, so check it before calling.
export const workerFetch: Fetcher = (request) => {
  const handler = exports.default;
  if (!handler?.fetch) throw new Error("Worker default fetch export is unavailable in the test runtime.");
  return handler.fetch(request);
};

/** The access token sent by default; test/setup.ts signs in a fresh user before each test. */
let defaultToken: string | undefined;
export function setDefaultToken(token: string | undefined): void {
  defaultToken = token;
}

/** A fetcher that sends every request with this bearer token (or none). */
export function asCaller(token: string | undefined): Fetcher {
  return (request) => {
    const authed = new Request(request);
    if (token) authed.headers.set("Authorization", `Bearer ${token}`);
    return workerFetch(authed);
  };
}

// By default, requests carry the current test user's token.
const worker: Fetcher = (request) => asCaller(defaultToken)(request);

/** The per-request envelope every 2026-07-28 request carries in params._meta. */
const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
};

/** The standard headers for one request. Mcp-Name mirrors params.name or params.uri. */
function headersFor(method: string, params: Record<string, unknown>): Record<string, string> {
  const headers: Record<string, string> = {
    // Real HTTP clients always send Host; an in-process fetch does not, and the
    // handler rejects requests without it (DNS-rebinding protection).
    Host: "localhost:8787",
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
  };
  if (typeof params.name === "string") headers["Mcp-Name"] = params.name;
  if (method === "resources/read" && typeof params.uri === "string") headers["Mcp-Name"] = params.uri;
  return headers;
}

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
  const response = await fetcher(
    new Request(`${BASE}/mcp`, {
      method: "POST",
      headers: headersFor(method, params),
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: ENVELOPE } }),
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

/** Reads one resource and returns the reply. */
export function readResource(id: number, uri: string, fetcher?: Fetcher) {
  return rpc(id, "resources/read", { uri }, fetcher);
}

/** One server-sent message on a subscriptions/listen stream. */
export interface StreamMessage {
  method?: string;
  params?: { notifications?: Record<string, unknown>; _meta?: Record<string, unknown> };
}

/**
 * Opens a subscriptions/listen stream on the real Worker, like a client that
 * wants change notifications, and reads its server-sent events one at a time.
 */
export async function listen(id: string, notifications: Record<string, unknown>, fetcher: Fetcher = worker) {
  const method = "subscriptions/listen";
  const controller = new AbortController();
  const response = await fetcher(
    new Request(`${BASE}/mcp`, {
      method: "POST",
      headers: headersFor(method, {}),
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { notifications, _meta: ENVELOPE } }),
      signal: controller.signal,
    }),
  );
  if (response.status !== 200 || !response.body) {
    throw new Error(`Expected an open stream, got HTTP ${response.status}: ${await response.text()}`);
  }

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  let pending: Promise<ReadableStreamReadResult<string>> | undefined;

  /**
   * The next JSON-RPC message on the stream, or null if none arrives within
   * `timeoutMs`. SSE comment frames (keep-alives) are skipped.
   */
  async function next(timeoutMs = 2000): Promise<StreamMessage | null> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const end = buffer.indexOf("\n\n");
      if (end !== -1) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = frame
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim())
          .join("\n");
        if (data) return JSON.parse(data) as StreamMessage;
        continue;
      }
      const left = deadline - Date.now();
      if (left <= 0) return null;
      // Keep one read in flight across timeouts, so no chunk is ever lost.
      pending ??= reader.read();
      const timer = new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), left));
      const chunk = await Promise.race([pending, timer]);
      if (chunk === "timeout") return null;
      pending = undefined;
      if (chunk.done) return null;
      buffer += chunk.value;
    }
  }

  return {
    contentType: response.headers.get("content-type") ?? "",
    next,
    /** Closes the stream, as a client does when it disconnects. */
    async close() {
      controller.abort();
      await reader.cancel().catch(() => {});
    },
  };
}

/** The current test user's token (set by test/setup.ts). */
export function getDefaultToken(): string | undefined {
  return defaultToken;
}

/**
 * The current test user's KV scope, "org:<orgId>:user:<userId>", read from
 * their token's claims. Only for tests that write to KV directly; the server
 * itself never reads an unverified token.
 */
export function defaultScope(): string {
  if (!defaultToken) throw new Error("No test user signed in");
  const claims = peekClaims(defaultToken);
  return `org:${String(claims.org_id)}:user:${String(claims.sub)}`;
}

/**
 * Options for tests that build a server directly with createServer (broken KV,
 * fixed clock, failing notifier). These are UNIT tests of the server below the
 * auth layer, so they pass a fixed identity instead of a token.
 */
export function unitOptions(role: "admin" | "member" = "admin") {
  return {
    identity: { userId: "unit-user", orgId: "unit-org", role, clientId: "unit-test" },
    authDb: env.AUTH_DB,
  };
}
