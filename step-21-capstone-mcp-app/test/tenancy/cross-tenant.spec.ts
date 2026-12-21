import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { SAMPLES } from "../../scripts/lib/seed";
import { POLICY } from "../../src/guard";
import { tenantObjectName } from "../../src/tenant";
import { flowFetch, newCaller, outboxLink, reconnect, testIp, verifyEmail, type Caller } from "../callers";
import { asCaller, BASE, callTool, rpc, rpcAs, textOf } from "../mcp";
import { asConnector, orgOf, seed, sqlState, withTestDb } from "../pg";

/**
 * One company can never see or change another's data. Two companies live in the same tables: A is a
 * grocer and B a pharmacy, with no name in common, so any word of B in an answer to A is a leak.
 */

const TABLES = ["suppliers", "products", "purchase_orders", "purchase_order_lines", "stock_movements", "company_settings", "company_playbooks", "audit_log"];

/** Words that only B's data has. */
const MARKS = [...SAMPLES.pharmacy.suppliers.map((s) => s[1]), ...SAMPLES.pharmacy.products.flatMap((p) => [p[1], p[2]]), "clinic contract", "B-SECRET-RULE"];
const leaks = (text: string) => MARKS.filter((m) => text.includes(m));

let a: Caller;
let b: Caller;
const call = (who: Caller, name: string, args: Record<string, unknown> = {}) => callTool(1, name, args, asCaller(who.accessToken));

beforeAll(async () => {
  a = await newCaller("tenant-a");
  b = await newCaller("tenant-b");
  await seed(a, "grocer");
  await seed(b, "pharmacy");
  await call(b, "update_company_playbook", { reorder_rules: ["B-SECRET-RULE: gloves on Monday"] });
  await call(b, "update_company_settings", { currency: "AED", order_limit: 777 });
  await call(b, "add_to_order_draft", { items: [{ sku: "MASK-050", quantity: 3 }] });
});

/** Every row of B, as one value: whatever A does, it must stay the same. */
const everythingOfB = () =>
  withTestDb(async (c) => {
    const all: Record<string, unknown> = {};
    for (const t of TABLES.filter((t) => t !== "audit_log")) all[t] = (await c.query(`SELECT * FROM ${t} WHERE org_id = $1 ORDER BY 1, 2`, [orgOf(b)])).rows;
    return all;
  });

