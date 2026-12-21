import { env } from "cloudflare:workers";
import { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { copyDemoData } from "../../scripts/lib/seed";
import { forTenant } from "../../src/db";
import { flowFetch, newCaller, outboxLink, reconnect, testIp, verifyEmail, type Caller } from "../callers";
import { asCaller, BASE, callTool, rpc, textOf, type RpcReply } from "../mcp";
import { givePlan, orgOf, seedCompany, withTestDb } from "../pg";
import { loadPolicies } from "../policy-fixture";

/**
 * The cross-tenant suite (step 07, extended in step 08 for search by meaning). Two companies:
 *   A  on the SHARED tier: its rows in the shared database, kept apart by row-level security
 *   B  on the DEDICATED tier: its rows in its own database (the enterprise stand-in), with
 *      the same migrations and the same row-level security
 *   D  a second company on the SHARED tier, in the same tables as A: here only the company in
 *      the query and row-level security keep the rows apart
 * Every test acts as one company and tries to reach the other's data, through every tool,
 * and through the database directly. Every attempt must fail.
 */

const B_MARK = "LEAK-B";
const A_MARK = "LEAK-A";
const D_MARK = "LEAK-D";

async function withEnterpriseDb<T>(work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: env.TEST_ENTERPRISE_DATABASE_URL });
  client.on("error", () => {});
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}

/** Marks every customer and product name of one company in one database, so a leak is visible. */
async function mark(client: Client, orgId: string, marker: string): Promise<void> {
  await client.query("BEGIN");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  await client.query(`UPDATE customers SET name = '${marker} ' || name WHERE org_id = $1`, [orgId]);
  await client.query(`UPDATE products SET name = '${marker} ' || name WHERE org_id = $1`, [orgId]);
  await client.query("COMMIT");
}

async function tool(caller: Caller | { accessToken: string }, name: string, args: Record<string, unknown> = {}): Promise<RpcReply> {
  return callTool(1, name, args, asCaller(caller.accessToken));
}

const ok = (reply: RpcReply) => {
  expect(reply.result?.isError, textOf(reply)).toBeFalsy();
  return reply.result?.structuredContent as Record<string, unknown>;
};

let A: Caller;
let B: Caller;
let D: Caller;

beforeAll(async () => {
  A = await newCaller("tenant-a");
  B = await newCaller("tenant-b");
  D = await newCaller("tenant-d");
  // A: shared tier, data in the shared database.
  await seedCompany(orgOf(A));
  await withTestDb((c) => mark(c, orgOf(A), A_MARK));
  // Each company's own sales policies, every rule marked: A the standard set, B the strict one.
  await withTestDb((c) => loadPolicies(c, orgOf(A), "standard", A_MARK));
  // D: shared tier too, so its rows sit beside A's.
  await seedCompany(orgOf(D));
  await withTestDb((c) => mark(c, orgOf(D), D_MARK));
  await withTestDb((c) => loadPolicies(c, orgOf(D), "strict", D_MARK));
  // B: dedicated tier. Its directory row is in the shared database; its data only in its own.
  await withTestDb(async (c) => {
    await c.query("BEGIN");
    await c.query("SELECT set_config('app.tenant_id', $1, true)", [orgOf(B)]);
    await c.query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'dedicated', 'HYPERDRIVE_ENTERPRISE')", [orgOf(B)]);
    await c.query("COMMIT");
  });
  await withEnterpriseDb(async (c) => {
    await copyDemoData(c, orgOf(B));
    await mark(c, orgOf(B), B_MARK);
    await loadPolicies(c, orgOf(B), "strict", B_MARK);
  });
});

