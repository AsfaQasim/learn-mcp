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

/** This step's real Worker, with its real (local) AUTH_DB and the run's Postgres database. */
export const workerFetch: Fetcher = (request) => exports.default!.fetch(request);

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
  // Step 14: the Tasks extension routes by the task's ID.
  // Step 15: events/* calls repeat the event's name, which params.name above already does.
  if (method.startsWith("tasks/") && typeof params.taskId === "string") headers["Mcp-Name"] = params.taskId;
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

/** What a client that supports MCP tasks and elicitation forms declares on every request. */
export const TASKS_CLIENT = { extensions: { "io.modelcontextprotocol/tasks": {} }, elicitation: { form: {} } };

/** One request from a client with these capabilities. Returns error replies too, whatever the HTTP status. */
export async function rpcAs<T = Record<string, unknown>>(
  clientCapabilities: Record<string, unknown>,
  method: string,
  params: Record<string, unknown>,
  fetcher: Fetcher = worker,
): Promise<{ result?: T; error?: { code: number; message: string; data?: Record<string, unknown> } }> {
  const _meta = { ...ENVELOPE, "io.modelcontextprotocol/clientCapabilities": clientCapabilities };
  const response = await fetcher(
    new Request(`${BASE}/mcp`, { method: "POST", headers: headersFor(method, params), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta } }) }),
  );
  return response.json();
}

/** Calls one tool once and returns the reply, also when it only asks for a confirmation. */
export function callOnce(id: number, name: string, args: Record<string, unknown>, fetcher?: Fetcher) {
  return rpc(id, "tools/call", { name, arguments: args }, fetcher);
}

/** The confirmation_token in a "NOT DONE YET" answer (step 16), if there is one. */
export const tokenOf = (reply: RpcReply): string | undefined => /\n(v1\.\S+)$/.exec(textOf(reply))?.[1];

/**
 * Calls one tool and, when it asks for a confirmation, says yes the way an app without forms
 * does: the same call again with the token. The confirmation itself is tested in
 * security.spec.ts, with callOnce.
 */
export async function callTool(id: number, name: string, args: Record<string, unknown>, fetcher?: Fetcher): Promise<RpcReply> {
  const first = await callOnce(id, name, args, fetcher);
  const token = first.result?.isError ? tokenOf(first) : undefined;
  return token ? callOnce(id, name, { ...args, confirmation_token: token }, fetcher) : first;
}

/** The text of a reply's first content block. */
export function textOf(reply: RpcReply): string {
  return reply.result?.content?.[0]?.text ?? "";
}

/** The current test user's token (set by test/setup.ts). */
export function getDefaultToken(): string | undefined {
  return defaultToken;
}
