import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { migrate } from "../scripts/lib/migrations";
import { DEMO_ORG } from "../scripts/lib/seed";
import { DatabaseError, forTenant } from "../src/db";
import { inRolledBackTransaction, sqlState, withAppClient, withTestDb } from "./pg";

/**
 * The schema itself, against the run's real Postgres database: the migrations,
 * the normalization steps and the constraints that enforce the design.
 */

const count = (sql: string, params: unknown[] = []) =>
  withTestDb(async (client) => (await client.query<{ n: number }>(sql, params)).rows[0]!.n);

describe("migrations", () => {
  it("ran once each, in order, on this run's fresh database", async () => {
    const rows = await withTestDb(async (client) => (await client.query("SELECT version, name FROM public.schema_migrations ORDER BY version")).rows);
    expect(rows).toEqual([
      { version: "0001", name: "0001_staging_flat_sales.sql" },
      { version: "0002", name: "0002_first_normal_form.sql" },
      { version: "0003", name: "0003_second_normal_form.sql" },
      { version: "0004", name: "0004_third_normal_form.sql" },
      { version: "0005", name: "0005_connector_role.sql" },
      { version: "0006", name: "0006_row_level_security.sql" },
      { version: "0007", name: "0007_tenants_and_settings.sql" },
      { version: "0008", name: "0008_semantic_search.sql" },
      { version: "0009", name: "0009_company_playbooks.sql" },
      { version: "0010", name: "0010_order_imports.sql" },
      { version: "0011", name: "0011_sales_reports.sql" },
      { version: "0012", name: "0012_report_tasks.sql" },
      { version: "0013", name: "0013_events_outbox.sql" },
      { version: "0014", name: "0014_audit_log.sql" },
      { version: "0015", name: "0015_draft_submissions.sql" },
      { version: "0016", name: "0016_billing.sql" },
    ]);
  });

  it("running them again changes nothing", async () => {
    const result = await withTestDb((client) => migrate(client, env.TEST_NEON_MIGRATIONS));
    expect(result.applied).toEqual([]);
    expect(result.skipped).toHaveLength(16);
  });

  it("refuses to continue when an applied migration was edited", async () => {
    const tampered = env.TEST_NEON_MIGRATIONS.map((f, i) => (i === 0 ? { ...f, checksum: "edited" } : f));
    await expect(withTestDb((client) => migrate(client, tampered))).rejects.toThrow(/was changed after it ran/);
  });

  it("rolls a failing migration back completely", async () => {
    const broken = [...env.TEST_NEON_MIGRATIONS, { version: "9999", name: "9999_broken.sql", checksum: "x", sql: "CREATE TABLE rollback_probe (id int); SELECT 1/0;" }];
    await expect(withTestDb((client) => migrate(client, broken))).rejects.toThrow(/9999_broken.sql failed and was rolled back/);
    expect(await count("SELECT count(*)::int AS n FROM pg_tables WHERE tablename = 'rollback_probe'")).toBe(0);
    expect(await count("SELECT count(*)::int AS n FROM public.schema_migrations WHERE version = '9999'")).toBe(0);
  });
});

