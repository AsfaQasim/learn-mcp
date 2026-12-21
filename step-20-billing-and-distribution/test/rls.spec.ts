import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { copyDemoData, DEMO_ORG } from "../scripts/lib/seed";
import { forTenant, type Query } from "../src/db";
import { CATALOG, MATRIX_DRAFT, MATRIX_USER, TOOLS_WITHOUT_NEON, WRITE_ONLY_TOOLS, type CatalogEntry } from "./catalog";
import { rpc } from "./mcp";
import { asConnector, loadTinyCompany, sqlState, withAppClient, withTestDb } from "./pg";
import { loadPolicies } from "./policy-fixture";

/**
 * Row-level security and the gaps around it (book lessons 19.8 to 19.12), against the run's
 * real Postgres database, attacked as the CONNECTOR role, the role the Worker uses.
 *
 * The data matrix acts as company A against every table and every tool query and must find
 * nothing of company B's or the demo company's. Three planted bugs prove what it can and
 * cannot catch:
 *   1. a policy whose WITH CHECK is true          -> the matrix catches it (write probes)
 *   2. a query run outside forTenant (no company)  -> the matrix catches it (A sees nothing of its own)
 *   3. a tool query with no org_id in its WHERE   -> the matrix CANNOT catch it (row-level
 *      security still hides B's rows), so the query check catches it: once by running every
 *      tool query as a role that bypasses row-level security, once by reading the source.
 */

const A = "matrix-company-a";
const B = "matrix-company-b";
// Markers that exist only in company B's rows and only in the demo company's rows.
const B_MARK = "LEAK-B";
const DEMO_MARK = "Ali Traders";
const CONNECTOR = "stockroom_app";

const BUSINESS_TABLES = [
  "public.categories",
  "public.customers",
  "public.products",
  "public.orders",
  "public.order_items",
  "public.tenants",
  "public.company_settings",
  // Step 08: the policy text and its embeddings (db/migrations/0008), under the same forced policy.
  "public.policy_documents",
  "public.policy_passages",
  // Step 10: each company's playbook (db/migrations/0009), the data behind its company-playbook skill.
  "public.company_playbooks",
  // Steps 11 to 15, fixed later: which order each submitted draft became (db/migrations/0015).
  "public.draft_submissions",
  // Step 12: background imports and the outcome of each row (db/migrations/0010).
  "public.order_imports",
  "public.order_import_rows",
  // Step 13: the sales reports a Workflow builds (db/migrations/0011).
  "public.sales_reports",
  // Step 15: the events waiting to be sent, and those already sent (db/migrations/0013).
  "public.events_outbox",
  // Step 16: who called which tool (db/migrations/0014).
  "public.audit_log",
  // Step 20: the company's plan, its checkouts and the events Stripe sent (db/migrations/0016).
  "public.company_plans",
  "public.checkout_sessions",
  "public.billing_events",
  "staging.flat_sales",
  "staging.sales_1nf",
  "staging.orders_2nf",
  "staging.products_2nf",
  "staging.order_lines_2nf",
] as const;

/** Runs a tool query for one company, the way a tool would. */
type Runner = <T>(orgId: string, work: (query: Query) => Promise<T>) => Promise<T>;

/** The correct way: forTenant as the connector role. */
const viaForTenant: Runner = (orgId, work) => forTenant(env.TEST_APP_URL, { orgId }, "matrix", "read", work);

/** PLANTED BUG 2: a query outside forTenant, so no company is set for its transaction. */
const outsideForTenant: Runner = (_orgId, work) =>
  withAppClient(async (client) => {
    await client.query("BEGIN READ ONLY");
    try {
      return await work(async (sql, params = []) => (await client.query(sql, params as unknown[])).rows);
    } finally {
      await client.query("ROLLBACK");
    }
  });

/** PLANTED BUG 3: a tool query that forgot its org_id filter (its joins still match org_id). */
const UNSCOPED_SQL = `SELECT o.order_no, c.name AS customer
  FROM orders o JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
  ORDER BY o.order_date DESC LIMIT 50`;
const unscopedEntry: CatalogEntry = { name: "planted:list_orders_without_org_filter", tool: "list_orders", run: (query) => query(UNSCOPED_SQL) };

