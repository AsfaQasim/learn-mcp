/**
 * End-to-end check of a running server over real HTTP, outside Vitest.
 *
 *   node scripts/smoke-test.ts http://localhost:8787 --seed dev
 *   node scripts/smoke-test.ts <staging origin> --seed staging
 *   node scripts/smoke-test.ts <production origin> --seed prod --confirm-production
 *
 * It signs up two NEW test people, Alice and Bob (random @example.test addresses, random passwords
 * that are never printed), through the real OAuth flow. Alice's company gets the grocer sample and
 * Bob's the pharmacy. Then it checks sign-in, the tools, the screens, one purchase order from
 * request to shelf, and that neither company sees the other. It exits with 1 when a check fails.
 * The server refuses an invitation until the invited address is verified. So the staff checks need
 * an address whose mail you can read (--invitee-email you@example.com) and an email service on the
 * server; without the flag they are reported as skipped.
 * The two test companies stay behind. Nothing secret is printed.
 */
import { existsSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import pg from "pg";
import { connect, type Connection, type FetchFn } from "../test/oauth-flow.ts";
import { directUrl, guardProduction, SHARED_DATABASE, withDatabase, type Target } from "./lib/neon-env.ts";
import { seedCompany, type SampleName } from "./lib/seed.ts";

const args = process.argv.slice(2);
const base = (args[0] ?? "").replace(/\/+$/, "").replace(/\/mcp$/, "");
if (!base || base.startsWith("--")) {
  console.error("Usage: node scripts/smoke-test.ts <server-origin> [--seed dev|staging|prod [--confirm-production]]");
  process.exit(2);
}
const seedIndex = args.indexOf("--seed");
const seedTarget = seedIndex >= 0 ? (args[seedIndex + 1] as Target) : undefined;
if (seedTarget) {
  if (seedTarget !== "dev" && seedTarget !== "staging" && seedTarget !== "prod") throw new Error("--seed takes dev, staging or prod");
  guardProduction(seedTarget, args.includes("--confirm-production"));
  if (existsSync(".env.neon")) process.loadEnvFile(".env.neon");
}

const inviteeIndex = args.indexOf("--invitee-email");
const inviteeEmail = inviteeIndex >= 0 ? args[inviteeIndex + 1] : undefined;
if (inviteeIndex >= 0 && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(inviteeEmail ?? "")) throw new Error("--invitee-email takes an email address you can read");

const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "smoke-test", version: "1.0.0" },
};

let failures = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const http: FetchFn = (input, init) => fetch(input, init);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Gives one company a sample, through the branch's direct connection string (never printed). */
async function seed(target: Target, orgId: string, sample: SampleName): Promise<number> {
  const client = new pg.Client({ connectionString: withDatabase(directUrl(target), SHARED_DATABASE) });
  client.on("error", () => {});
  await client.connect();
  try {
    return (await seedCompany(client, orgId, sample)).products;
  } finally {
    await client.end();
  }
}

interface Reply {
  result?: { content?: { text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean; tools?: { name: string; _meta?: { ui?: { resourceUri?: string } } }[]; resources?: { uri: string; mimeType?: string }[]; contents?: { text?: string; mimeType?: string }[]; messages?: unknown[] };
  error?: { code: number; message: string };
}

async function rpc(token: string | undefined, method: string, params: Record<string, unknown> = {}, capabilities: Record<string, unknown> = {}): Promise<{ status: number; reply?: Reply; headers: Headers }> {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
      ...(method === "resources/read" && typeof params.uri === "string" ? { "mcp-name": params.uri } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: { ...ENVELOPE, "io.modelcontextprotocol/clientCapabilities": capabilities } } }),
  });
  const text = await res.text();
  let reply: Reply | undefined;
  try {
    reply = JSON.parse(text) as Reply;
  } catch {
    reply = undefined;
  }
  return { status: res.status, reply, headers: res.headers };
}

const once = (token: string, name: string, args: Record<string, unknown> = {}) => rpc(token, "tools/call", { name, arguments: args });
/** Says yes to a confirmation the way an app without forms does, with the sealed token. */
const tool = async (token: string, name: string, args: Record<string, unknown> = {}) => {
  const first = await once(token, name, args);
  const sealed = first.reply?.result?.isError ? /\n(v1\.\S+)$/.exec(first.reply.result.content?.[0]?.text ?? "")?.[1] : undefined;
  return sealed ? once(token, name, { ...args, confirmation_token: sealed }) : first;
};
const text = (r: { reply?: Reply }) => r.reply?.result?.content?.[0]?.text ?? r.reply?.error?.message ?? "";
const claims = (jwt: string) => JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString()) as Record<string, unknown>;

