/**
 * End-to-end check of a running step 20 server over real HTTP, outside Vitest.
 *
 *   node scripts/smoke-test.ts http://localhost:8787 [--seed dev]
 *   node scripts/smoke-test.ts https://learn-mcp-step-20.<subdomain>.workers.dev [--seed prod --confirm-production]
 *
 * It runs the real OAuth flow (DCR client, PKCE, sign-up page, consent, token)
 * for two NEW synthetic users, Alice and Bob (random @example.test emails and a
 * random password that is never printed), then checks:
 *   - anonymous /mcp gets 401 with a protected-resource challenge, and discovery works
 *   - the 32 tools are listed; describe_schema reads the live schema through Hyperdrive
 *   - a new company with no data gets empty answers, never another company's
 *   - search by meaning (real bge-m3): Alice adds a two-rule policy, a paraphrased question
 *     cites its rule 1, an off-topic question abstains, and Bob's company finds nothing
 *   - with --seed: Alice's company gets the demo data (scripts/lib/seed.ts, through
 *     the branch's DIRECT string in .env.neon); her answers, compare_designs and the
 *     ten questions work; list_orders pages with a cursor, get_sales_summary totals,
 *     create_order records an order (and refuses another company's customer the same
 *     way as a missing one); Bob, in his own company, still sees none of it
 *   - Alice (admin) invites Bob into her company; Bob reconnects choosing it, sees
 *     Alice's company's sales, is refused list_company_members (member)
 *   - step 15, with --seed: an order and a monthly threshold each send their event; events/poll,
 *     list_recent_events and, when .env.receiver names the receiver Worker, a signed webhook
 *     all carry it, once, and Bob's company sees none of it
 *   - promotion, demotion and removal take effect on Bob's next request (same token)
 * The two synthetic accounts stay in D1 (and, with --seed, their synthetic sales in Neon).
 * Tokens, cookies, passwords and connection strings are never printed.
 *
 * Plain TypeScript that Node 24 runs directly (type stripping): no build step.
 */
import { existsSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import pg from "pg";
import { QUESTIONS } from "../src/questions.ts";
import { connect, type Connection, type FetchFn } from "../test/oauth-flow.ts";
import { directUrl, guardProduction, type Target } from "./lib/neon-env.ts";
import { copyDemoData } from "./lib/seed.ts";

const args = process.argv.slice(2);
const base = (args[0] ?? "").replace(/\/+$/, "").replace(/\/mcp$/, "");
if (!base || base.startsWith("--")) {
  console.error("Usage: node scripts/smoke-test.ts <server-origin> [--seed dev|staging|prod [--confirm-production]]");
  process.exit(2);
}
const inviteeIndex = args.indexOf("--invitee-email");
const inviteeEmail = inviteeIndex >= 0 ? args[inviteeIndex + 1] : undefined;
if (inviteeIndex >= 0 && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(inviteeEmail ?? "")) throw new Error("--invitee-email takes an email address you can read");
const seedIndex = args.indexOf("--seed");
const seedTarget = seedIndex >= 0 ? (args[seedIndex + 1] as Target) : undefined;
if (seedTarget) {
  if (seedTarget !== "dev" && seedTarget !== "staging" && seedTarget !== "prod") throw new Error("--seed takes dev, staging or prod");
  guardProduction(seedTarget, args.includes("--confirm-production"));
  if (existsSync(".env.neon")) process.loadEnvFile(".env.neon");
}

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

/** Copies the demo data into one company, through the branch's direct connection string (never printed). */
async function seed(target: Target, orgId: string): Promise<number> {
  const client = new pg.Client({ connectionString: directUrl(target) });
  client.on("error", () => {});
  await client.connect();
  try {
    // Step 20: the large reports below need a paid plan. Set here as the owner; nothing is bought.
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await client.query("INSERT INTO company_plans (org_id, plan_id) VALUES ($1, 'team') ON CONFLICT (org_id) DO UPDATE SET plan_id = 'team'", [orgId]);
    await client.query("COMMIT");
    return (await copyDemoData(client, orgId)).copied;
  } finally {
    await client.end();
  }
}

type Rows = Record<string, unknown>[];
const rowsOf = (r: { reply?: Reply }) => ((r.reply?.result?.structuredContent as { rows?: Rows } | undefined)?.rows ?? []);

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
      ...(method.startsWith("tasks/") ? { "mcp-name": String(params.taskId) } : {}),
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

/** Step 14: a client that supports MCP tasks and elicitation forms. */
interface Task { resultType?: string; taskId?: string; status?: string; statusMessage?: string; inputRequests?: Record<string, { params?: { message?: string } }>; result?: { structuredContent?: { summary?: { totals?: { orders?: number; revenue?: number } } } } }
const taskRpc = async (token: string, method: string, params: Record<string, unknown>) =>
  (await rpc(token, method, params, { extensions: { "io.modelcontextprotocol/tasks": {} }, elicitation: { form: {} } })).reply as { result?: Task; error?: { code: number; message: string } } | undefined;

const once = (token: string, name: string, args: Record<string, unknown> = {}) => rpc(token, "tools/call", { name, arguments: args });
/** Step 16: says yes to a confirmation the way an app without forms does, with the sealed token. */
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

async function orgPost(conn: Connection, path: string, body: Record<string, unknown>) {
  const res = await fetch(`${base}/api/auth/organization${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base, cookie: conn.cookie },
    body: JSON.stringify(body),
  });
  return { ok: res.ok, status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}


async function memberIdOf(admin: Connection, orgId: unknown, email: string): Promise<string | undefined> {
  const res = await fetch(`${base}/api/auth/organization/list-members?organizationId=${encodeURIComponent(String(orgId))}`, {
    headers: { origin: base, cookie: admin.cookie },
  });
  const body = (await res.json()) as { members?: { id: string; user?: { email?: string } }[] };
  return body.members?.find((m) => m.user?.email === email)?.id;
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
  // Bob gets the learner's real address when given, so his verification email can be opened.
  const b = inviteeEmail ? { ...account("bob"), email: inviteeEmail } : account("bob");
  const alice = await connect(http, base, a, { mode: "sign-up" });
  check("Alice signed up through OAuth", !!alice.accessToken, alice.pages.join(" -> "));
  await sleep(4_000);
  const bob = await connect(http, base, b, { mode: "sign-up" });
  check("Bob signed up through OAuth", !!bob.accessToken, bob.pages.join(" -> "));
  const ac = claims(alice.accessToken);
  check("token audience is this /mcp", [ac.aud].flat().includes(`${base}/mcp`));
  check("Alice and Bob each got their own company", claims(bob.accessToken).org_id !== ac.org_id);

  // 3. The tools, and a new company with no data.
  const tools = await rpc(alice.accessToken, "tools/list");
  const listed7 = tools.reply?.result?.tools ?? [];
  check(
    "tools/list has the 32 tools",
    listed7.map((t) => t.name).sort().join(",") ===
      "add_policy_document,add_to_draft,answer_business_question,approve_report,bulk_import_orders,clear_draft,compare_designs,create_order,describe_schema,find_products,generate_sales_report,get_company_settings,get_import_status,get_my_plan,get_report_status,get_sales_summary,invite_member,list_audit_log,list_company_members,list_my_companies,list_orders,list_recent_events,open_order_form,remove_member,search_sales_policy,show_dashboard,start_sales_report,submit_draft,update_company_playbook,update_company_settings,upgrade_plan,view_draft",
  );
  const schema = await tool(alice.accessToken, "describe_schema");
  const tables = ((schema.reply?.result?.structuredContent as { tables?: { table: string; primaryKey: string[] }[] } | undefined)?.tables ?? []);
  check("describe_schema reads 6 tables from Neon", tables.length === 6, tables.map((t) => t.table).join(", ") || text(schema).slice(0, 80));
  check("every primary key starts with org_id", tables.length > 0 && tables.every((t) => t.primaryKey[0] === "org_id"));
  const emptyAnswer = await tool(bob.accessToken, "answer_business_question", { question: "best_customers" });
  check("Bob's new company has no sales (empty answer, no error)", !emptyAnswer.reply?.result?.isError && rowsOf(emptyAnswer).length === 0, text(emptyAnswer).slice(0, 80));
  const adminList = await tool(alice.accessToken, "list_company_members");
  check("Alice (admin of her personal company) can list members", !adminList.reply?.result?.isError, text(adminList).split("\n")[0]);
  const sqlTry = await tool(alice.accessToken, "answer_business_question", { question: "SELECT * FROM customers" });
  check("SQL in place of a question is refused", (sqlTry.reply?.result?.isError ?? !!sqlTry.reply?.error) === true);

  // Step 8: search by meaning, with the deployed Worker's real bge-m3 (AI binding).
  type Searched = { abstained?: boolean; bestSimilarity?: number | null; passages?: { document: string; line: number }[] };
  const added = await tool(alice.accessToken, "add_policy_document", {
    document_id: "smoke-returns",
    text: "# Returns\n1. Customers may return unopened products within 14 days of delivery for a full credit note.\n2. Opened products cannot be returned unless they are faulty.",
  });
  check("add_policy_document stores 2 rules", (added.reply?.result?.structuredContent as { rules?: number } | undefined)?.rules === 2, text(added).slice(0, 100));
  const found = await tool(alice.accessToken, "search_sales_policy", { question: "Can a shop send back a sealed box it got last week?" });
  const fr = found.reply?.result?.structuredContent as Searched | undefined;
  check(
    "search_sales_policy cites smoke-returns line 1 for a paraphrased question",
    fr?.abstained === false && fr.passages?.[0]?.document === "smoke-returns" && fr.passages[0].line === 1,
    text(found).split("\n").slice(0, 3).join(" | "),
  );
  const off = await tool(alice.accessToken, "search_sales_policy", { question: "What time does the warehouse open on Sundays?" });
  const or = off.reply?.result?.structuredContent as Searched | undefined;
  check("an off-topic question abstains", or?.abstained === true && (or.passages?.length ?? -1) === 0, `best similarity ${or?.bestSimilarity}`);
  const bobSearch = await tool(bob.accessToken, "search_sales_policy", { question: "Can a shop send back a sealed box it got last week?" });
  const br = bobSearch.reply?.result?.structuredContent as Searched | undefined;
  check("Bob's company never sees Alice's policy (abstains, no documents)", br?.abstained === true && br.bestSimilarity === null);

  // Step 08: the tenant context and per-company settings.
  const settings = await tool(alice.accessToken, "get_company_settings");
  const st = settings.reply?.result?.structuredContent as { tier?: string; database?: string } | undefined;
  check("get_company_settings: Alice's company is on the shared tier, database stockroom", st?.tier === "shared" && st?.database === "stockroom", text(settings).split("\n").at(-1));
  const changed = await tool(alice.accessToken, "update_company_settings", { currency: "USD" });
  check("admin Alice can change her company's settings", changed.reply?.result?.isError !== true);
  const bobSettings = await tool(bob.accessToken, "get_company_settings");
  check("Bob's company keeps its own settings", (bobSettings.reply?.result?.structuredContent as { settings?: { currency?: string } } | undefined)?.settings?.currency === "PKR");

  // Step 09: the MCP Apps widgets. Rendering itself is checked by hand in Claude and ChatGPT.
  const MIME = "text/html;profile=mcp-app";
  const LINKS: Record<string, string> = {
    list_orders: "ui://stockroom/orders-table.html",
    get_sales_summary: "ui://stockroom/sales-chart.html",
    show_dashboard: "ui://stockroom/dashboard.html",
    get_my_plan: "ui://stockroom/plan-card.html",
    open_order_form: "ui://stockroom/order-form.html",
  };
  const widgetList = await rpc(alice.accessToken, "resources/list");
  const widgets = widgetList.reply?.result?.resources ?? [];
  check("resources/list has the 6 widgets, all text/html;profile=mcp-app", widgets.length === 6 && widgets.every((w) => w.mimeType === MIME), widgets.map((w) => w.uri).join(", "));
  check(
    "each widget tool links to its ui:// resource",
    Object.entries(LINKS).every(([name, uri]) => listed7.find((t) => t.name === name)?._meta?.ui?.resourceUri === uri),
  );
  for (const uri of Object.values(LINKS)) {
    const page = await rpc(alice.accessToken, "resources/read", { uri });
    const html = page.reply?.result?.contents?.[0]?.text ?? "";
    check(`${uri} is a self-contained page`, html.startsWith("<!doctype html>") && !/<script[^>]+src=/i.test(html), `${Math.round(html.length / 1024)} KB`);
  }
  const bobForm = await tool(bob.accessToken, "open_order_form");
  const bf = bobForm.reply?.result?.structuredContent as { customers?: unknown[]; products?: unknown[] } | undefined;
  check("Bob's empty company gets an empty order form (no other company's customers)", bf?.customers?.length === 0 && bf?.products?.length === 0, text(bobForm).slice(0, 80));

  // Step 10: Skills over MCP. Everyone gets the shared skill plus ONE playbook skill built
  // from their own company's playbook; results depend on the caller, so they are private.
  const PLAYBOOK_URI = "skill://stockroom/company-playbook/SKILL.md";
  type SkillList = { skills?: { uri: string; frontmatter?: { name?: string } }[]; cacheScope?: string };
  const aliceSkills = (await rpc(alice.accessToken, "skills/list")).reply?.result as unknown as SkillList | undefined;
  check(
    "skills/list: the shared skill and the company playbook, private",
    (aliceSkills?.skills ?? []).map((k) => k.frontmatter?.name).sort().join(",") === "company-playbook,monthly-sales-review" && aliceSkills?.cacheScope === "private",
    (aliceSkills?.skills ?? []).map((k) => k.uri).join(", "),
  );
  const mark = `SMOKE-${crypto.randomUUID().slice(0, 6)}`;
  const setPlaybook = await tool(alice.accessToken, "update_company_playbook", { signoff_steps: [`${mark}: orders above PKR 500,000 need the sales manager's approval.`] });
  check("admin Alice updates her company playbook", !setPlaybook.reply?.result?.isError, text(setPlaybook).split("\n")[0]);
  const readPlaybook = async (token: string) => (await rpc(token, "resources/read", { uri: PLAYBOOK_URI })).reply?.result?.contents?.[0]?.text ?? "";
  check("Alice's playbook skill carries her sign-off step", (await readPlaybook(alice.accessToken)).includes(mark));
  const bobPlaybook = await readPlaybook(bob.accessToken);
  check("Bob's playbook skill never shows Alice's playbook", bobPlaybook.length > 0 && !bobPlaybook.includes(mark));

  // Step 20: a new company is on the free plan, its usage is its own, and the webhook needs a signature.
  const planOf = async (token: string) => (await tool(token, "get_my_plan", {})).reply?.result?.structuredContent as { plan?: string; unitsUsed?: number } | undefined;
  const [aliceBefore, bobBefore] = [await planOf(alice.accessToken), await planOf(bob.accessToken)];
  await tool(alice.accessToken, "get_company_settings", {});
  const [aliceAfter, bobAfter] = [await planOf(alice.accessToken), await planOf(bob.accessToken)];
  check("get_my_plan: a new company is on the Free plan", aliceBefore?.plan === "Free", JSON.stringify(aliceBefore));
  check("tenant isolation: Alice's call uses one unit of her company and none of Bob's", (aliceAfter?.unitsUsed ?? 0) - (aliceBefore?.unitsUsed ?? 0) === 1 && aliceAfter !== undefined && bobAfter?.unitsUsed === bobBefore?.unitsUsed);
  const forged = await fetch(`${base}/stripe/webhook`, { method: "POST", headers: { "stripe-signature": "t=1,v1=00" }, body: "{}" });
  check("the Stripe webhook refuses an event without a valid signature", forged.status === 400, `HTTP ${forged.status}`);

  // 4. With --seed: Alice's company gets the demo data; Bob's does not.
  if (seedTarget) {
    const copied = await seed(seedTarget, String(ac.org_id));
    check("seeded Alice's company with the demo data", copied > 1000, `${copied} rows`);

    // Search by meaning over the catalog. The demo company's descriptions are embedded by
    // `npm run embed`, and seeding copies the vectors with the products. Without that run this
    // tool answers "nothing found" for everything, so it is checked against a live answer.
    const meant = await tool(alice.accessToken, "find_products", { description: "something to clean greasy pans" });
    const mr = meant.reply?.result?.structuredContent as { abstained?: boolean; products?: { name: string }[] } | undefined;
    check("find_products finds the dishwashing liquid from a need in other words", mr?.abstained === false && mr.products?.some((p) => /dishwash/i.test(p.name)) === true, text(meant).split("\n").slice(0, 2).join(" | "));
    const coded = await tool(alice.accessToken, "find_products", { description: "What is SKU-007?" });
    check("find_products finds a product by its code", (coded.reply?.result?.structuredContent as { matchedBy?: string; products?: { sku: string }[] } | undefined)?.products?.map((p) => p.sku).join() === "SKU-007", text(coded).split("\n").slice(-2).join(" | ").slice(0, 120));
    const best = await tool(alice.accessToken, "answer_business_question", { question: "best_customers", limit: 3 });
    check("Alice best_customers returns 3 rows", rowsOf(best).length === 3, rowsOf(best).map((r) => r.customer).join(", "));
    let allTen = true;
    for (const q of QUESTIONS) {
      const r = await tool(alice.accessToken, "answer_business_question", { question: q, from: "2026-01-01", to: "2026-11-30" });
      if (r.reply?.result?.isError) {
        allTen = false;
        console.log(`  ${q}: ${text(r).slice(0, 100)}`);
      }
    }
    check("all ten questions answer without error", allTen);
    const cities = await tool(alice.accessToken, "compare_designs", { comparison: "customer_cities" });
    check("compare_designs finds Ali Traders in two cities", text(cities).includes("Ali Traders") && text(cities).includes("Hyderabad, Karachi"));
    // Step 6 tools: paging, summaries and a transactional write.
    const page1 = await tool(alice.accessToken, "list_orders", { limit: 50 });
    const p1 = page1.reply?.result?.structuredContent as { orders?: { orderNo: string }[]; nextCursor?: string | null; matching?: { orders: number } } | undefined;
    check("list_orders: 50 orders, a cursor, 361 matching", p1?.orders?.length === 50 && !!p1.nextCursor && p1.matching?.orders === 361, text(page1).split("\n")[0]);
    const page2 = await tool(alice.accessToken, "list_orders", { limit: 50, cursor: p1?.nextCursor });
    const p2 = page2.reply?.result?.structuredContent as { orders?: { orderNo: string }[] } | undefined;
    const overlap = (p2?.orders ?? []).filter((o) => p1?.orders?.some((x) => x.orderNo === o.orderNo)).length;
    check("list_orders: page 2 continues with no overlap", (p2?.orders?.length ?? 0) === 50 && overlap === 0);
    const months = await tool(alice.accessToken, "get_sales_summary", { group_by: "month", limit: 36 });
    const totals = (months.reply?.result?.structuredContent as { totals?: { revenue: number } } | undefined)?.totals;
    check("get_sales_summary: total revenue 3546895", totals?.revenue === 3546895, text(months).split("\n")[0]);
    const unconfirmed = await once(alice.accessToken, "create_order", { customer_id: 4, items: [{ sku: "SKU-003", quantity: 2 }] });
    check("create_order asks first, with the total, and records nothing without a yes", unconfirmed.reply?.result?.isError === true && text(unconfirmed).startsWith("NOT DONE YET") && text(unconfirmed).includes("Total PKR"));
    const created = await tool(alice.accessToken, "create_order", { customer_id: 4, items: [{ sku: "SKU-003", quantity: 2 }] });
    const order = created.reply?.result?.structuredContent as { orderNo?: string } | undefined;
    check("create_order records SO-10362", order?.orderNo === "SO-10362", text(created).split("\n")[0]);
    const firstNow = await tool(alice.accessToken, "list_orders", { limit: 1 });
    check("the new order is the newest in list_orders", text(firstNow).includes("SO-10362"));
    const bobOrder = await tool(bob.accessToken, "create_order", { customer_id: 4, items: [{ sku: "SKU-003", quantity: 1 }] });
    const bobMissing = await tool(bob.accessToken, "create_order", { customer_id: 99999, items: [{ sku: "SKU-003", quantity: 1 }] });
    check(
      "Bob cannot order for Alice's customer: same 'not found' as a missing one",
      bobOrder.reply?.result?.isError === true && text(bobOrder).replace(" 4 ", " N ") === text(bobMissing).replace(" 99999 ", " N "),
      text(bobOrder).slice(0, 80),
    );
    const bobBest = await tool(bob.accessToken, "answer_business_question", { question: "best_customers" });
    check("Bob (another company) still sees no sales", rowsOf(bobBest).length === 0 && !JSON.stringify(bobBest.reply).includes("Ali Traders"));

    // Step 11: a draft order kept in Alice's own UserState Durable Object across calls.
    type DraftView = { exists?: boolean; lines?: { sku: string; quantity: number }[] };
    await tool(alice.accessToken, "add_to_draft", { customer_id: 4, items: [{ sku: "SKU-003", quantity: 1 }] });
    const added = await tool(alice.accessToken, "add_to_draft", { items: [{ sku: "SKU-003", quantity: 2 }, { sku: "SKU-001", quantity: 1 }] });
    const dv = added.reply?.result?.structuredContent as DraftView | undefined;
    check("add_to_draft twice: SKU-003 x3 and SKU-001 x1 in Alice's draft", JSON.stringify(dv?.lines?.map((l) => [l.sku, l.quantity])) === '[["SKU-003",3],["SKU-001",1]]', text(added).split("\n")[0]);
    const bobDraft = await tool(bob.accessToken, "view_draft");
    check("Bob (another company) has no draft", (bobDraft.reply?.result?.structuredContent as DraftView | undefined)?.exists === false);
    const submitted = await tool(alice.accessToken, "submit_draft");
    const so = submitted.reply?.result?.structuredContent as { orderNo?: string; draftCleared?: boolean } | undefined;
    check("submit_draft records SO-10363 and clears the draft", so?.orderNo === "SO-10363" && so.draftCleared === true, text(submitted).split("\n")[0]);
    const resubmit = await tool(alice.accessToken, "submit_draft");
    check("a second submit_draft records nothing", resubmit.reply?.result?.isError === true && text(resubmit).includes("no products"));

    // Step 12: a bulk import through the real queue. 60 rows, two of them bad on purpose.
    type ImportView = { importId?: string; status?: string; finished?: boolean; done?: number; failed?: number; failures?: { reason: string; rows: number[] }[] };
    const lines = Array.from({ length: 60 }, (_, i) => `2024-02-${String((i % 28) + 1).padStart(2, "0")},${(i % 5) + 1},SKU-00${(i % 3) + 1},${(i % 9) + 1},125.50`);
    lines[6] = "2024-02-31,1,SKU-001,1,100"; // row 7: not a date
    lines[51] = "2024-02-01,1,SKU-999,1,100"; // row 52: not a product
    const t0 = Date.now();
    const bulk = await tool(alice.accessToken, "bulk_import_orders", { csv: ["order_date,customer_id,sku,quantity,unit_price", ...lines].join("\n") });
    const importId = (bulk.reply?.result?.structuredContent as ImportView | undefined)?.importId;
    check("bulk_import_orders answers with an import ID at once", !!importId, `${Date.now() - t0} ms; ${text(bulk).split("\n")[0]}`);
    let view: ImportView | undefined;
    for (let i = 0; i < 40 && !view?.finished; i++) {
      await sleep(2_000);
      view = (await tool(alice.accessToken, "get_import_status", { import_id: importId })).reply?.result?.structuredContent as ImportView | undefined;
    }
    check("the queue finished the import: 58 orders saved, rows 7 and 52 failed", view?.status === "finished" && view.done === 58 && view.failed === 2, `${Math.round((Date.now() - t0) / 1000)} s; ${JSON.stringify(view?.failures?.map((f) => [f.rows, f.reason]))}`);
    const feb = await tool(alice.accessToken, "list_orders", { from: "2024-02-01", to: "2024-02-29", limit: 1 });
    check("list_orders counts the imported orders", ((feb.reply?.result?.structuredContent as { matching?: { orders?: number } } | undefined)?.matching?.orders ?? 0) >= 58, text(feb).split("\n")[0]);
    const bobImport = await tool(bob.accessToken, "get_import_status", { import_id: importId });
    check("Bob (another company) cannot see Alice's import", bobImport.reply?.result?.isError === true && text(bobImport).includes("no import with that ID"));

    // Step 13: a yearly sales report, built by the real Workflow, approved and published.
    type ReportSeen = { reportId?: string; status?: string; ordersRead?: number; summary?: { totals?: { orders?: number; revenue?: number }; months?: unknown[] } | null };
    const started = await tool(alice.accessToken, "start_sales_report", { year: 2026 });
    const reportId = (started.reply?.result?.structuredContent as ReportSeen | undefined)?.reportId;
    check("start_sales_report answers with a report ID at once", !!reportId, text(started).split("\n")[0]);
    const until = async (wanted: string): Promise<ReportSeen | undefined> => {
      let seen: ReportSeen | undefined;
      for (let i = 0; i < 45; i++) {
        seen = (await tool(alice.accessToken, "get_report_status", { report_id: reportId })).reply?.result?.structuredContent as ReportSeen | undefined;
        if (seen?.status === wanted || seen?.status === "failed" || seen?.status === "refused") break;
        await sleep(2_000);
      }
      return seen;
    };
    const ready = await until("waiting_approval");
    // Step 19: one screen from several parts, with the same total as the chart.
    const screen = await tool(alice.accessToken, "show_dashboard", { sections: ["kpis", "recent_orders", "my_draft"] });
    const parts = (screen.reply?.result?.structuredContent as { sections?: { id: string; cards?: { value: number }[] }[] } | undefined)?.sections;
    const chart = await tool(alice.accessToken, "get_sales_summary", { group_by: "month", limit: 36 });
    const chartTotal = (chart.reply?.result?.structuredContent as { totals?: { revenue: number } } | undefined)?.totals?.revenue;
    check("show_dashboard: the chosen parts in order, with the chart's total", parts?.map((p) => p.id).join() === "kpis,recent_orders,my_draft" && parts[0]?.cards?.[0]?.value === chartTotal);

    const year = await tool(alice.accessToken, "get_sales_summary", { group_by: "month", from: "2026-01-01", to: "2026-12-31" });
    const yearTotals = (year.reply?.result?.structuredContent as { totals?: { orders?: number; revenue?: number } } | undefined)?.totals;
    check(
      "the Workflow's totals equal get_sales_summary for the same year",
      ready?.status === "waiting_approval" && !!ready.summary?.totals?.orders && ready.summary.totals.orders === yearTotals?.orders && ready.summary.totals.revenue === yearTotals?.revenue,
      `${ready?.status}; ${ready?.summary?.totals?.orders} orders, ${ready?.summary?.totals?.revenue} PKR`,
    );
    const bobReport = await tool(bob.accessToken, "approve_report", { report_id: reportId });
    check("Bob (admin of another company) cannot approve Alice's report", bobReport.reply?.result?.isError === true && text(bobReport).includes("no report with that ID"));
    const approve = await tool(alice.accessToken, "approve_report", { report_id: reportId });
    check("admin Alice approves the report", !approve.reply?.result?.isError, text(approve).split("\n")[0]);
    check("the report is published", (await until("published"))?.status === "published");

    // Step 14: the same report as an MCP task, from a client that declares the extension.
    const startTask = (from: string, to: string) => taskRpc(alice.accessToken, "tools/call", { name: "generate_sales_report", arguments: { from, to } });
    const follow = async (taskId: string | undefined, wanted: string): Promise<Task | undefined> => {
      let seen: Task | undefined;
      for (let i = 0; i < 45; i++) {
        seen = (await taskRpc(alice.accessToken, "tasks/get", { taskId }))?.result;
        if (seen?.status === wanted || ["completed", "failed", "cancelled"].includes(seen?.status ?? "")) break;
        await sleep(2_000);
      }
      return seen;
    };
    const handle = (await startTask("2026-01-01", "2026-12-31"))?.result;
    check("generate_sales_report answers with a task handle at once", handle?.resultType === "task" && handle.status === "working" && !handle.result);
    const bobTask = await taskRpc(bob.accessToken, "tasks/get", { taskId: handle?.taskId });
    const bobCancel = await taskRpc(bob.accessToken, "tasks/cancel", { taskId: handle?.taskId });
    check("tenant isolation: Bob's tasks/get and tasks/cancel refuse Alice's task", bobTask?.error?.code === -32602 && bobCancel?.error?.code === -32602, bobTask?.error?.message);
    const done = await follow(handle?.taskId, "completed");
    check(
      "tasks/get returns the finished report with the same totals",
      done?.status === "completed" && done.result?.structuredContent?.summary?.totals?.orders === yearTotals?.orders && done.result?.structuredContent?.summary?.totals?.revenue === yearTotals?.revenue,
      `${done?.status}; ${done?.result?.structuredContent?.summary?.totals?.orders} orders`,
    );
    const large = (await startTask("2025-06-01", "2026-12-31"))?.result;
    const asking = await follow(large?.taskId, "input_required");
    check("a report over more than a year waits in input_required and states its size", asking?.status === "input_required" && /\d+ orders/.test(asking.inputRequests?.["confirm-size"]?.params?.message ?? ""), asking?.inputRequests?.["confirm-size"]?.params?.message);
    await taskRpc(alice.accessToken, "tasks/update", { taskId: large?.taskId, inputResponses: { "confirm-size": { action: "accept", content: { confirm: true } } } });
    check("after the answer it finishes", (await follow(large?.taskId, "completed"))?.status === "completed");
    const stop = (await startTask("2025-06-01", "2026-12-31"))?.result;
    await follow(stop?.taskId, "input_required");
    await taskRpc(alice.accessToken, "tasks/cancel", { taskId: stop?.taskId });
    const stopped = await follow(stop?.taskId, "cancelled");
    check("tasks/cancel cancels a task", stopped?.status === "cancelled", stopped?.statusMessage);
    const plain = await rpc(alice.accessToken, "tasks/get", { taskId: handle?.taskId });
    check("a client that did not declare Tasks is refused tasks/get (-32021)", plain.reply?.error?.code === -32021);

    // Step 15: business events, read by poll, by the fallback tool and by a real webhook.
    interface Event { eventId?: string; name?: string; data?: { orderNo?: string; month?: string; total?: number; threshold?: number } }
    interface EventReply { events?: Event[]; cursor?: string; id?: string }
    const events = async (token: string, method: string, params: Record<string, unknown> = {}) =>
      (await rpc(token, `events/${method}`, params)).reply as { result?: EventReply; error?: { code: number; message: string; data?: unknown } } | undefined;
    const offered = (await events(alice.accessToken, "list"))?.result?.events?.map((e) => e.name).join(",");
    check("events/list offers order.created and sales.threshold_reached", offered === "order.created,sales.threshold_reached", offered);
    const from = (await events(alice.accessToken, "poll", { name: "order.created" }))?.result?.cursor;
    const bobFrom = (await events(bob.accessToken, "poll", { name: "order.created" }))?.result?.cursor;

    if (existsSync(".env.receiver")) process.loadEnvFile(".env.receiver");
    const { RECEIVER_URL: receiver, RECEIVER_SECRET: secret } = process.env;
    const delivery = { mode: "webhook", url: `${receiver}/hook`, secret };
    if (receiver && secret) {
      const subscribed = await events(alice.accessToken, "subscribe", { name: "order.created", delivery });
      check("events/subscribe: the receiver answered the challenge", !!subscribed?.result?.id, subscribed?.error ? JSON.stringify(subscribed.error) : subscribed?.result?.id);
      const inside = await events(alice.accessToken, "subscribe", { name: "order.created", delivery: { url: "https://169.254.169.254/latest", secret } });
      check("a webhook to an internal address is refused", inside?.error?.code === -32602, inside?.error?.message);
    }

    await tool(alice.accessToken, "update_company_settings", { monthly_sales_threshold: 1 });
    const sentAt = Date.now();
    const evented = await tool(alice.accessToken, "create_order", { customer_id: 1, items: [{ sku: "SKU-001", quantity: 2 }] });
    const eventedNo = (evented.reply?.result?.structuredContent as { orderNo?: string } | undefined)?.orderNo;
    const page = (await events(alice.accessToken, "poll", { name: "order.created", cursor: from }))?.result;
    check("create_order emits one order.created, read with events/poll", !!eventedNo && page?.events?.length === 1 && page.events[0]?.data?.orderNo === eventedNo, eventedNo);
    const recent = (await tool(alice.accessToken, "list_recent_events", { limit: 5 })).reply?.result?.structuredContent as { events?: Event[] } | undefined;
    const reached = recent?.events?.filter((e) => e.name === "sales.threshold_reached") ?? [];
    check("the month's sales crossed the threshold: sales.threshold_reached, once", reached.length === 1 && reached[0]?.data?.threshold === 1, JSON.stringify(reached[0]?.data));
    const bobEvents = (await events(bob.accessToken, "poll", { name: "order.created", cursor: bobFrom }))?.result?.events;
    const bobRecent = (await tool(bob.accessToken, "list_recent_events")).reply?.result?.structuredContent as { events?: Event[] } | undefined;
    check("tenant isolation: Bob's company gets neither event", bobEvents?.length === 0 && bobRecent?.events?.length === 0);

    if (receiver && secret) {
      type Arrived = { times: number; event: Event };
      const inbox = async () => (await (await fetch(`${receiver}/received`, { headers: { authorization: `Bearer ${secret}` } })).json()) as Arrived[];
      let arrived: Arrived | undefined;
      for (let i = 0; i < 30 && !arrived; i++) {
        arrived = (await inbox()).find((r) => r.event.eventId === page?.events?.[0]?.eventId);
        if (!arrived) await sleep(1_000);
      }
      check("the signed webhook arrived once, with the same event ID", arrived?.times === 1 && arrived.event.data?.orderNo === eventedNo, `${Math.round((Date.now() - sentAt) / 1000)} s`);
      const ended = await events(alice.accessToken, "unsubscribe", { name: "order.created", delivery: { url: delivery.url } });
      check("events/unsubscribe ends the subscription", !!ended?.result && !ended.error);
    } else {
      console.log("INFO  no .env.receiver: the webhook checks were skipped (npm run receiver:deploy)");
    }
  } else {
    console.log("INFO  run with --seed dev|prod to check answers on the demo data");
  }

  // Step 16: confirmations, scopes and the audit log.
  const asked = await once(alice.accessToken, "update_company_settings", { currency: "AED" });
  const sealed = /\n(v1\.\S+)$/.exec(text(asked))?.[1] ?? "";
  const unchanged = await tool(alice.accessToken, "get_company_settings");
  check("a destructive tool asks first and changes nothing", text(asked).startsWith("NOT DONE YET") && !text(unchanged).includes("AED"), text(asked).split("\n")[0]);
  const refusedWith = async (token: string, args: Record<string, unknown>) => text(await once(token, "update_company_settings", args)).includes("not valid for this call");
  check("a confirmation for other arguments is refused", await refusedWith(alice.accessToken, { currency: "EUR", confirmation_token: sealed }));
  check("tenant isolation: Bob cannot use Alice's confirmation", await refusedWith(bob.accessToken, { currency: "AED", confirmation_token: sealed }));
  check("a changed confirmation is refused", await refusedWith(alice.accessToken, { currency: "AED", confirmation_token: `${sealed.slice(0, -2)}xx` }));
  const used = await once(alice.accessToken, "update_company_settings", { currency: "AED", confirmation_token: sealed });
  check("the right confirmation works once", !used.reply?.result?.isError && (await refusedWith(alice.accessToken, { currency: "AED", confirmation_token: sealed })));
  await sleep(2_000);
  const audit = (await tool(alice.accessToken, "list_audit_log", { tool: "update_company_settings" })).reply?.result?.structuredContent as { calls?: { outcome: string }[] } | undefined;
  const outcomes = new Set(audit?.calls?.map((c) => c.outcome));
  check("the audit log has the asked, refused and completed calls", ["needs_confirmation", "refused", "ok"].every((o) => outcomes.has(o)), [...outcomes].join(", "));
  const bobAudit = (await tool(bob.accessToken, "list_audit_log", { tool: "update_company_settings" })).reply?.result?.structuredContent as { calls?: unknown[] } | undefined;
  check("Bob's company sees only its own calls", bobAudit?.calls?.length === 1, `${bobAudit?.calls?.length} (the one refused above)`);
  const readOnly = await connect(http, base, a, { mode: "sign-in", scope: "openid stockroom:read" });
  const denied = await once(readOnly.accessToken, "create_order", { customer_id: 1, items: [{ sku: "SKU-001", quantity: 1 }] });
  check("a read-only connection cannot record an order (403, names the missing scope)", denied.status === 403 && (denied.headers.get("www-authenticate") ?? "").includes("stockroom:write"), `HTTP ${denied.status}`);

  // 5. Roles: Alice invites Bob as a member of her company.
  const invite = await orgPost(alice, "/invite-member", { email: b.email, role: "member", organizationId: ac.org_id });
  check("Alice invites Bob as member", invite.ok, `HTTP ${invite.status}`);
  // The README's rule: only a signed-in user whose VERIFIED email matches may accept.
  const early = await orgPost(bob, "/accept-invitation", { invitationId: invite.body.id });
  check(
    "Bob, email not verified yet, cannot accept (403)",
    early.status === 403 && early.body.code === "EMAIL_VERIFICATION_REQUIRED_BEFORE_ACCEPTING_OR_REJECTING_INVITATION",
    `HTTP ${early.status}`,
  );
  if (!inviteeEmail) {
    console.log("INFO  member, role-change and removal checks skipped: rerun with --invitee-email <an address you can read>");
    console.log(failures === 0 ? "\nALL PASS (invitation checks partly skipped)" : `\n${failures} FAILED`);
    process.exit(failures === 0 ? 0 : 1);
  }
  const sent = await fetch(`${base}/api/auth/send-verification-email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base, cookie: bob.cookie },
    body: JSON.stringify({ email: b.email, callbackURL: "/accept-invitation" }),
  });
  check("the server sends Bob's verification email", sent.ok, `HTTP ${sent.status}`);
  if (!sent.ok) throw new Error("no verification email was sent: is EMAIL_PROVIDER set up?");
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  await prompt.question(`ACTION  open the "Verify your email address for Stockroom" link sent to ${b.email}, then press Enter here... `);
  prompt.close();
  const accept = await orgPost(bob, "/accept-invitation", { invitationId: invite.body.id });
  check("Bob, now verified, accepts the invitation", accept.ok, `HTTP ${accept.status}`);
  await sleep(4_000);
  const bobInA = await connect(http, base, b, { mode: "sign-in", companyId: String(ac.org_id), clientId: bob.clientId });
  check("Bob reconnects and chooses Alice's company", claims(bobInA.accessToken).org_id === ac.org_id, bobInA.pages.join(" -> "));
  const refused = await tool(bobInA.accessToken, "list_company_members");
  check("member Bob is refused list_company_members (403-style)", refused.reply?.result?.isError === true && text(refused).includes("403"));
  // Step 11: Alice's draft object is per user, so Bob in Alice's company does not see it either.
  const bobInADraft = await tool(bobInA.accessToken, "view_draft");
  check("Bob in Alice's company has his own (empty) draft", (bobInADraft.reply?.result?.structuredContent as { exists?: boolean } | undefined)?.exists === false);
  // Step 12: importing is for admins; Bob is a member of Alice's company.
  const memberImport = await tool(bobInA.accessToken, "bulk_import_orders", { csv: "order_date,customer_id,sku,quantity,unit_price\n2024-02-01,1,SKU-001,1,100" });
  check("member Bob is refused bulk_import_orders", memberImport.reply?.result?.isError === true && text(memberImport).includes("admin"));
  // Step 13: so is approving a report.
  const memberApproval = await tool(bobInA.accessToken, "approve_report", { report_id: crypto.randomUUID() });
  check("member Bob is refused approve_report", memberApproval.reply?.result?.isError === true && text(memberApproval).includes("admin"));
  if (seedTarget) {
    const bobInABest = await tool(bobInA.accessToken, "answer_business_question", { question: "best_customers", limit: 3 });
    check("in Alice's company, Bob reads the company's sales", rowsOf(bobInABest).length === 3);
  }
  const listed = await tool(alice.accessToken, "list_company_members");
  check("admin Alice sees exactly 2 members", (listed.reply?.result?.structuredContent as { total?: number } | undefined)?.total === 2);

  // 6. Role changes take effect on Bob's next request, with the same token.
  const bobMemberId = await memberIdOf(alice, ac.org_id, b.email);
  const promote = await orgPost(alice, "/update-member-role", { memberId: bobMemberId, role: "admin", organizationId: ac.org_id });
  check("Alice promotes Bob to admin", promote.ok, `HTTP ${promote.status}`);
  const asAdmin = await tool(bobInA.accessToken, "list_company_members");
  check("promoted Bob's SAME token can now list members", asAdmin.reply?.result?.isError !== true);
  const demote = await orgPost(alice, "/update-member-role", { memberId: bobMemberId, role: "member", organizationId: ac.org_id });
  check("Alice demotes Bob to member", demote.ok, `HTTP ${demote.status}`);
  const again = await tool(bobInA.accessToken, "list_company_members");
  check("demoted Bob is refused again", again.reply?.result?.isError === true);
  const selfPromote = await orgPost(bobInA, "/update-member-role", { memberId: bobMemberId, role: "admin", organizationId: ac.org_id });
  check("member Bob cannot promote himself", !selfPromote.ok, `HTTP ${selfPromote.status}`);

  // 7. Removal takes effect on Bob's next request, with the same token.
  const removed = await orgPost(alice, "/remove-member", { memberIdOrEmail: b.email, organizationId: ac.org_id });
  check("Alice removes Bob", removed.ok, `HTTP ${removed.status}`);
  const after = await rpc(bobInA.accessToken, "tools/list");
  check("removed Bob's token is refused with 403", after.status === 403, `HTTP ${after.status}`);

  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error: unknown) => {
  // Error messages from the helper name endpoints and statuses, never secrets.
  console.error("Smoke test stopped:", error instanceof Error ? error.message : String(error));
  process.exit(1);
});