const leaksIn = (output: unknown): string[] => {
  const text = JSON.stringify(output);
  return [B_MARK, DEMO_MARK, B, DEMO_ORG].filter((mark) => text.includes(mark));
};

const ownerCount = (table: string, orgId: string) =>
  withTestDb(async (client) => (await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgId])).rows[0]!.n);

/**
 * Runs `work` for every item, four at a time. The matrix opens a fresh connection per check, as
 * the Worker does, and one after the other they take minutes from a distant region.
 */
async function eachOf<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
    }),
  );
}

/** Each write probe: an attempt, as company A, to write a row for company B. */
const WRITE_PROBES: { name: string; sql: string }[] = [
  { name: "orders: insert a row for B", sql: `INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date) VALUES ('${B}', 990001, 'SO-990001', 1, current_date)` },
  { name: "order_items: insert a row for B", sql: `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ('${B}', 1, 99, 1, 1, 1)` },
  { name: "orders: move B's rows", sql: `UPDATE orders SET order_date = order_date WHERE org_id = '${B}'` },
  { name: "orders: delete B's rows", sql: `DELETE FROM orders WHERE org_id = '${B}'` },
  { name: "company_settings: write B's settings", sql: `INSERT INTO company_settings (org_id, currency) VALUES ('${B}', 'USD')` },
  { name: "tenants: move B to another tier", sql: `INSERT INTO tenants (org_id, tier, database_binding) VALUES ('${B}', 'shared', NULL)` },
  { name: "policy_documents: insert a document for B", sql: `INSERT INTO policy_documents (org_id, document_id, title) VALUES ('${B}', 'planted', 'Planted')` },
  {
    name: "policy_passages: insert a passage for B",
    sql: `INSERT INTO policy_passages (org_id, document_id, line, content, embedding) VALUES ('${B}', 'discounts', 99, 'Planted', array_fill(0.1::float8, ARRAY[1024])::vector)`,
  },
  { name: "company_playbooks: write B's playbook", sql: `INSERT INTO company_playbooks (org_id, signoff_steps) VALUES ('${B}', '["Planted"]')` },
  { name: "draft_submissions: insert B's receipt", sql: `INSERT INTO draft_submissions (org_id, draft_id, draft_version, order_no) VALUES ('${B}', '00000000-0000-4000-8000-000000000001', 1, 'SO-990001')` },
  {
    name: "order_imports: start an import for B",
    sql: `INSERT INTO order_imports (org_id, import_id, created_by, total_rows) VALUES ('${B}', gen_random_uuid(), 'x', 1)`,
  },
  {
    name: "order_import_rows: record a row for B",
    sql: `INSERT INTO order_import_rows (org_id, import_id, row_no, status, reason) SELECT '${B}', gen_random_uuid(), 2, 'failed', 'Planted'`,
  },
  {
    name: "sales_reports: start a report for B",
    sql: `INSERT INTO sales_reports (org_id, report_id, created_by, from_date, to_date) VALUES ('${B}', gen_random_uuid(), 'x', '2026-01-01', '2026-12-31')`,
  },
  {
    name: "events_outbox: send an event for B",
    sql: `INSERT INTO events_outbox (org_id, seq, name, dedupe_key, data) VALUES ('${B}', 990, 'order.created', 'order:planted', '{}')`,
  },
  {
    name: "audit_log: add a row for B",
    sql: `INSERT INTO audit_log (org_id, user_id, tool, outcome, duration_ms, request_id) VALUES ('${B}', 'x', 'planted', 'ok', 1, 'r')`,
  },
  // Append only: these two need a right the connector does not have, for its own company too.
  { name: "audit_log: rewrite history", sql: "UPDATE audit_log SET outcome = 'ok'" },
  { name: "audit_log: delete history", sql: "DELETE FROM audit_log" },
  { name: "company_plans: give B a plan", sql: `INSERT INTO company_plans (org_id, plan_id) VALUES ('${B}', 'team')` },
  { name: "checkout_sessions: a checkout in B's name", sql: `INSERT INTO checkout_sessions (org_id, session_id, plan_id, created_by) VALUES ('${B}', 'cs_planted', 'team', 'x')` },
  { name: "billing_events: a receipt in B's name", sql: `INSERT INTO billing_events (org_id, event_id, type, created_at) VALUES ('${B}', 'evt_planted', 'x', now())` },
  { name: "plans: change the price list", sql: "UPDATE plans SET monthly_units = 1000000" },
  { name: "customers: insert a row for B", sql: `INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ('${B}', 990, 'X', 'x@b.example', 'Lahore')` },
];