describe("through the tools", () => {
  const READS: [string, Record<string, unknown>][] = [
    ["show_stock", {}],
    ["show_stock", { search: "a" }],
    ["list_suppliers", {}],
    ["list_purchase_orders", {}],
    ["show_purchase_order", { order_no: "PO-0001" }],
    ["open_reorder_form", {}],
    ["show_inventory_dashboard", { sections: ["key_figures", "low_stock", "value_by_supplier", "open_orders"] }],
    ["show_inventory_dashboard", { sections: ["recent_movements"] }],
    ["get_product", { sku: "RICE-005" }],
    ["view_order_draft", {}],
    ["get_company_settings", {}],
    ["list_my_companies", {}],
    ["list_company_members", {}],
    ["list_audit_log", {}],
  ];

  it("every reading tool is in this list", () => {
    const reading = ["show_stock", "get_product", "list_suppliers", "list_purchase_orders", "show_purchase_order", "open_reorder_form", "show_inventory_dashboard", "view_order_draft", "get_company_settings", "list_my_companies", "list_company_members", "list_audit_log"];
    expect([...new Set(READS.map(([name]) => name))].sort()).toEqual(reading.sort());
    expect(Object.entries(POLICY).filter(([, p]) => p.access === "read").every(([name]) => reading.includes(name))).toBe(true);
  });

  it.each(READS)("%s %j shows A nothing of B, and B sees its own", async (name, args) => {
    const forA = await call(a, name, args);
    expect(forA.result?.isError, textOf(forA)).toBeFalsy();
    expect(leaks(JSON.stringify(forA))).toEqual([]);
  });

  it("the check works: B's own answers do carry the marks", async () => {
    expect(leaks(JSON.stringify(await call(b, "show_stock"))).length).toBeGreaterThan(4);
    expect(textOf(await call(b, "view_order_draft"))).toContain("MASK-050");
    expect((await call(b, "get_company_settings")).result?.structuredContent).toMatchObject({ currency: "AED", orderLimit: 777 });
    expect((await call(a, "get_company_settings")).result?.structuredContent).toMatchObject({ currency: "PKR", orderLimit: 0 });
  });

  it("A cannot reach B's products, or change anything of B with a number that both have", async () => {
    const before = await everythingOfB();
    for (const [name, args] of [
      ["get_product", { sku: "MASK-050" }],
      ["record_stock_movement", { sku: "MASK-050", kind: "sale", quantity: 1 }],
      ["create_purchase_order", { items: [{ sku: "MASK-050", quantity: 1 }] }],
      ["add_to_order_draft", { items: [{ sku: "MASK-050", quantity: 1 }] }],
    ] as const) {
      const reply = await call(a, name, args);
      expect(reply.result?.isError, name).toBe(true);
      // The same words as for a product that nobody has: A does not even learn that it exists.
      expect(textOf(reply)).toContain("There is no product MASK-050 in your company");
    }
    // Both companies have a PO-0001. A works on its own.
    expect((await call(a, "receive_delivery", { order_no: "PO-0001" })).result?.structuredContent).toMatchObject({ supplier: "Margalla Dairy", status: "received" });
    // Each of A's own writes must really succeed, or "B unchanged" below would pass even if they all broke.
    const cancelled = await call(a, "cancel_purchase_order", { order_no: "PO-0002" });
    expect(cancelled.result?.isError, textOf(cancelled)).toBeFalsy();
    expect(cancelled.result?.structuredContent).toMatchObject({ status: "cancelled" });
    const cleared = await call(a, "clear_order_draft");
    expect(cleared.result?.isError, textOf(cleared)).toBeFalsy();
    const settings = await call(a, "update_company_settings", { currency: "EUR" });
    expect(settings.result?.isError, textOf(settings)).toBeFalsy();
    expect(textOf(await call(a, "get_company_settings"))).toContain("EUR");
    expect(await everythingOfB()).toEqual(before);
    expect(textOf(await call(b, "view_order_draft"))).toContain("MASK-050");
  });

  it("no tool takes a company or a user as input", async () => {
    for (const t of (await rpc(1, "tools/list", {}, asCaller(a.accessToken))).result!.tools!) {
      expect(Object.keys(t.inputSchema.properties ?? {}).filter((k) => /org|company|tenant|user|member/i.test(k)), t.name).toEqual([]);
    }
    for (const extra of [{ org_id: orgOf(b) }, { orgId: orgOf(b) }, { company: orgOf(b) }]) {
      const reply = await rpcAs({}, "tools/call", { name: "show_stock", arguments: extra }, asCaller(a.accessToken));
      expect(leaks(JSON.stringify(reply))).toEqual([]);
      expect(reply.error !== undefined || (reply.result as { isError?: boolean }).isError).toBe(true);
    }
  });

  it("each company's people get their own playbook, as a private skill", async () => {
    const skills = async (who: Caller) => {
      const listed = await rpc(1, "skills/list", {}, asCaller(who.accessToken));
      const read = await rpc(2, "resources/read", { uri: "skill://stockroom/company-playbook/SKILL.md" }, asCaller(who.accessToken));
      expect(read.result?.cacheScope).toBe("private");
      return JSON.stringify([listed, read]);
    };
    expect(await skills(b)).toContain("B-SECRET-RULE");
    expect(leaks(await skills(a))).toEqual([]);
  });
});

