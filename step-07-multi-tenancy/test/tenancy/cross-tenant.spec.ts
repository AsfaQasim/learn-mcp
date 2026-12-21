import { env } from "cloudflare:workers";
import { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { copyDemoData } from "../../scripts/lib/seed";
import { forTenant } from "../../src/db";
import { flowFetch, newCaller, outboxLink, reconnect, testIp, verifyEmail, type Caller } from "../callers";
import { asCaller, BASE, callTool, rpc, textOf, type RpcReply } from "../mcp";
import { orgOf, seedCompany, withTestDb } from "../pg";

/**
 * The cross-tenant suite (step 07). Three companies:
 *   A  on the SHARED tier: its rows in the shared database, kept apart by row-level security
 *   B  on the DEDICATED tier: its rows in its own database (the enterprise stand-in), with
 *      the same migrations and the same row-level security
 *   S  on the SHARED tier beside A: proves row-level security across tools in one database
 * Every test acts as one company and tries to reach the other's data, through every tool,
 * and through the database directly. Every attempt must fail.
 */

const B_MARK = "LEAK-B";
const A_MARK = "LEAK-A";
const S_MARK = "LEAK-S";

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
let S: Caller;

beforeAll(async () => {
  A = await newCaller("tenant-a");
  B = await newCaller("tenant-b");
  S = await newCaller("tenant-shared-peer");
  // A: shared tier, data in the shared database.
  await seedCompany(orgOf(A));
  await withTestDb((c) => mark(c, orgOf(A), A_MARK));
  // S: a second shared-tier company, with its rows in the same physical database as A.
  await seedCompany(orgOf(S));
  await withTestDb((c) => mark(c, orgOf(S), S_MARK));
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

  it("A and S share one physical database while remaining separate companies", async () => {
    const a = ok(await tool(A, "get_company_settings")) as { tier: string; database: string };
    const s = ok(await tool(S, "get_company_settings")) as { tier: string; database: string };
    expect(a.tier).toBe("shared");
    expect(s.tier).toBe("shared");
    expect(a.database).toBe(s.database);
    expect(orgOf(A)).not.toBe(orgOf(S));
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
  ];

  it.each(READ_CALLS)("%s returns no other company's marked names, including across shared tables", async (name, args) => {
      const replyA = await tool(A, name, args);
      const replyB = await tool(B, name, args);
      const replyS = await tool(S, name, args);
      // An error names nobody either, so a broken tool must not count as "no leak".
      ok(replyA);
      ok(replyB);
      ok(replyS);
      const a = JSON.stringify(replyA);
      const b = JSON.stringify(replyB);
      const s = JSON.stringify(replyS);
      expect(a, `A ${name}`).not.toContain(B_MARK);
      expect(a, `A ${name}`).not.toContain(S_MARK);
      expect(b, `B ${name}`).not.toContain(A_MARK);
      expect(b, `B ${name}`).not.toContain(S_MARK);
      expect(s, `S ${name}`).not.toContain(A_MARK);
      expect(s, `S ${name}`).not.toContain(B_MARK);
  });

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

    // A customer number that exists only in B's database: A's attempt must fail and record nothing.
    const foreignId = 9001;
    await withEnterpriseDb(async (c) => {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [orgOf(B)]);
      await c.query("INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, $2, 'Only at B', 'only-at-b@example.com', 'Lahore')", [orgOf(B), foreignId]);
      await c.query("COMMIT");
    });
    const countA = () => withTestDb(async (c) => {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [orgOf(A)]);
      const { rowCount } = await c.query("SELECT 1 FROM orders WHERE org_id = $1", [orgOf(A)]);
      await c.query("COMMIT");
      return rowCount;
    });
    const before = await countA();
    const guess = await tool(A, "create_order", { customer_id: foreignId, items: [{ sku: "SKU-002", quantity: 1 }] });
    expect(guess.result?.isError ?? Boolean(guess.error), textOf(guess)).toBe(true);
    expect(await countA()).toBe(before);
  });

  it("A cannot order for S's customer even though both companies share the database", async () => {
    const foreignId = 9002;
    await withTestDb(async (c) => {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [orgOf(S)]);
      await c.query("INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, $2, 'Only at S', 'only-at-s@example.com', 'Lahore')", [orgOf(S), foreignId]);
      await c.query("COMMIT");
    });
    const before = await withTestDb(async (c) => {
      const { rows } = await c.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgOf(A)]);
      return rows[0]!.n;
    });
    const guess = await tool(A, "create_order", { customer_id: foreignId, items: [{ sku: "SKU-002", quantity: 1 }] });
    expect(guess.result?.isError ?? Boolean(guess.error), textOf(guess)).toBe(true);
    const after = await withTestDb(async (c) => {
      const { rows } = await c.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgOf(A)]);
      return rows[0]!.n;
    });
    expect(after).toBe(before);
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
    // pg-cloudflare reports its socket closing as an 'error' event; without a listener that
    // event becomes an unhandled rejection after the test, as forTenant in src/db.ts knows.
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
    for (const caller of [A, B, S]) {
      const list = ok(await tool(caller, "list_my_companies")) as {
        companies: { name: string; role: string; current: boolean }[];
      };
      // Each fresh caller belongs to exactly one company. The D1 query has no RLS
      // fallback, so an omitted user filter would expose the other companies here.
      expect(list.companies).toHaveLength(1);
      expect(list.companies[0]).toMatchObject({ role: "admin", current: true });
    }
    const invite = ok(await tool(S, "invite_member", { email: A.email })) as { acceptUrl: string };
    const invitationId = new URL(invite.acceptUrl).searchParams.get("id") ?? "";
    await verifyEmail(A);
    const accepted = await flowFetch(`${BASE}/api/auth/organization/accept-invitation`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE, cookie: A.cookie },
      body: JSON.stringify({ invitationId }),
    });
    expect(accepted.status).toBe(200);
    const inA = ok(await tool(A, "list_my_companies")) as {
      companies: { role: string; current: boolean }[];
    };
    expect(inA.companies).toHaveLength(2);
    expect(inA.companies.filter((company) => company.current)).toEqual([
      expect.objectContaining({ role: "admin", current: true }),
    ]);
    const aInS = await reconnect(A.email, { companyId: orgOf(S) });
    expect(orgOf(aInS)).toBe(orgOf(S));
    const inS = ok(await tool(aInS, "list_my_companies")) as {
      companies: { role: string; current: boolean }[];
    };
    expect(inS.companies).toHaveLength(2);
    expect(inS.companies.filter((company) => company.current)).toEqual([
      expect.objectContaining({ role: "member", current: true }),
    ]);
    const tools = ((await rpc(1, "tools/list", {}, asCaller(A.accessToken))).result?.tools ?? []).map((t) => t.name);
    expect(tools.filter((t) => /switch|set_active|select_company/.test(t))).toEqual([]);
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