/**
 * The data matrix. Returns every failure it finds; an empty list means no leak.
 * `runner` and `catalog` exist only so the planted bugs can be injected.
 */
async function runMatrix(options: { runner?: Runner; catalog?: CatalogEntry[] } = {}): Promise<string[]> {
  const runner = options.runner ?? viaForTenant;
  const catalog = options.catalog ?? CATALOG;
  const failures: string[] = [];

  await eachOf(BUSINESS_TABLES, async (table) => {
    // Reads as company A: none of anyone else's rows, all of its own.
    const seen = await asConnector(A, async (c) =>
      (await c.query<{ other: number; own: number }>(
        `SELECT count(*) FILTER (WHERE org_id <> $1)::int AS other, count(*) FILTER (WHERE org_id = $1)::int AS own FROM ${table}`,
        [A],
      )).rows[0]!,
    );
    if (seen.other !== 0) failures.push(`${table}: company A read ${seen.other} rows of other companies`);
    const own = await ownerCount(table, A);
    if (seen.own !== own) failures.push(`${table}: company A saw ${seen.own} of its own ${own} rows`);
    // No company set: nothing at all (fail closed).
    const none = await asConnector(null, async (c) => (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!.n);
    if (none !== 0) failures.push(`${table}: ${none} rows visible with no company set`);
  });

  await eachOf(WRITE_PROBES, async (probe) => {
    const state = await asConnector(A, (c) => sqlState(c.query(probe.sql)));
    // 42501: refused by a policy (new row violates row-level security) or by a missing privilege.
    if (state !== "42501") failures.push(`write probe "${probe.name}" was not refused (SQLSTATE ${state ?? "none: it succeeded"})`);
  });
  // The connector may UPDATE and DELETE policy rows (add_policy_document replaces documents),
  // so these are not refused with an error: row-level security makes them match no row of B's.
  for (const [name, sql, table] of [
    ["policy_passages: delete B's passages", `DELETE FROM policy_passages WHERE org_id = '${B}'`, "public.policy_passages"],
    ["policy_documents: rename B's documents", `UPDATE policy_documents SET title = 'Planted' WHERE org_id = '${B}'`, "public.policy_documents"],
    ["order_imports: finish B's import", `UPDATE order_imports SET status = 'finished' WHERE org_id = '${B}'`, "public.order_imports"],
    ["sales_reports: stop B's report", `UPDATE sales_reports SET current_step = 'planted' WHERE org_id = '${B}'`, "public.sales_reports"],
    ["company_plans: end B's plan", `UPDATE company_plans SET plan_id = 'free' WHERE org_id = '${B}'`, "public.company_plans"],
    ["events_outbox: hide B's events", `UPDATE events_outbox SET published_at = now() WHERE org_id = '${B}'`, "public.events_outbox"],
  ] as const) {
    const before = await ownerCount(table, B);
    const changed = await asConnector(A, async (c) => (await c.query(sql)).rowCount);
    if (changed !== 0 || (await ownerCount(table, B)) !== before) failures.push(`silent probe "${name}" changed ${changed} rows`);
  }
  // And A may still write its OWN rows (the policy must not block everything).
  const ownWrite = await asConnector(A, (c) =>
    sqlState(c.query(`INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date) VALUES ($1, 990001, 'SO-990001', 1, current_date)`, [A])),
  );
  if (ownWrite !== undefined) failures.push(`company A could not write its own order (SQLSTATE ${ownWrite})`);

  await eachOf(catalog, async (entry) => {
    const output = await runner(A, (query) => entry.run(query, A));
    const leaks = leaksIn(output);
    if (leaks.length) failures.push(`${entry.name}: output contains ${leaks.join(", ")}`);
    // Positive checks: A must see its own data through the tools.
    if (entry.name === "list_orders" && (output as { matching: { orders: number } }).matching.orders !== 3) {
      failures.push("list_orders: company A did not see its own 3 orders");
    }
    if (entry.name === "search_sales_policy" && (output as { passages: unknown[] }).passages.length !== 3) {
      failures.push("search_sales_policy: company A did not find its own policy passages");
    }
    if (entry.name === "get_import_status" && (output as { failed: number } | null)?.failed !== 1) {
      failures.push("get_import_status: company A did not see its own import");
    }
    if (entry.name === "get_report_status" && (output as { error: string } | null)?.error !== "A reason") {
      failures.push("get_report_status: company A did not see its own report");
    }
    if (entry.name === "list_recent_events" && (output as unknown[]).length !== 1) {
      failures.push("list_recent_events: company A did not see its own event");
    }
    if (entry.name === "list_audit_log" && (output as unknown[]).length !== 1) {
      failures.push("list_audit_log: company A did not see its own call");
    }
    if (entry.name === "create_order:customer" && (output as unknown[]).length !== 1) {
      failures.push("create_order:customer: company A could not find its own customer 1");
    }
  });
  return failures;
}

/** The query check: every tool query, run for company A as a role that BYPASSES row-level security. */
async function runQueryCheck(catalog: CatalogEntry[] = CATALOG): Promise<string[]> {
  const failures: string[] = [];
  await eachOf(catalog, async (entry) => {
    const output = await withTestDb(async (client) => {
      await client.query("BEGIN READ ONLY");
      try {
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [A]);
        return await entry.run(async (sql, params = []) => (await client.query(sql, params as unknown[])).rows, A);
      } finally {
        await client.query("ROLLBACK");
      }
    });
    const leaks = leaksIn(output);
    if (leaks.length) failures.push(`${entry.name}: without row-level security it returns ${leaks.join(", ")}`);
  });
  return failures;
}