describe("normalization moved every fact, and nothing else", () => {
  it("1NF: every multi-product cell became one row per product", async () => {
    const flatRows = await count("SELECT count(*)::int AS n FROM staging.flat_sales WHERE org_id = $1", [DEMO_ORG]);
    const listRows = await count("SELECT count(*)::int AS n FROM staging.flat_sales WHERE org_id = $1 AND product_name LIKE '%,%'", [DEMO_ORG]);
    const extraLines = await count(
      "SELECT coalesce(sum(array_length(string_to_array(product_name, ','), 1) - 1), 0)::int AS n FROM staging.flat_sales WHERE org_id = $1",
      [DEMO_ORG],
    );
    expect(listRows).toBe(9);
    expect(await count("SELECT count(*)::int AS n FROM staging.sales_1nf WHERE org_id = $1", [DEMO_ORG])).toBe(flatRows + extraLines);
    expect(await count("SELECT count(*)::int AS n FROM staging.sales_1nf WHERE product_name LIKE '%,%' OR product_name = 'Basmati Rice 5 kg'")).toBe(0);
  });

  it("2NF and 3NF: one row per order, customer, product and category", async () => {
    expect(await count("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [DEMO_ORG])).toBe(361);
    expect(await count("SELECT count(*)::int AS n FROM customers WHERE org_id = $1", [DEMO_ORG])).toBe(30);
    // 22 regular products + Pink Salt from the spreadsheet + 2 catalog products added after normalization.
    expect(await count("SELECT count(*)::int AS n FROM products WHERE org_id = $1", [DEMO_ORG])).toBe(25);
    expect(await count("SELECT count(*)::int AS n FROM categories WHERE org_id = $1", [DEMO_ORG])).toBe(7);
    expect(await count("SELECT count(*)::int AS n FROM order_items WHERE org_id = $1", [DEMO_ORG])).toBe(
      await count("SELECT count(*)::int AS n FROM staging.sales_1nf WHERE org_id = $1", [DEMO_ORG]),
    );
  });

  it("revenue is the same before and after normalization", async () => {
    const flat = await count(
      "SELECT sum(quantity * unit_price * 100)::int AS n FROM staging.sales_1nf WHERE org_id = $1",
      [DEMO_ORG],
    );
    const normalized = await count("SELECT sum(quantity * unit_price * 100)::int AS n FROM order_items WHERE org_id = $1", [DEMO_ORG]);
    expect(normalized).toBe(flat);
  });

  it("Ali Traders has one city now, from the latest order", async () => {
    const rows = await withTestDb(async (c) => (await c.query("SELECT name, city FROM customers WHERE org_id = $1 AND email = 'orders@alitraders.example'", [DEMO_ORG])).rows);
    expect(rows).toEqual([{ name: "Ali Traders", city: "Karachi" }]);
  });

  it("the copy on purpose: old sales keep the old price after the catalog price rose", async () => {
    const rows = await withTestDb(
      async (c) =>
        (
          await c.query(
            `SELECT DISTINCT i.unit_price::float8 AS paid, p.list_price::float8 AS list
             FROM order_items i JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
             WHERE i.org_id = $1 AND p.name = 'Cooking Oil 1L' ORDER BY paid`,
            [DEMO_ORG],
          )
        ).rows,
    );
    expect(rows).toEqual([
      { paid: 520, list: 565 },
      { paid: 565, list: 565 },
    ]);
  });
});

describe("constraints enforce the design (each test is rolled back)", () => {
  const OTHER = "constraint-test-org";

  it("a row cannot point at another company's row: the foreign keys include org_id", async () => {
    const state = await inRolledBackTransaction(async (c) => {
      // Customer 1 exists in the demo company, not in OTHER.
      return sqlState(c.query("INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date) VALUES ($1, 1, 'SO-1', 1, '2026-01-01')", [OTHER]));
    });
    expect(state).toBe("23503"); // foreign_key_violation
  });

  it("an order line cannot use a product from another company", async () => {
    const state = await inRolledBackTransaction(async (c) => {
      await c.query("INSERT INTO categories VALUES ($1, 1, 'Tea')", [OTHER]);
      await c.query("INSERT INTO customers VALUES ($1, 1, 'X', 'x@other.example', 'Lahore')", [OTHER]);
      await c.query("INSERT INTO orders VALUES ($1, 1, 'SO-1', 1, '2026-01-01')", [OTHER]);
      return sqlState(c.query("INSERT INTO order_items VALUES ($1, 1, 1, 5, 1, 100)", [OTHER]));
    });
    expect(state).toBe("23503");
  });

  it("CHECK, NOT NULL and UNIQUE constraints refuse bad rows", async () => {
    const states = await inRolledBackTransaction(async (c) => {
      await c.query("INSERT INTO categories VALUES ($1, 1, 'Tea')", [OTHER]);
      await c.query("INSERT INTO customers VALUES ($1, 1, 'X', 'x@other.example', 'Lahore')", [OTHER]);
      await c.query("INSERT INTO products VALUES ($1, 1, 'SKU-001', 'Tea', 1, 100)", [OTHER]);
      await c.query("INSERT INTO orders VALUES ($1, 1, 'SO-1', 1, '2026-01-01')", [OTHER]);
      const result: Record<string, string | undefined> = {};
      const attempt = async (label: string, sql: string, params: unknown[]) => {
        await c.query("SAVEPOINT s");
        result[label] = await sqlState(c.query(sql, params));
        await c.query("ROLLBACK TO SAVEPOINT s");
      };
      await attempt("zero quantity", "INSERT INTO order_items VALUES ($1, 1, 1, 1, 0, 100)", [OTHER]);
      await attempt("negative price", "INSERT INTO products VALUES ($1, 2, 'SKU-002', 'Bad', 1, -1)", [OTHER]);
      await attempt("missing city", "INSERT INTO customers VALUES ($1, 2, 'Y', 'y@other.example', NULL)", [OTHER]);
      await attempt("duplicate email in one company", "INSERT INTO customers VALUES ($1, 2, 'Y', 'x@other.example', 'Lahore')", [OTHER]);
      await attempt("bad company id", "INSERT INTO categories VALUES ('bad org!', 1, 'Tea')", []);
      // The same email in ANOTHER company is fine: uniqueness is per company.
      await attempt("same email, other company", "INSERT INTO customers VALUES ('another-org', 1, 'X', 'x@other.example', 'Lahore')", []);
      return result;
    });
    expect(states).toEqual({
      "zero quantity": "23514", // check_violation
      "negative price": "23514",
      "missing city": "23502", // not_null_violation
      "duplicate email in one company": "23505", // unique_violation
      "bad company id": "23514",
      "same email, other company": undefined,
    });
  });
});

describe("forTenant: one company per transaction, as the connector role", () => {
  const demo = { orgId: DEMO_ORG };

  it("a read transaction refuses every write in Postgres itself", async () => {
    const error = await forTenant(env.TEST_APP_URL, demo, "write_probe", "read", (query) =>
      query("INSERT INTO categories (org_id, category_id, name) VALUES ($1, 999, 'Probe')", [DEMO_ORG]),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DatabaseError);
    expect((error as DatabaseError).code).toBe("25006"); // read_only_sql_transaction
  });

  it("the company setting lasts for one transaction only, so a reused connection carries nothing over", async () => {
    // Inside forTenant the setting is there; a new transaction on the same role starts empty.
    const inside = await forTenant(env.TEST_APP_URL, demo, "probe", "read", (query) =>
      query<{ t: string }>("SELECT current_setting('app.tenant_id', true) AS t"),
    );
    expect(inside[0]?.t).toBe(DEMO_ORG);
    const after = await withAppClient(async (client) => {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [DEMO_ORG]);
      await client.query("COMMIT");
      // Same connection, next statement: the transaction-local setting is gone.
      return (await client.query<{ t: string | null }>("SELECT nullif(current_setting('app.tenant_id', true), '') AS t")).rows[0]?.t;
    });
    expect(after).toBeNull();
  });

  it("refuses a malformed company id before touching the database", async () => {
    const error = await forTenant(env.TEST_APP_URL, { orgId: "x' OR '1'='1" }, "probe", "read", (query) => query("SELECT 1")).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(DatabaseError);
    expect((error as DatabaseError).message).toBe("invalid tenant id");
  });

  it("errors never carry the connection string", async () => {
    const error = (await forTenant(env.TEST_APP_URL, demo, "syntax_probe", "read", (query) => query(`SELECT '${env.TEST_APP_URL}'::int`)).catch(
      (e: unknown) => e,
    )) as DatabaseError;
    expect(error).toBeInstanceOf(DatabaseError);
    expect(error.message).not.toContain(env.TEST_APP_URL);
    expect(error.message).toContain("[redacted]");
  });
});
