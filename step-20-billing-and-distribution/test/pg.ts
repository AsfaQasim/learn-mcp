import { env } from "cloudflare:workers";
import { Client } from "pg";
import { copyDemoData } from "../scripts/lib/seed";
import { peekClaims } from "./oauth-flow";

/**
 * Direct access to the run's own Postgres database (owner role, read-write),
 * for loading fixtures and checking constraints. The Worker under test never
 * uses this: it goes through its read-only tools.
 */
export async function withTestDb<T>(work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: env.TEST_DATABASE_URL });
  let closing = false;
  client.on("error", (error) => {
    if (!closing) console.error(`[test-db] ${error.message}`);
  });
  await client.connect();
  try {
    return await work(client);
  } finally {
    closing = true;
    await client.end().catch(() => {});
  }
}

/** The company (org_id claim) of a test caller's token. */
export const orgOf = (caller: { accessToken: string }) => String(peekClaims(caller.accessToken).org_id);

/** Copies the demo company's sample data into a caller's company, as scripts/seed-company.ts does. */
/**
 * Puts a company on a plan the way the webhook would leave it. Tests of everything but billing
 * run on the largest plan, so a limit never hides what they are about.
 */
export const givePlan = (orgId: string, planId: "free" | "pro" | "team") =>
  withTestDb(async (client) => {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await client.query("INSERT INTO company_plans (org_id, plan_id) VALUES ($1, $2) ON CONFLICT (org_id) DO UPDATE SET plan_id = excluded.plan_id", [orgId, planId]);
    await client.query("COMMIT");
  });

export const seedCompany = (orgId: string) => withTestDb((client) => copyDemoData(client, orgId));

/** Runs `work` in a transaction that is always rolled back, so a constraint test leaves nothing behind. */
export function inRolledBackTransaction<T>(work: (client: Client) => Promise<T>): Promise<T> {
  return withTestDb(async (client) => {
    await client.query("BEGIN");
    try {
      return await work(client);
    } finally {
      await client.query("ROLLBACK");
    }
  });
}

/** The Postgres error code (SQLSTATE) of a failed query, e.g. 23503 for a foreign-key violation. */
export async function sqlState(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

/**
 * A tiny company whose every answer was worked out BY HAND (see sales.spec.ts),
 * so the queries are checked against numbers computed without SQL.
 */
export async function loadTinyCompany(orgId: string): Promise<void> {
  await withTestDb(async (client) => {
    await client.query("BEGIN");
    await client.query("INSERT INTO categories (org_id, category_id, name) VALUES ($1, 1, 'Tea'), ($1, 2, 'Rice')", [orgId]);
    await client.query(
      `INSERT INTO customers (org_id, customer_id, name, email, city) VALUES
         ($1, 1, 'Alpha Store', 'alpha@tiny.example', 'Lahore'),
         ($1, 2, 'Beta Mart',   'beta@tiny.example',  'Karachi')`,
      [orgId],
    );
    await client.query(
      `INSERT INTO products (org_id, product_id, sku, name, category_id, list_price) VALUES
         ($1, 1, 'SKU-001', 'Green Tea', 1,  400.00),
         ($1, 2, 'SKU-002', 'Basmati',   2, 1000.00),
         ($1, 3, 'SKU-003', 'Black Tea', 1,  900.00)`,
      [orgId],
    );
    await client.query(
      `INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date) VALUES
         ($1, 1, 'SO-1', 1, '2026-01-10'),
         ($1, 2, 'SO-2', 2, '2026-01-20'),
         ($1, 3, 'SO-3', 1, '2026-02-05')`,
      [orgId],
    );
    // Green Tea sold at 350 in January (old price), 400 in February (today's list price).
    await client.query(
      `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES
         ($1, 1, 1, 1, 2,  350.00),
         ($1, 1, 2, 2, 1, 1000.00),
         ($1, 2, 1, 2, 3, 1000.00),
         ($1, 3, 1, 1, 1,  400.00)`,
      [orgId],
    );
    await client.query("COMMIT");
  });
}

/**
 * A connection as the CONNECTOR role (stockroom_app), the role Hyperdrive logs in as in
 * production. Used to attack row-level security directly, outside the tools.
 */
export async function withAppClient<T>(work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: env.TEST_APP_URL });
  let closing = false;
  client.on("error", (error) => {
    if (!closing) console.error(`[test-db] ${error.message}`);
  });
  await client.connect();
  try {
    return await work(client);
  } finally {
    closing = true;
    await client.end().catch(() => {});
  }
}

/**
 * Runs `work` as the connector role in a transaction that is always rolled back, with the
 * company set to `orgId` exactly as forTenant sets it, or with NO company when orgId is null.
 */
export function asConnector<T>(orgId: string | null, work: (client: Client) => Promise<T>): Promise<T> {
  return withAppClient(async (client) => {
    await client.query("BEGIN");
    try {
      if (orgId !== null) await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      return await work(client);
    } finally {
      await client.query("ROLLBACK").catch(() => {});
    }
  });
}