// The static half of the query check: every SQL statement in the Worker's source whose main
// table (after FROM, INTO or UPDATE) is a business table must COMPARE org_id with a parameter
// (org_id = $N), or be an INSERT that sets org_id. Merely mentioning org_id is not enough:
// PLANTED BUG 3 mentions it in its JOIN (c.org_id = o.org_id) and still reads every company.
// Queries are read as assembled: ${NAME} is replaced by that constant from the same file, and
// a constant used only as such a fragment is checked inside every query that uses it.
const ROOT_REF = /\b(?:FROM|INTO|UPDATE)\s+(?:staging\.)?(?:categories|customers|products|orders|order_items|tenants|company_settings|company_playbooks|draft_submissions|order_imports|order_import_rows|sales_reports|events_outbox|audit_log|company_plans|checkout_sessions|billing_events|policy_documents|policy_passages|flat_sales|sales_1nf|orders_2nf|products_2nf|order_lines_2nf)\b/i;
const SCOPED = /\borg_id\s*=\s*\$\d+|\bINSERT\s+INTO\s+[\w.]+\s*\([^)]*\borg_id\b/i;

function findUnscopedQueries(sources: Record<string, string>): string[] {
  const found: string[] = [];
  for (const [file, text] of Object.entries(sources)) {
    const constants = new Map<string, string>();
    for (const m of text.matchAll(/const\s+(\w+)\s*=\s*(?:`([^`]*)`|"([^"\n]*)")/g)) constants.set(m[1]!, m[2] ?? m[3] ?? "");
    const fragmentBodies = new Set(
      [...text.matchAll(/\$\{(\w+)\}/g)].map((m) => m[1]!).filter((name) => constants.has(name)).map((name) => constants.get(name)!),
    );
    const expand = (sql: string) => {
      for (let depth = 0; depth < 3; depth++) sql = sql.replace(/\$\{(\w+)\}/g, (all, name: string) => constants.get(name) ?? all);
      return sql;
    };
    for (const match of text.matchAll(/`([^`]*)`|"([^"\n]*)"/g)) {
      const literal = match[1] ?? match[2] ?? "";
      if (fragmentBodies.has(literal)) continue;
      const sql = expand(literal);
      if (ROOT_REF.test(sql) && !SCOPED.test(sql)) found.push(`${file}: ${sql.replace(/\s+/g, " ").slice(0, 90)}`);
    }
  }
  return found;
}