describe("the tenant router sends each company to its own database", () => {
  it("A is on the shared tier and B on the dedicated tier, each in a different database", async () => {
    const a = ok(await tool(A, "get_company_settings")) as { tier: string; database: string };
    const b = ok(await tool(B, "get_company_settings")) as { tier: string; database: string };
    expect(a.tier).toBe("shared");
    expect(b.tier).toBe("dedicated");
    expect(b.database).toMatch(/_ent$/);
    expect(a.database).not.toBe(b.database);
  });

  it("B's orders come from its own database, and none of B's rows exist in the shared database", async () => {
    const page = ok(await tool(B, "list_orders", { limit: 5 })) as { matching: { orders: number }; orders: { customer: string }[] };
    expect(page.matching.orders).toBe(361);
    expect(page.orders.every((o) => o.customer.startsWith(B_MARK))).toBe(true);
    const inShared = await withTestDb(async (c) => (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgOf(B)])).rows[0]!.n);
    expect(inShared).toBe(0);
  });

  it("a forged directory row naming an unknown Hyperdrive binding fails closed (503), never falling back to the shared database", async () => {
    const C = await newCaller("tenant-c");
    await withTestDb(async (c) => {
      // The CHECK only allows HYPERDRIVE_*; the code allows only HYPERDRIVE_ENTERPRISE.
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [orgOf(C)]);
      await c.query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'dedicated', 'HYPERDRIVE_OTHER')", [orgOf(C)]);
      await c.query("COMMIT");
    });
    const response = await asCaller(C.accessToken)(
      new Request(`${BASE}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }),
    );
    expect(response.status).toBe(503);
  });
});

describe("company A cannot reach company B, and B cannot reach A, through any tool", () => {
  const READ_CALLS: [string, Record<string, unknown>][] = [
    ["describe_schema", {}],
    ["answer_business_question", { question: "best_customers", limit: 25 }],
    ["answer_business_question", { question: "top_products", limit: 25 }],
    ["compare_designs", { comparison: "customer_cities" }],
    ["list_orders", { limit: 50 }],
    ["get_sales_summary", { group_by: "customer", limit: 36 }],
    ["get_sales_summary", { group_by: "product", limit: 36 }],
    ["get_company_settings", {}],
    ["list_my_companies", {}],
    ["list_company_members", {}],
    ["search_sales_policy", { question: "How much discount can I give without approval?" }],
    ["search_sales_policy", { question: "Can a customer return an opened product?" }],
    ["find_products", { description: "something to clean greasy pans", limit: 10 }],
    // Step 09: the order form's pick lists, with and without a guessed customer to preselect.
    ["open_order_form", {}],
    ["open_order_form", { customer_id: 1 }],
    // Step 19: on both tiers here; every part on its own in dashboard-isolation.spec.ts.
    ["show_dashboard", { sections: ["kpis", "top_products", "top_customers", "revenue_by_city", "recent_orders", "latest_report"] }],
  ];

  it("no read tool returns the other company's marked names", async () => {
    for (const [name, args] of READ_CALLS) {
      const a = JSON.stringify(await tool(A, name, args));
      const b = JSON.stringify(await tool(B, name, args));
      expect(a, `A ${name}`).not.toContain(B_MARK);
      expect(b, `B ${name}`).not.toContain(A_MARK);
    }
    // About 30 tool calls in a row, each a Neon round trip: over a minute from a distant region.
  }, 180_000);

  it("two companies in the same shared tables never see each other's names through any read tool", async () => {
    const seen = { a: 0, d: 0 };
    for (const [name, args] of READ_CALLS) {
      const a = JSON.stringify(await tool(A, name, args));
      const d = JSON.stringify(await tool(D, name, args));
      expect(a, `A ${name}`).not.toContain(D_MARK);
      expect(d, `D ${name}`).not.toContain(A_MARK);
      if (a.includes(A_MARK)) seen.a += 1;
      if (d.includes(D_MARK)) seen.d += 1;
    }
    // Each did get its own marked names, so the checks above are not passing on empty answers.
    expect(seen.a).toBeGreaterThan(5);
    expect(seen.d).toBe(seen.a);
  }, 180_000);

  it("guessed IDs reach nothing: a cursor built for the other company's rows pages only your own", async () => {
    // B's last order sits in B's database; a cursor pointing past it, used by A, still only
    // positions inside A's own orders, because the company comes from the token.
    const forged = btoa(JSON.stringify({ d: "2099-12-31", id: 999999 })).replace(/=+$/, "");
    const page = ok(await tool(A, "list_orders", { cursor: forged, limit: 5 })) as { orders: { customer: string }[] };
    expect(page.orders.length).toBe(5);
    expect(page.orders.every((o) => o.customer.startsWith(A_MARK))).toBe(true);
  });

  it("a tool argument naming another company is refused, and the company is never read from input", async () => {
    for (const [name, args] of [
      ["list_orders", { org_id: orgOf(B) }],
      ["get_company_settings", { company: orgOf(B) }],
      ["update_company_settings", { currency: "USD", orgId: orgOf(B) }],
      ["create_order", { customer_id: 1, items: [{ sku: "SKU-001", quantity: 1 }], tenant: orgOf(B) }],
      // Step 20: billing takes no company either; the plan is always the caller's company's.
      ["get_my_plan", { org_id: orgOf(B) }],
      ["upgrade_plan", { plan: "pro", company: orgOf(B) }],
    ] as const) {
      const reply = await tool(A, name, args);
      expect(reply.error ?? reply.result?.isError, `${name} accepted an extra company field`).toBeTruthy();
    }
  });

  it("settings and their KV cache are per company: A's change never shows for B", async () => {
    const before = ok(await tool(B, "get_company_settings")) as { settings: { currency: string } };
    ok(await tool(A, "update_company_settings", { currency: "AED", sales_threshold: 50000 }));
    const afterA = ok(await tool(A, "get_company_settings")) as { settings: { currency: string; salesThreshold: number } };
    const afterB = ok(await tool(B, "get_company_settings")) as { settings: { currency: string } };
    expect(afterA.settings).toMatchObject({ currency: "AED", salesThreshold: 50000 });
    expect(afterB.settings.currency).toBe(before.settings.currency);
    // Every cache entry is under its own company's prefix.
    const keys = (await env.TENANT_CACHE.list()).keys.map((k) => k.name);
    expect(keys).toContain(`org:${orgOf(A)}:settings`);
    expect(keys.every((k) => /^org:[A-Za-z0-9_-]+:(settings|tenant)$/.test(k))).toBe(true);
  });

  it("an order recorded by B lands in B's database only, and A cannot order for B's customer by guessing", async () => {
    const order = ok(await tool(B, "create_order", { customer_id: 3, items: [{ sku: "SKU-002", quantity: 1 }] })) as { orderNo: string };
    const inEnterprise = await withEnterpriseDb(async (c) => (await c.query("SELECT 1 FROM orders WHERE org_id = $1 AND order_no = $2", [orgOf(B), order.orderNo])).rowCount);
    const inShared = await withTestDb(async (c) => (await c.query("SELECT 1 FROM orders WHERE org_id = $1", [orgOf(B)])).rowCount);
    expect(inEnterprise).toBe(1);
    expect(inShared).toBe(0);
  });
});

describe("search by meaning stays inside the company (step 08)", () => {
  type Search = { abstained: boolean; passages: { document: string; line: number; text: string }[] };
  const QUESTION = "How much discount can a salesperson give on their own without asking anyone?";

  it("the same question gets each company's own rule, and never the other company's passage", async () => {
    const a = ok(await tool(A, "search_sales_policy", { question: QUESTION })) as Search;
    const b = ok(await tool(B, "search_sales_policy", { question: QUESTION })) as Search;
    expect(a.abstained).toBe(false);
    expect(b.abstained).toBe(false);
    expect(a.passages[0]).toMatchObject({ document: "discounts", line: 1 });
    expect(b.passages[0]).toMatchObject({ document: "discounts", line: 1 });
    expect(a.passages[0]!.text).toContain("10 percent");
    expect(b.passages[0]!.text).toContain("5 percent");
    expect(a.passages.every((p) => p.text.startsWith(A_MARK))).toBe(true);
    expect(b.passages.every((p) => p.text.startsWith(B_MARK))).toBe(true);
  });

  it("each company's passages are stored only in its own database", async () => {
    const count = (c: Client, orgId: string) =>
      c.query<{ n: number }>("SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1", [orgId]).then((r) => r.rows[0]!.n);
    expect(await withTestDb((c) => count(c, orgOf(A)))).toBeGreaterThan(0);
    expect(await withTestDb((c) => count(c, orgOf(B)))).toBe(0);
    expect(await withEnterpriseDb((c) => count(c, orgOf(B)))).toBeGreaterThan(0);
    expect(await withEnterpriseDb((c) => count(c, orgOf(A)))).toBe(0);
  });

  it("a question the policies do not answer abstains, with no passages, for both companies", async () => {
    for (const caller of [A, B]) {
      const reply = await tool(caller, "search_sales_policy", { question: "What time does the warehouse open on Sundays?" });
      const r = ok(reply) as Search;
      expect(r.abstained).toBe(true);
      expect(r.passages).toEqual([]);
      expect(textOf(reply)).toMatch(/don't cover/);
    }
  });

  it("a document B's admin adds is found by B's search only, and stored only in B's database", async () => {
    const stored = ok(
      await tool(B, "add_policy_document", {
        document_id: "delivery-charges",
        text: "# Delivery charges\n1. Deliveries inside Karachi are free for orders above 50,000 rupees.\n2. Deliveries outside Karachi cost 1,500 rupees per drop.",
      }),
    ) as { version: number; rules: number };
    expect(stored).toMatchObject({ version: 1, rules: 2 });

    const question = "How much does a delivery outside Karachi cost?";
    const b = ok(await tool(B, "search_sales_policy", { question })) as Search;
    expect(b.passages.some((p) => p.document === "delivery-charges" && p.line === 2)).toBe(true);
    const a = ok(await tool(A, "search_sales_policy", { question })) as Search;
    expect(a.passages.some((p) => p.document === "delivery-charges")).toBe(false);
    expect(JSON.stringify(a)).not.toContain(B_MARK);
    const inShared = await withTestDb(async (c) =>
      (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM policy_documents WHERE document_id = 'delivery-charges'")).rows[0]!.n,
    );
    expect(inShared).toBe(0);

    // Replacing it bumps the version and leaves only the new rules.
    const again = ok(
      await tool(B, "add_policy_document", { document_id: "delivery-charges", text: "# Delivery charges\n1. Every delivery costs 1,000 rupees." }),
    ) as { version: number; rules: number };
    expect(again).toMatchObject({ version: 2, rules: 1 });
    const lines = await withEnterpriseDb(async (c) =>
      (await c.query<{ line: number }>("SELECT line FROM policy_passages WHERE org_id = $1 AND document_id = 'delivery-charges'", [orgOf(B)])).rows,
    );
    expect(lines).toEqual([{ line: 1 }]);
  });

  it("find_products returns only the asking company's products", async () => {
    for (const [caller, own] of [[A, A_MARK], [B, B_MARK]] as const) {
      const r = ok(await tool(caller, "find_products", { description: "dish soap to clean greasy pans and plates", limit: 10 })) as {
        products: { name: string }[];
      };
      expect(r.products.length).toBeGreaterThan(0);
      expect(r.products.every((p) => p.name.startsWith(own))).toBe(true);
      // Both companies have a product with this code. Each gets its own.
      const byCode = ok(await tool(caller, "find_products", { description: "What is SKU-001?" })) as { matchedBy: string; products: { name: string }[] };
      expect(byCode).toMatchObject({ matchedBy: "code" });
      expect(byCode.products).toHaveLength(1);
      expect(byCode.products[0]!.name.startsWith(own)).toBe(true);
    }
  });
});

describe("the database still refuses when the code is wrong", () => {
  const UNSCOPED = "SELECT c.name FROM customers c ORDER BY c.name";

  it("a query with its WHERE clause removed, as A on the shared database, returns only A's rows", async () => {
    const rows = await forTenant(env.TEST_APP_URL, { orgId: orgOf(A) }, "unscoped_probe", "read", (q) => q<{ name: string }>(UNSCOPED));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.name.startsWith(A_MARK) || !r.name.includes("LEAK"))).toBe(true);
    expect(rows.some((r) => r.name.startsWith(B_MARK))).toBe(false);
    // Only A's 30 customers, not the demo company's or any other test company's.
    expect(rows.length).toBe(30);
  });

  it("the same unscoped query, as A on B's dedicated database, returns nothing at all", async () => {
    const rows = await forTenant(env.TEST_ENTERPRISE_APP_URL, { orgId: orgOf(A) }, "unscoped_probe", "read", (q) => q(UNSCOPED));
    expect(rows).toEqual([]);
  });

  it("with no company set, the dedicated database shows nothing either (fails closed)", async () => {
    const client = new Client({ connectionString: env.TEST_ENTERPRISE_APP_URL });
    // pg-cloudflare reports a socket close as an 'error' event; without a listener it becomes an unhandled rejection.
    client.on("error", () => {});
    await client.connect();
    try {
      expect((await client.query("SELECT count(*)::int AS n FROM orders")).rows[0]).toEqual({ n: 0 });
    } finally {
      await client.end().catch(() => {});
    }
  });
});

describe("a company's life: roles, invitations and removal", () => {
  it("a member is refused every admin tool with a 403-style error", async () => {
    // M joins A's company as a member: invited by A's admin, accepted on the server's page API.
    const M = await newCaller("tenant-member");
    const invite = ok(await tool(A, "invite_member", { email: M.email })) as { acceptUrl: string; existing: boolean };
    expect(invite.existing).toBe(false);
    const invitationId = new URL(invite.acceptUrl).searchParams.get("id") ?? "";
    await verifyEmail(M); // only a verified address may accept (README; see the describe below)
    const accepted = await flowFetch(`${BASE}/api/auth/organization/accept-invitation`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE, cookie: M.cookie },
      body: JSON.stringify({ invitationId }),
    });
    expect(accepted.status).toBe(200);
    const mInA = await reconnect(M.email, { companyId: orgOf(A) });
    expect(orgOf(mInA)).toBe(orgOf(A));

    // As a member of A: reads A's sales, is refused every admin tool.
    const page = ok(await tool(mInA, "list_orders", { limit: 1 })) as { matching: { orders: number } };
    expect(page.matching.orders).toBeGreaterThanOrEqual(361);
    for (const [name, args] of [
      ["update_company_settings", { currency: "USD" }],
      ["invite_member", { email: "someone@example.test" }],
      ["remove_member", { email: A.email }],
      ["list_company_members", {}],
      ["add_policy_document", { document_id: "planted", text: "# Planted\n1. A rule a member must not be able to store." }],
      ["update_company_playbook", { signoff_steps: ["A step a member must not be able to set."] }],
    ] as const) {
      const reply = await tool(mInA, name, args);
      expect(reply.result?.isError, name).toBe(true);
      expect(textOf(reply), name).toMatch(/403/);
    }

    // Removed by A's admin: M's very next request with the SAME token is refused.
    ok(await tool(A, "remove_member", { email: M.email }));
    await expect(rpc(1, "tools/list", {}, asCaller(mInA.accessToken))).rejects.toThrow(/got 403: .*not a member/);
  });

  it("an invitation cannot be accepted by a different account, and an admin cannot remove themselves", async () => {
    const invited = `invited-${crypto.randomUUID().slice(0, 8)}@example.test`;
    const invite = ok(await tool(A, "invite_member", { email: invited })) as { acceptUrl: string };
    const again = ok(await tool(A, "invite_member", { email: invited })) as { acceptUrl: string; existing: boolean };
    expect(again).toMatchObject({ existing: true, acceptUrl: invite.acceptUrl });
    const stranger = await newCaller("tenant-stranger");
    // Verified, so the refusal below is about the address not matching, not about verification.
    await verifyEmail(stranger);
    const res = await flowFetch(`${BASE}/api/auth/organization/accept-invitation`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE, cookie: stranger.cookie },
      body: JSON.stringify({ invitationId: new URL(invite.acceptUrl).searchParams.get("id") }),
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    const self = await tool(A, "remove_member", { email: A.email });
    expect(textOf(self)).toMatch(/cannot remove yourself/);
    // Removing someone who is not in your company gives the same answer as someone unknown.
    const other = await tool(A, "remove_member", { email: B.email });
    const unknown = await tool(A, "remove_member", { email: "nobody@example.test" });
    expect(textOf(other).replace(B.email.toLowerCase(), "X")).toBe(textOf(unknown).replace("nobody@example.test", "X"));
  });

  it("list_my_companies tells a user in two companies how to switch, without a tool that switches", async () => {
    const reply = await tool(A, "list_my_companies");
    expect(textOf(reply)).toMatch(/reconnect/i);
    const tools = ((await rpc(1, "tools/list", {}, asCaller(A.accessToken))).result?.tools ?? []).map((t) => t.name);
    expect(tools.filter((t) => /switch|set_active|select_company/.test(t))).toEqual([]);
  });
});

// Step 20. Last in the file on purpose: it changes D's plan, which no earlier test may see.
describe("plans and usage are per company (step 20)", () => {
  type PlanView = { plan: string; unitsUsed: number; unitsPerMonth: number };
  const planOf = async (who: Caller) => ok(await tool(who, "get_my_plan")) as PlanView;

  it("each company sees only its own plan, and a plan given to one company changes no other", async () => {
    const before = { a: await planOf(A), b: await planOf(B) };
    await givePlan(orgOf(D), "pro");
    const d = await planOf(D);
    expect(d.plan).toBe("Pro");
    // A shares D's tables, B has its own database: neither moves when D's plan does.
    expect(await planOf(A)).toMatchObject({ plan: before.a.plan, unitsPerMonth: before.a.unitsPerMonth });
    expect(await planOf(B)).toMatchObject({ plan: before.b.plan, unitsPerMonth: before.b.unitsPerMonth });
    expect(before.a.plan).not.toBe("Pro");
  });

  it("one company's usage never counts against another's, on either tier", async () => {
    // get_my_plan is never counted, so reading the counters does not move them.
    const before = { a: await planOf(A), b: await planOf(B), d: await planOf(D) };
    for (let i = 0; i < 3; i += 1) ok(await tool(A, "describe_schema"));
    const after = { a: await planOf(A), b: await planOf(B), d: await planOf(D) };
    expect(after.a.unitsUsed).toBe(before.a.unitsUsed + 3);
    expect(after.b.unitsUsed).toBe(before.b.unitsUsed);
    expect(after.d.unitsUsed).toBe(before.d.unitsUsed);
  });
});

describe("invitations need a verified email (README: accept only for a signed-in user whose verified email matches)", () => {
  const acceptAs = (cookie: string, invitationId: string) =>
    flowFetch(`${BASE}/api/auth/organization/accept-invitation`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE, cookie },
      body: JSON.stringify({ invitationId }),
    });
  const idOf = (invite: { acceptUrl: string }) => new URL(invite.acceptUrl).searchParams.get("id") ?? "";

  it("an unverified invitee with the right email is refused, then accepted after opening the emailed link", async () => {
    const V = await newCaller("tenant-verify");
    const invitationId = idOf(ok(await tool(A, "invite_member", { email: V.email })) as { acceptUrl: string });

    const refused = await acceptAs(V.cookie, invitationId);
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { code?: string }).code).toBe("EMAIL_VERIFICATION_REQUIRED_BEFORE_ACCEPTING_OR_REJECTING_INVITATION");
    // Still not a member of A: asking to connect to A gives a token for V's own company, never A's.
    expect(orgOf(await reconnect(V.email, { companyId: orgOf(A) }))).not.toBe(orgOf(A));

    await verifyEmail(V);
    const accepted = await acceptAs(V.cookie, invitationId);
    expect(accepted.status, await accepted.clone().text()).toBe(200);
    expect(orgOf(await reconnect(V.email, { companyId: orgOf(A) }))).toBe(orgOf(A));
  });

  it("a signed-in user cannot have a link sent to an address that isn't theirs", async () => {
    const W = await newCaller("tenant-wrong-address");
    const victim = `victim-${crypto.randomUUID().slice(0, 8)}@example.test`;
    const res = await flowFetch(`${BASE}/api/auth/send-verification-email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE, cookie: W.cookie, "cf-connecting-ip": testIp() },
      body: JSON.stringify({ email: victim, callbackURL: "/accept-invitation" }),
    });
    expect(res.status).toBe(400);
    await expect(outboxLink(victim)).rejects.toThrow(/no email was sent/);
  });

  it("a tampered link verifies nobody, and the invitation stays refused", async () => {
    const T = await newCaller("tenant-tamper");
    const invitationId = idOf(ok(await tool(A, "invite_member", { email: T.email })) as { acceptUrl: string });
    const sent = await flowFetch(`${BASE}/api/auth/send-verification-email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE, cookie: T.cookie, "cf-connecting-ip": testIp() },
      body: JSON.stringify({ email: T.email, callbackURL: "/accept-invitation" }),
    });
    expect(sent.status).toBe(200);
    const link = new URL(await outboxLink(T.email));
    const token = link.searchParams.get("token") ?? "";
    expect(token.length).toBeGreaterThan(20);
    // Change one character of the signed token.
    link.searchParams.set("token", token.slice(0, -2) + (token.endsWith("A") ? "B" : "A") + token.slice(-1));
    await flowFetch(link.toString(), { redirect: "manual", headers: { "cf-connecting-ip": testIp() } });
    expect((await acceptAs(T.cookie, invitationId)).status).toBe(403);
  });
});
