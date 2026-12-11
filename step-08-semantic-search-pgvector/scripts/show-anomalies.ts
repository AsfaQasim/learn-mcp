/**
 * Shows the three anomalies of the flat spreadsheet (staging.flat_sales) with
 * real queries, so you can predict each result and then check it.
 *
 *   npm run neon:anomalies -- dev
 *
 * The insert and delete demonstrations run inside a transaction that is
 * ROLLED BACK, so the script leaves the database exactly as it found it.
 */
import pg from "pg";
import { directUrl, hostOf, parseTarget } from "./lib/neon-env.ts";

const { target } = parseTarget(process.argv.slice(2));
if (target !== "dev") throw new Error("Run the anomaly demonstration on the dev branch only: npm run neon:anomalies -- dev");
const url = directUrl(target);

const client = new pg.Client({ connectionString: url });
client.on("error", (error) => console.error(`connection error: ${error.message}`));

async function show(title: string, sql: string, params: unknown[] = []) {
  console.log(`\n-- ${title}\n${sql.trim().replace(/^\s+/gm, "  ")}`);
  const { rows } = await client.query(sql, params);
  console.table(rows);
  return rows;
}

await client.connect();
try {
  console.log(`Flat spreadsheet anomalies on ${target} (${hostOf(url)})`);

  // 1. UPDATE anomaly: one fact (a customer's city) stored in many rows, and
  //    the rows disagree, because a move was typed into some rows and not others.
  await show(
    "UPDATE anomaly: Ali Traders' city, row by row",
    `SELECT customer_city, count(*)::int AS rows, min(order_date)::text AS first, max(order_date)::text AS last
     FROM staging.flat_sales
     WHERE org_id = 'demo-stockroom' AND customer_email = 'orders@alitraders.example'
     GROUP BY customer_city ORDER BY first`,
  );

  // 2. INSERT anomaly: a new product cannot be recorded until someone buys it,
  //    because every row is an order line. The only way in is a fake order with
  //    blank customer fields: a row that describes no real sale.
  await client.query("BEGIN");
  await show(
    "INSERT anomaly: adding the new product 'Olive Oil 500ml' needs a fake order line",
    `INSERT INTO staging.flat_sales (org_id, row_id, order_no, order_date, customer_name, customer_email, customer_city, product_name, category, quantity, unit_price)
     VALUES ('demo-stockroom', 999999, NULL, NULL, NULL, NULL, NULL, 'Olive Oil 500ml', 'Oils & Ghee', NULL, '1890.00')
     RETURNING row_id, order_no, customer_name, product_name, unit_price`,
  );
  await show(
    "...and that fake row now counts as an order line in a naive report",
    `SELECT count(*)::int AS order_lines, count(order_no)::int AS lines_with_an_order
     FROM staging.flat_sales WHERE org_id = 'demo-stockroom'`,
  );
  await client.query("ROLLBACK");

  // 3. DELETE anomaly: Pink Salt was sold once. Cancelling that order deletes
  //    its row, and with it the only record that the product exists at all.
  await client.query("BEGIN");
  await show(
    "DELETE anomaly: before cancelling order SO-10361, what we know about Pink Salt",
    `SELECT product_name, category, unit_price FROM staging.flat_sales
     WHERE org_id = 'demo-stockroom' AND product_name LIKE '%Pink Salt%'`,
  );
  await client.query("DELETE FROM staging.flat_sales WHERE org_id = 'demo-stockroom' AND order_no = 'SO-10361'");
  await show(
    "...after cancelling it: the product, its category and price are gone",
    `SELECT count(*)::int AS pink_salt_rows FROM staging.flat_sales
     WHERE org_id = 'demo-stockroom' AND product_name LIKE '%Pink Salt%'`,
  );
  await client.query("ROLLBACK");

  // The normalized design fixes all three: one customers row, products that
  // exist without sales, and a product that survives a cancelled order.
  await show(
    "Normalized: Ali Traders has one city; Olive Oil exists with no sales; Pink Salt stays in the catalog",
    `SELECT 'customers' AS "table", name || ' / ' || city AS fact FROM customers
       WHERE org_id = 'demo-stockroom' AND email = 'orders@alitraders.example'
     UNION ALL
     SELECT 'products', sku || ' ' || name || ' @ ' || list_price FROM products
       WHERE org_id = 'demo-stockroom' AND name IN ('Olive Oil 500ml', 'Pink Salt 800g')`,
  );
} finally {
  await client.end();
}