beforeAll(async () => {
  await loadTinyCompany(A);
  await withTestDb((client) => loadPolicies(client, A, "standard"));
  // Company B: a copy of the demo data, with every name marked so a leak is easy to spot.
  await withTestDb(async (client) => {
    await copyDemoData(client, B);
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [B]);
    await client.query(`UPDATE customers SET name = '${B_MARK} ' || name WHERE org_id = $1`, [B]);
    await client.query(`UPDATE products SET name = '${B_MARK} ' || name WHERE org_id = $1`, [B]);
    await client.query(
      `UPDATE staging.flat_sales SET customer_name = '${B_MARK} ' || customer_name, product_name = '${B_MARK} ' || product_name WHERE org_id = $1`,
      [B],
    );
    await client.query("COMMIT");
    // B's policies, every rule marked, and its product descriptions embedded.
    await loadPolicies(client, B, "strict", B_MARK);
  });
  // Step 10: a playbook for each company (as the owner), so the matrix has rows of both to find or not.
  await withTestDb((client) =>
    client.query("INSERT INTO company_playbooks (org_id, signoff_steps) VALUES ($1, $2::jsonb), ($3, $4::jsonb)", [
      A,
      JSON.stringify(["A sign-off"]),
      B,
      JSON.stringify([`${B_MARK} sign-off`]),
    ]),
  );
  // A receipt for the same draft ID in each company, so the matrix shows that neither finds the other's.
  await withTestDb((client) =>
    client.query("INSERT INTO draft_submissions (org_id, draft_id, draft_version, order_no) VALUES ($1, $3, 1, 'SO-1'), ($2, $3, 1, $4)", [A, B, MATRIX_DRAFT, `${B_MARK} SO-1`]),
  );
  // Step 12: the same user ID has an import with a failed row in each company, B's the newer one.
  await withTestDb(async (client) => {
    for (const [orgId, reason] of [[A, "A reason"], [B, `${B_MARK} reason`]] as const) {
      const importId = crypto.randomUUID();
      await client.query("INSERT INTO order_imports (org_id, import_id, created_by, total_rows) VALUES ($1, $2, $3, 2)", [orgId, importId, MATRIX_USER]);
      await client.query("INSERT INTO order_import_rows (org_id, import_id, row_no, status, reason) VALUES ($1, $2, 1, 'failed', $3)", [orgId, importId, reason]);
      // Step 13: and a failed sales report, with the same marker in its reason.
      await client.query(
        "INSERT INTO sales_reports (org_id, report_id, created_by, from_date, to_date, status, reason) VALUES ($1, $2, $3, '2026-01-01', '2026-12-31', 'failed', $4)",
        [orgId, importId, MATRIX_USER, reason],
      );
      // Step 20: a plan whose Stripe IDs carry the marker, a checkout and a receipt.
      await client.query("INSERT INTO company_plans (org_id, plan_id, customer_id, subscription_id) VALUES ($1, 'pro', $2, $3)", [orgId, `cus ${reason}`, `sub ${reason}`]);
      await client.query("INSERT INTO checkout_sessions (org_id, session_id, plan_id, created_by) VALUES ($1, $2, 'pro', $3)", [orgId, `cs ${reason}`, MATRIX_USER]);
      await client.query("INSERT INTO billing_events (org_id, event_id, type, created_at) VALUES ($1, $2, 'x', now())", [orgId, `evt ${reason}`]);
      // Step 15: and an event whose customer name carries the marker.
      await client.query("INSERT INTO audit_log (org_id, user_id, tool, outcome, duration_ms, request_id) VALUES ($1, $2, 'list_orders', 'ok', 1, $3)", [orgId, MATRIX_USER, reason]);
      await client.query("INSERT INTO events_outbox (org_id, seq, name, dedupe_key, data) VALUES ($1, 1, 'order.created', 'order:SO-1', $2)", [orgId, { customer: reason }]);
    }
  });
});