describe("a person in two companies, removed or demoted", () => {
  it("sees the company they chose, and loses it with the next call", async () => {
    const owner = await newCaller("owner");
    await seed(owner, "pharmacy");
    const person = await newCaller("person");
    const invited = await call(owner, "invite_member", { email: person.email, role: "manager" });
    await verifyEmail(person); // only a verified address may accept (see the describe below)
    const accepted = await flowFetch(`${BASE}/api/auth/organization/accept-invitation`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE, cookie: person.cookie },
      body: JSON.stringify({ invitationId: new URL(String(invited.result?.structuredContent?.acceptUrl)).searchParams.get("id") }),
    });
    expect(accepted.status).toBe(200);
    const there: Caller = { ...person, ...(await reconnect(person.email, { companyId: orgOf(owner) })) };

    expect(leaks(JSON.stringify(await call(there, "show_stock"))).length).toBeGreaterThan(0);
    expect(leaks(JSON.stringify(await call(person, "show_stock")))).toEqual([]);

    await env.AUTH_DB.prepare('UPDATE "member" SET "role" = \'member\' WHERE "organizationId" = ?1 AND "userId" = (SELECT "id" FROM "user" WHERE "email" = ?2)').bind(orgOf(owner), person.email).run();
    expect(textOf(await call(there, "approve_purchase_order", { order_no: "PO-0001" }))).toContain("only a manager");

    expect((await call(owner, "remove_member", { email: person.email })).result?.structuredContent).toEqual({ email: person.email, removed: true });
    await expect(call(there, "show_stock")).rejects.toThrow(/Expected HTTP 200/);
  });
});

describe("in Postgres, without the server's help", () => {
  it("row-level security is forced on every table, and the Worker's role cannot skip it", async () => {
    const { tables, role } = await withTestDb(async (c) => ({
      tables: (await c.query<{ relname: string; ok: boolean }>("SELECT relname, relrowsecurity AND relforcerowsecurity AS ok FROM pg_class WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace AND relname <> 'schema_migrations'")).rows,
      role: (await c.query("SELECT rolbypassrls, rolsuper, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname = 'stockroom_app'")).rows[0],
    }));
    expect(tables.map((t) => t.relname).sort()).toEqual([...TABLES].sort());
    expect(tables.every((t) => t.ok)).toBe(true);
    expect(role).toEqual({ rolbypassrls: false, rolsuper: false, rolcreatedb: false, rolcreaterole: false });
  });

  it("a query that forgets the company sees only the company of the transaction, and nothing without one", async () => {
    for (const t of TABLES) {
      const orgs = await asConnector(orgOf(a), async (c) => (await c.query<{ org_id: string }>(`SELECT DISTINCT org_id FROM ${t}`)).rows.map((r) => r.org_id));
      expect(orgs.filter((o) => o !== orgOf(a)), t).toEqual([]);
      expect(await asConnector(null, async (c) => (await c.query(`SELECT 1 FROM ${t}`)).rowCount), t).toBe(0);
    }
  });

  it("A's transaction cannot write a row for B, change one, or point at one", async () => {
    const [A, B] = [orgOf(a), orgOf(b)];
    const as = (sql: string, params: unknown[] = []) => asConnector(A, (c) => c.query(sql, params));
    for (const sql of [
      `INSERT INTO suppliers (org_id, supplier_id, name) VALUES ('${B}', 99, 'planted')`,
      `INSERT INTO products (org_id, product_id, sku, name, supplier_id, unit_cost, reorder_point, reorder_quantity) VALUES ('${B}', 99, 'PLANT-1', 'planted', 1, 1, 1, 1)`,
      `INSERT INTO purchase_orders (org_id, po_id, supplier_id, created_by) VALUES ('${B}', 99, 1, 'x')`,
      `INSERT INTO purchase_order_lines (org_id, po_id, product_id, quantity, unit_cost) VALUES ('${B}', 1, 1, 1, 1)`,
      `INSERT INTO stock_movements (org_id, product_id, quantity, kind, created_by) VALUES ('${B}', 1, 5, 'return', 'x')`,
      `INSERT INTO company_playbooks (org_id) VALUES ('${B}x')`,
      `INSERT INTO audit_log (org_id, user_id, tool, outcome, duration_ms, request_id) VALUES ('${B}', 'x', 'x', 'ok', 1, 'x')`,
    ]) {
      expect(await sqlState(as(sql)), sql).toBe("42501");
    }
    expect((await as("UPDATE purchase_orders SET status = 'cancelled', decided_by = 'x', decided_at = now() WHERE org_id = $1", [B])).rowCount).toBe(0);
    expect((await as("UPDATE company_settings SET order_limit = 1 WHERE org_id = $1", [B])).rowCount).toBe(0);
    // A row of A that names a product only B has (8 exists in A, 99 in neither, and B's are not looked at).
    expect(await sqlState(as("INSERT INTO stock_movements (org_id, product_id, quantity, kind, created_by) VALUES ($1, 99, 5, 'return', 'x')", [A]))).toBe("23503");
  });

  it("the Worker's role cannot delete, rewrite history, or empty a table", async () => {
    for (const sql of ["DELETE FROM purchase_orders", "DELETE FROM audit_log", "UPDATE audit_log SET outcome = 'ok'", "UPDATE stock_movements SET quantity = 1", "UPDATE purchase_orders SET note = 'x'", "TRUNCATE stock_movements", "ALTER TABLE products DISABLE ROW LEVEL SECURITY", "SELECT * FROM schema_migrations"]) {
      expect(await sqlState(asConnector(orgOf(a), (c) => c.query(sql))), sql).toBe("42501");
    }
  });

  it("the test can fail: with a policy that lets everything through, the forgetful query leaks", async () => {
    const orgsSeen = () => asConnector(orgOf(a), async (c) => (await c.query<{ org_id: string }>("SELECT DISTINCT org_id FROM products")).rows.map((r) => r.org_id));
    // Policies are joined with OR, so one careless extra policy is enough. This run owns the database.
    await withTestDb((c) => c.query("CREATE POLICY planted ON products USING (true)"));
    try {
      expect(await orgsSeen()).toContain(orgOf(b));
    } finally {
      await withTestDb((c) => c.query("DROP POLICY planted ON products"));
    }
    expect(await orgsSeen()).toEqual([orgOf(a)]);
  });
});