function account(label: string) {
  const id = crypto.randomUUID().slice(0, 8);
  return { email: `smoke-${label}-${id}@example.test`, password: `pw-${crypto.randomUUID()}`, name: `Smoke ${label} ${id}` };
}

async function main() {
  console.log(`Server: ${base}`);

  // 1. Anonymous request and discovery.
  const anon = await rpc(undefined, "tools/list");
  const challenge = anon.headers.get("www-authenticate") ?? "";
  check("anonymous /mcp is 401", anon.status === 401, `HTTP ${anon.status}`);
  check("401 names the protected-resource metadata", challenge.includes(`resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`));
  const prm = (await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json()) as { resource?: string; authorization_servers?: string[] };
  check("protected-resource metadata", prm.resource === `${base}/mcp` && prm.authorization_servers?.[0] === `${base}/api/auth`);
  const as = (await (await fetch(`${base}/.well-known/oauth-authorization-server/api/auth`)).json()) as Record<string, unknown>;
  check("authorization-server metadata (PKCE S256, CIMD, DCR)", JSON.stringify(as.code_challenge_methods_supported) === '["S256"]' && as.client_id_metadata_document_supported === true && typeof as.registration_endpoint === "string");

  // 2. Two new users through the real OAuth flow (spaced out for the sign-in rate limit).
  const a = account("alice");
  const b = inviteeEmail ? { ...account("bob"), email: inviteeEmail } : account("bob");
  const alice = await connect(http, base, a, { mode: "sign-up" });
  check("Alice signed up through OAuth", !!alice.accessToken, alice.pages.join(" -> "));
  await sleep(4_000);
  const bob = await connect(http, base, b, { mode: "sign-up" });
  check("Bob signed up through OAuth", !!bob.accessToken, bob.pages.join(" -> "));
  const ac = claims(alice.accessToken);
  check("token audience is this /mcp", [ac.aud].flat().includes(`${base}/mcp`));
  check("Alice and Bob each got their own company", claims(bob.accessToken).org_id !== ac.org_id);

  // 3. The tools and the four screens.
  const tools = (await rpc(alice.accessToken, "tools/list")).reply?.result?.tools ?? [];
  check("tools/list has the 26 tools", tools.length === 26, String(tools.length));
  const screens = tools.flatMap((t) => (t._meta?.ui?.resourceUri ? [t._meta.ui.resourceUri] : []));
  check("four tools have a screen", screens.length === 4);
  for (const uri of screens) {
    const page = (await rpc(alice.accessToken, "resources/read", { uri })).reply?.result?.contents?.[0];
    check(`${uri} is an MCP App`, page?.mimeType === "text/html;profile=mcp-app" && (page.text?.length ?? 0) > 10_000);
  }
  const skills = await rpc(alice.accessToken, "skills/list");
  check("both skills are listed", ["weekly-reorder-review", "company-playbook"].every((s) => JSON.stringify(skills.reply ?? {}).includes(s)));
  const empty = await tool(bob.accessToken, "show_stock");
  check("a new company is empty, without an error", (empty.reply?.result?.structuredContent as { total?: number } | undefined)?.total === 0);
  check("a tool that does not exist is refused", !!(await once(alice.accessToken, "run_sql", { sql: "SELECT 1" })).reply?.error);

  if (seedTarget) {
    const orgA = String(ac.org_id), orgB = String(claims(bob.accessToken).org_id);
    check("samples added", (await seed(seedTarget, orgA, "grocer")) === 8 && (await seed(seedTarget, orgB, "pharmacy")) > 0);
    const stock = text(await tool(alice.accessToken, "show_stock"));
    check("Alice sees her stock, low first", stock.includes("YOGURT-500") && stock.includes("4"));

    // One order, from a request to the shelf.
    const made = await tool(alice.accessToken, "create_purchase_order", { items: [{ sku: "YOGURT-500", quantity: 60 }], note: "smoke test" });
    const orderNo = String(made.reply?.result?.structuredContent?.orderNo);
    check("an order is made and waits for approval", made.reply?.result?.structuredContent?.status === "awaiting_approval", orderNo);
    check("approving asks first", text(await once(alice.accessToken, "approve_purchase_order", { order_no: orderNo })).startsWith("NOT DONE YET"));
    check("it is approved", (await tool(alice.accessToken, "approve_purchase_order", { order_no: orderNo })).reply?.result?.structuredContent?.status === "approved");
    check("it is received", (await tool(alice.accessToken, "receive_delivery", { order_no: orderNo })).reply?.result?.structuredContent?.status === "received");
    check("a second delivery of it is refused", (await tool(alice.accessToken, "receive_delivery", { order_no: orderNo })).reply?.result?.isError === true);
    const product = (await tool(alice.accessToken, "get_product", { sku: "YOGURT-500" })).reply?.result?.structuredContent as { product?: { inStock?: number } } | undefined;
    check("the stock went from 0 to 60", product?.product?.inStock === 60);
    await tool(alice.accessToken, "add_to_order_draft", { items: [{ sku: "JUICE-001", quantity: 72 }] });

    // Tenant isolation, over the real network and database.
    for (const [name, args] of [["show_stock", {}], ["list_suppliers", {}], ["list_purchase_orders", {}], ["view_order_draft", {}], ["list_audit_log", {}], ["show_inventory_dashboard", { sections: ["key_figures", "low_stock"] }]] as const) {
      const answer = await tool(bob.accessToken, name, args);
      const all = JSON.stringify(answer.reply ?? {});
      check(`tenant isolation: ${name} shows Bob nothing of Alice's company`, answer.reply?.result !== undefined && !answer.reply.result.isError && !/YOGURT-500|JUICE-001|Margalla|Indus Drinks/.test(all));
    }
    check("tenant isolation: another company's product looks like one that does not exist", text(await tool(bob.accessToken, "get_product", { sku: "YOGURT-500" })).includes("There is no product YOGURT-500 in your company"));
    const forged = await once(bob.accessToken, "show_stock", { org_id: orgA });
    check("tenant isolation: a company in the arguments is refused", !!forged.reply?.error || forged.reply?.result?.isError === true);

    // Staff, then nothing: each change counts from Bob's next call.
    const invite = await tool(alice.accessToken, "invite_member", { email: b.email, role: "staff" });
    const id = new URL(String(invite.reply?.result?.structuredContent?.acceptUrl)).searchParams.get("id");
    const post = (path: string, body: object) => fetch(`${base}/api/auth${path}`, { method: "POST", headers: { "content-type": "application/json", origin: base, cookie: bob.cookie }, body: JSON.stringify(body) });
    const early = await post("/organization/accept-invitation", { invitationId: id });
    check("Bob, email not verified yet, cannot accept", early.status === 403, `HTTP ${early.status}`);
    if (!inviteeEmail) {
      console.log("INFO  staff, approval-refusal and removal checks skipped: rerun with --invitee-email <an address you can read>");
      console.log(failures === 0 ? "\nALL PASS (staff checks skipped)" : `\n${failures} FAILED`);
      process.exit(failures === 0 ? 0 : 1);
    }
    const sent = await post("/send-verification-email", { email: b.email, callbackURL: "/accept-invitation" });
    if (!sent.ok) throw new Error(`no verification email was sent (HTTP ${sent.status}): is EMAIL_PROVIDER set up?`);
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    await prompt.question("Open the link in the email, then press Enter here. ");
    prompt.close();
    const accepted = await post("/organization/accept-invitation", { invitationId: id });
    check("Bob accepts Alice's invitation", accepted.ok, `HTTP ${accepted.status}`);
    await sleep(4_000);
    const there = await connect(http, base, b, { mode: "sign-in", companyId: orgA });
    check("Bob, as Alice's staff, sees her stock", text(await tool(there.accessToken, "show_stock")).includes("YOGURT-500"));
    check("staff cannot approve", text(await tool(there.accessToken, "approve_purchase_order", { order_no: "PO-0002" })).includes("only a manager"));
    check("Alice removes Bob", (await tool(alice.accessToken, "remove_member", { email: b.email })).reply?.result?.structuredContent?.removed === true);
    check("Bob's token for her company stops working at once", (await rpc(there.accessToken, "tools/list")).status === 403);
    check("the audit log has the refusal", JSON.stringify((await tool(alice.accessToken, "list_audit_log", { tool: "approve_purchase_order" })).reply ?? {}).includes("refused"));
  }

  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
  process.exitCode = failures === 0 ? 0 : 1;
}

await main();
