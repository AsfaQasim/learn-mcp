import type { Client } from "pg";

/**
 * Copies the demo company's sample data into a real company, so a signed-in
 * account sees sales. Used by scripts/seed-company.ts and by the tests.
 *
 * Idempotent: rows that already exist are left alone (ON CONFLICT DO NOTHING),
 * so running it twice copies nothing the second time. It runs in one
 * transaction: either every table is copied or none is.
 */

export const DEMO_ORG = "demo-stockroom";

// Same rule as the org_id CHECK constraints and identity.ts.
const ORG_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

// Parents before children, so every foreign key finds its row.
const COPY_STATEMENTS = [
  `INSERT INTO categories (org_id, category_id, name)
   SELECT $1, category_id, name FROM categories WHERE org_id = $2
   ON CONFLICT DO NOTHING`,
  `INSERT INTO customers (org_id, customer_id, name, email, city)
   SELECT $1, customer_id, name, email, city FROM customers WHERE org_id = $2
   ON CONFLICT DO NOTHING`,
  `INSERT INTO products (org_id, product_id, sku, name, category_id, list_price)
   SELECT $1, product_id, sku, name, category_id, list_price FROM products WHERE org_id = $2
   ON CONFLICT DO NOTHING`,
  `INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date)
   SELECT $1, order_id, order_no, customer_id, order_date FROM orders WHERE org_id = $2
   ON CONFLICT DO NOTHING`,
  `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
   SELECT $1, order_id, line_no, product_id, quantity, unit_price FROM order_items WHERE org_id = $2
   ON CONFLICT DO NOTHING`,
  // The flat spreadsheet too, so compare_designs has the "before" picture for this company.
  `INSERT INTO staging.flat_sales
     (org_id, row_id, order_no, order_date, customer_name, customer_email, customer_city, product_name, category, quantity, unit_price)
   SELECT $1, row_id, order_no, order_date, customer_name, customer_email, customer_city, product_name, category, quantity, unit_price
   FROM staging.flat_sales WHERE org_id = $2
   ON CONFLICT DO NOTHING`,
];

export interface SeedResult {
  copied: number;
}

export async function copyDemoData(client: Client, orgId: string): Promise<SeedResult> {
  if (!ORG_PATTERN.test(orgId)) throw new Error("That company ID is not valid.");
  if (orgId === DEMO_ORG) throw new Error("The demo company already holds the sample data.");

  let copied = 0;
  await client.query("BEGIN");
  try {
    for (const sql of COPY_STATEMENTS) {
      const result = await client.query(sql, [orgId, DEMO_ORG]);
      copied += result.rowCount ?? 0;
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
  return { copied };
}