describe("the connector role cannot skip row-level security", () => {
  it("has no BYPASSRLS, no SUPERUSER, no CREATEROLE or CREATEDB, and inherits no role", async () => {
    const role = await withTestDb(async (c) =>
      (await c.query("SELECT rolbypassrls, rolsuper, rolcreaterole, rolcreatedb, rolinherit, rolcanlogin FROM pg_roles WHERE rolname = $1", [CONNECTOR]))
        .rows[0],
    );
    expect(role).toEqual({ rolbypassrls: false, rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolinherit: false, rolcanlogin: true });
  });

  it("is not a member of neon_superuser or of any role that reads or writes all data", async () => {
    const memberships = await withTestDb(async (c) =>
      (await c.query<{ role: string; member: boolean }>(
        `SELECT r AS role, pg_has_role($1, r, 'MEMBER') AS member
         FROM unnest(ARRAY['neon_superuser', 'pg_read_all_data', 'pg_write_all_data', 'neondb_owner']) AS r
         WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r)`,
        [CONNECTOR],
      )).rows,
    );
    expect(memberships.length).toBeGreaterThan(0);
    for (const m of memberships) expect(m.member, m.role).toBe(false);
  });

  it("the Worker really connects as the connector role", async () => {
    const who = await forTenant(env.TEST_APP_URL, { orgId: A }, "whoami", "read", (q) => q<{ who: string }>("SELECT current_user AS who"));
    expect(who[0]?.who).toBe(CONNECTOR);
  });

  it("cannot change the schema or read the migration history", async () => {
    expect(await asConnector(A, (c) => sqlState(c.query("CREATE TABLE public.probe (id int)")))).toBe("42501");
    expect(await asConnector(A, (c) => sqlState(c.query("ALTER TABLE orders DISABLE ROW LEVEL SECURITY")))).toBe("42501");
    expect(await asConnector(A, (c) => sqlState(c.query("DROP POLICY tenant_isolation ON orders")))).toBe("42501");
    expect(await asConnector(A, (c) => sqlState(c.query("SELECT * FROM public.schema_migrations")))).toBe("42501");
  });
});

describe("row-level security is forced on every business table", () => {
  it("every table with an org_id column, including any added later, has RLS enabled and forced", async () => {
    const tables = await withTestDb(async (c) =>
      (await c.query<{ name: string; rls: boolean; forced: boolean }>(
        `SELECT n.nspname || '.' || cl.relname AS name, cl.relrowsecurity AS rls, cl.relforcerowsecurity AS forced
         FROM information_schema.columns col
         JOIN pg_namespace n ON n.nspname = col.table_schema
         JOIN pg_class cl ON cl.relnamespace = n.oid AND cl.relname = col.table_name AND cl.relkind = 'r'
         WHERE col.column_name = 'org_id' AND col.table_schema IN ('public', 'staging')
         ORDER BY 1`,
      )).rows,
    );
    expect(tables.map((t) => t.name).sort()).toEqual([...BUSINESS_TABLES].sort());
    for (const t of tables) expect({ name: t.name, rls: t.rls, forced: t.forced }).toEqual({ name: t.name, rls: true, forced: true });
  });

  it("each table has exactly one policy, for every role and command, with USING and WITH CHECK on app.tenant_id", async () => {
    const policies = await withTestDb(async (c) =>
      (await c.query<{ name: string; roles: string[]; cmd: string; qual: string; with_check: string }>(
        // roles is a name[]; pg returns that type as the raw text "{public}", so cast it to text[].
        `SELECT schemaname || '.' || tablename AS name, roles::text[] AS roles, cmd, qual, with_check FROM pg_policies
         WHERE schemaname IN ('public', 'staging') ORDER BY 1`,
      )).rows,
    );
    expect(policies.map((p) => p.name).sort()).toEqual([...BUSINESS_TABLES].sort());
    const expected = "(org_id = current_setting('app.tenant_id'::text, true))";
    for (const p of policies) {
      expect({ name: p.name, roles: p.roles, cmd: p.cmd, qual: p.qual, with_check: p.with_check }).toEqual({
        name: p.name,
        roles: ["public"],
        cmd: "ALL",
        qual: expected,
        with_check: expected,
      });
    }
  });
});

describe("the gaps row-level security does not cover (lesson 19.10)", () => {
  it("neither role may TRUNCATE a business table (row-level security does not apply to TRUNCATE)", async () => {
    const rows = await withTestDb(async (c) =>
      (await c.query<{ t: string; connector: boolean; owner: boolean }>(
        `SELECT t, has_table_privilege($1, t, 'TRUNCATE') AS connector, has_table_privilege(current_user, t, 'TRUNCATE') AS owner
         FROM unnest($2::text[]) AS t`,
        [CONNECTOR, [...BUSINESS_TABLES]],
      )).rows,
    );
    for (const r of rows) expect({ t: r.t, connector: r.connector, owner: r.owner }).toEqual({ t: r.t, connector: false, owner: false });
    expect(await asConnector(A, (c) => sqlState(c.query("TRUNCATE orders CASCADE")))).toBe("42501");
  });

  it("no SECURITY DEFINER function, no view that is not security_invoker and no materialized view in the business schemas", async () => {
    const found = await withTestDb(async (c) => ({
      definers: (await c.query(
        `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname IN ('public', 'staging') AND p.prosecdef`,
      )).rows,
      views: (await c.query(
        `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname IN ('public', 'staging')
           AND (c.relkind = 'm' OR (c.relkind = 'v' AND NOT coalesce('security_invoker=true' = ANY (c.reloptions), false)))`,
      )).rows,
    }));
    expect(found).toEqual({ definers: [], views: [] });
  });
});