describe("names", () => {
  it("a Durable Object name starts with the company, and a forged ID is refused", () => {
    expect(tenantObjectName({ orgId: "org1", userId: "u1" })).toBe("org:org1:user:u1");
    expect(() => tenantObjectName({ orgId: "org1:user:u2", userId: "u1" })).toThrow();
    expect(() => tenantObjectName({ orgId: "org1", userId: "" })).toThrow();
  });
});

describe("invitations need a verified email (a signed-in user whose verified email matches)", () => {
  const acceptAs = (cookie: string, invitationId: string) =>
    flowFetch(`${BASE}/api/auth/organization/accept-invitation`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE, cookie },
      body: JSON.stringify({ invitationId }),
    });

  it("an unverified invitee is refused, a verified stranger too, and the invitee is accepted after opening the emailed link", async () => {
    const owner = await newCaller("invite-owner");
    const person = await newCaller("invite-person");
    const invited = await call(owner, "invite_member", { email: person.email, role: "manager" });
    const invitationId = new URL(String(invited.result?.structuredContent?.acceptUrl)).searchParams.get("id") ?? "";
    expect(invitationId.length).toBeGreaterThan(0);

    const early = await acceptAs(person.cookie, invitationId);
    expect(early.status).toBe(403);
    expect(((await early.json()) as { code?: string }).code).toBe("EMAIL_VERIFICATION_REQUIRED_BEFORE_ACCEPTING_OR_REJECTING_INVITATION");
    expect(orgOf(await reconnect(person.email, { companyId: orgOf(owner) }))).not.toBe(orgOf(owner));

    // A verified account with another address is still refused: verification is not a pass for anyone.
    const stranger = await newCaller("invite-stranger");
    await verifyEmail(stranger);
    expect((await acceptAs(stranger.cookie, invitationId)).status).toBeGreaterThanOrEqual(400);

    await verifyEmail(person);
    const accepted = await acceptAs(person.cookie, invitationId);
    expect(accepted.status, await accepted.clone().text()).toBe(200);
    expect(orgOf(await reconnect(person.email, { companyId: orgOf(owner) }))).toBe(orgOf(owner));
  });

  it("a signed-in user cannot have a link sent to an address that isn't theirs", async () => {
    const someone = await newCaller("invite-wrong-address");
    const victim = `victim-${crypto.randomUUID().slice(0, 8)}@example.test`;
    const res = await flowFetch(`${BASE}/api/auth/send-verification-email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE, cookie: someone.cookie, "cf-connecting-ip": testIp() },
      body: JSON.stringify({ email: victim, callbackURL: "/accept-invitation" }),
    });
    expect(res.status).toBe(400);
    await expect(outboxLink(victim)).rejects.toThrow(/no email was sent/);
  });
});
