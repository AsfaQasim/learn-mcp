import type { Client } from "pg";

/**
 * Copies the demo company's sample data into a real company, so a signed-in
 * account sees sales. Used by scripts/seed-company.ts and by the tests.
 *
 * Row-level security is forced on every table (db/migrations/0006), so this script
 * plays by the same rule as the Worker: it sets the company for the transaction with
 * set_config('app.tenant_id', ..., true) and reads or writes only that company's rows.
 * It reads the demo company's rows as `demo-stockroom`, then switches the setting to the
 * target company and writes them there. (On Neon the owner role happens to have
 * BYPASSRLS, but the script does not rely on it.)
 *
 * Idempotent: rows that already exist are left alone (ON CONFLICT DO NOTHING), so
 * running it twice copies nothing the second time. One transaction: either every
 * table is copied or none is.
 */

export const DEMO_ORG = "demo-stockroom";

// Same rule as the org_id CHECK constraints and identity.ts.
const ORG_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

// Parents before children, so every foreign key finds its row. The flat spreadsheet too,
// so compare_designs has the "before" picture for this company. Fixed names, never input.
const TABLES = ["categories", "customers", "products", "orders", "order_items", "staging.flat_sales"] as const;

export interface SeedResult {
  copied: number;
}

const setTenant = (client: Client, orgId: string) => client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

export async function copyDemoData(client: Client, orgId: string): Promise<SeedResult> {
  if (!ORG_PATTERN.test(orgId)) throw new Error("That company ID is not valid.");
  if (orgId === DEMO_ORG) throw new Error("The demo company already holds the sample data.");

  let copied = 0;
  await client.query("BEGIN");
  try {
    for (const table of TABLES) {
      await setTenant(client, DEMO_ORG);
      const { rows } = await client.query<{ rows: Record<string, unknown>[] | null }>(
        `SELECT json_agg(t) AS rows FROM ${table} t WHERE org_id = $1`,
        [DEMO_ORG],
      );
      const source = rows[0]?.rows ?? [];
      if (source.length === 0) continue;
      await setTenant(client, orgId);
      const result = await client.query(
        `INSERT INTO ${table} SELECT * FROM json_populate_recordset(NULL::${table}, $1::json) ON CONFLICT DO NOTHING`,
        [JSON.stringify(source.map((row) => ({ ...row, org_id: orgId })))],
      );
      copied += result.rowCount ?? 0;
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
  return { copied };
}