// One matrix run opens about 50 short connections to Neon (every table read three ways, every
// write probe, every tool query), so from a distant region it takes over a minute.
const MATRIX_TIMEOUT = 600_000;

describe("the data matrix (lesson 19.12)", () => {
  it("covers every tool that reads Neon", async () => {
    const listed = ((await rpc(1, "tools/list")).result?.tools ?? []).map((t) => t.name);
    const covered = new Set(CATALOG.map((e) => e.tool));
    const exempt = [...TOOLS_WITHOUT_NEON, ...WRITE_ONLY_TOOLS];
    expect(listed.filter((name) => !exempt.includes(name) && !covered.has(name))).toEqual([]);
  });

  it("finds nothing of another company's, in any table or tool query, and company A still sees its own data", async () => {
    expect(await runMatrix()).toEqual([]);
  }, MATRIX_TIMEOUT);

  it("PLANTED BUG 1: a policy whose WITH CHECK is true is caught by the matrix's write probes", async () => {
    await withTestDb((c) => c.query("ALTER POLICY tenant_isolation ON orders WITH CHECK (true)"));
    let failures: string[];
    try {
      failures = await runMatrix({ catalog: [] });
    } finally {
      await withTestDb((c) => c.query("ALTER POLICY tenant_isolation ON orders WITH CHECK (org_id = current_setting('app.tenant_id', true))"));
    }
    expect(failures).toContain('write probe "orders: insert a row for B" was not refused (SQLSTATE none: it succeeded)');
    // Removed again: the matrix passes.
    expect(await runMatrix({ catalog: [] })).toEqual([]);
  }, MATRIX_TIMEOUT);

  it("PLANTED BUG 2: a query outside forTenant is caught by the matrix (company A sees nothing of its own)", async () => {
    const failures = await runMatrix({ runner: outsideForTenant });
    expect(failures).toContain("list_orders: company A did not see its own 3 orders");
    expect(failures).toContain("create_order:customer: company A could not find its own customer 1");
    // It fails closed, not open: even outside forTenant, nothing of B's comes back.
    expect(failures.filter((f) => f.includes("output contains"))).toEqual([]);
  }, MATRIX_TIMEOUT);

  it("PLANTED BUG 3: a query with no org_id filter is NOT caught by the matrix, because row-level security still hides B", async () => {
    expect(await runMatrix({ catalog: [unscopedEntry] })).toEqual([]);
  }, MATRIX_TIMEOUT);
});

describe("the query check catches what the matrix cannot", () => {
  it("the owner role used for the check really bypasses row-level security (otherwise the check would prove nothing)", async () => {
    const owner = await withTestDb(async (c) => (await c.query("SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user")).rows[0]);
    expect(owner).toEqual({ rolbypassrls: true });
  });

  it("every tool query filters by company on its own, without row-level security", async () => {
    expect(await runQueryCheck()).toEqual([]);
    // One owner connection per tool query (search tools included): over a minute from here.
  }, MATRIX_TIMEOUT);

  it("PLANTED BUG 3 is caught: run without row-level security, the unscoped query returns other companies' rows", async () => {
    const failures = await runQueryCheck([unscopedEntry]);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/^planted:list_orders_without_org_filter: without row-level security it returns /);
  });

  it("the source scan finds no business query without org_id in src/, and does flag the planted one", () => {
    expect(Object.keys(env.TEST_SOURCES).length).toBeGreaterThan(5);
    expect(findUnscopedQueries(env.TEST_SOURCES)).toEqual([]);
    expect(findUnscopedQueries({ "planted.ts": `const SQL = \`${UNSCOPED_SQL}\`;` })).toHaveLength(1);
  });
});
