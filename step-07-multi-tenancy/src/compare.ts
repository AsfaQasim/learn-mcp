import { z } from "zod";
import type { Query } from "./db";
import type { Row } from "./questions";

/**
 * compare_designs: asks the same question of the flat spreadsheet
 * (staging.flat_sales) and of the normalized tables, and reports where the
 * answers differ and why. Every query is fixed and filtered by the caller's
 * company ($1), like the business questions.
 */

export const COMPARISONS = ["customer_cities", "product_names", "revenue_by_city", "total_revenue"] as const;
export type ComparisonName = (typeof COMPARISONS)[number];

export const ComparisonSchema = z
  .enum(COMPARISONS)
  .describe(
    "Which comparison to run. customer_cities: customers the spreadsheet lists in more than one city, versus their one city in the customers table. " +
      "product_names: products the spreadsheet spells in more than one way, versus the one catalog row. " +
      "revenue_by_city: revenue per city from each design. " +
      "total_revenue: total revenue from each design, showing what the spreadsheet's multi-product cells hide.",
  );

// A spreadsheet cell holding exactly one whole number / one price. Rows with a
// list in the cell ("2, 5") cannot be added up without splitting them first.
const SINGLE_VALUE_ROW = `f.quantity ~ '^\\s*[0-9]+\\s*$' AND f.unit_price ~ '^\\s*[0-9]+(\\.[0-9]+)?\\s*$'`;

// Every product name in the spreadsheet, one per row, after splitting lists.
const FLAT_PRODUCT_NAMES = `
  SELECT trim(n) AS name
  FROM staging.flat_sales f, unnest(string_to_array(f.product_name, ',')) AS n
  WHERE f.org_id = $1`;

export interface AnomalySummary {
  flatRows: number;
  multiValueRows: number;
  customersWithSeveralCities: number;
  productsWithSeveralSpellings: number;
  productsSoldAtSeveralPrices: number;
}

export interface Comparison {
  comparison: ComparisonName;
  title: string;
  flat: { columns: string[]; rows: Row[] };
  normalized: { columns: string[]; rows: Row[] };
  differences: string[];
  anomalies: AnomalySummary;
}

async function anomalySummary(query: Query, orgId: string): Promise<AnomalySummary> {
  const [row] = await query<{
    flat_rows: number;
    multi_value_rows: number;
    customers_with_several_cities: number;
    products_with_several_spellings: number;
    products_sold_at_several_prices: number;
  }>(
    `SELECT
       (SELECT count(*) FROM staging.flat_sales f WHERE f.org_id = $1)::int AS flat_rows,
       (SELECT count(*) FROM staging.flat_sales f WHERE f.org_id = $1 AND f.product_name LIKE '%,%')::int AS multi_value_rows,
       (SELECT count(*) FROM (
          SELECT 1 FROM staging.flat_sales f WHERE f.org_id = $1
          GROUP BY lower(trim(f.customer_email)) HAVING count(DISTINCT trim(f.customer_city)) > 1) x)::int
         AS customers_with_several_cities,
       (SELECT count(*) FROM (
          SELECT 1 FROM (${FLAT_PRODUCT_NAMES}) names
          GROUP BY lower(replace(name, ' ', '')) HAVING count(DISTINCT name) > 1) y)::int
         AS products_with_several_spellings,
       (SELECT count(*) FROM (
          SELECT 1
          FROM staging.flat_sales f,
               unnest(string_to_array(f.product_name, ','), string_to_array(f.unit_price, ',')) AS v(name, price)
          WHERE f.org_id = $1
          GROUP BY lower(replace(trim(v.name), ' ', '')) HAVING count(DISTINCT trim(v.price)) > 1) z)::int
         AS products_sold_at_several_prices`,
    [orgId],
  );
  return {
    flatRows: row?.flat_rows ?? 0,
    multiValueRows: row?.multi_value_rows ?? 0,
    customersWithSeveralCities: row?.customers_with_several_cities ?? 0,
    productsWithSeveralSpellings: row?.products_with_several_spellings ?? 0,
    productsSoldAtSeveralPrices: row?.products_sold_at_several_prices ?? 0,
  };
}

const money = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

async function customerCities(query: Query, orgId: string) {
  const flat = await query(
    `SELECT min(trim(f.customer_name)) AS customer,
            string_agg(DISTINCT trim(f.customer_city), ', ' ORDER BY trim(f.customer_city)) AS cities_in_spreadsheet,
            count(*)::int AS rows
     FROM staging.flat_sales f
     WHERE f.org_id = $1
     GROUP BY lower(trim(f.customer_email))
     HAVING count(DISTINCT trim(f.customer_city)) > 1
     ORDER BY 1
     LIMIT 25`,
    [orgId],
  );
  const normalized = await query(
    `SELECT cu.name AS customer, cu.city
     FROM customers cu
     WHERE cu.org_id = $1
       AND cu.email IN (
         SELECT lower(trim(f.customer_email)) FROM staging.flat_sales f
         WHERE f.org_id = $1
         GROUP BY 1 HAVING count(DISTINCT trim(f.customer_city)) > 1)
     ORDER BY cu.name
     LIMIT 25`,
    [orgId],
  );
  const differences = flat.map((f) => {
    const n = normalized.find((r) => r.customer === f.customer);
    return `${f.customer} appears with ${String(f.cities_in_spreadsheet)} across ${String(f.rows)} spreadsheet rows (an update anomaly: the city was changed in some rows but not others). The customers table stores one city: ${n ? String(n.city) : "unknown"}, taken from the latest order.`;
  });
  return {
    title: "Customers listed in more than one city",
    flat: { columns: ["customer", "cities_in_spreadsheet", "rows"], rows: flat },
    normalized: { columns: ["customer", "city"], rows: normalized },
    differences: differences.length ? differences : ["No customer has more than one city in the spreadsheet."],
  };
}

async function productNames(query: Query, orgId: string) {
  const flat = await query(
    `SELECT name AS spelling_in_spreadsheet, count(*)::int AS rows
     FROM (${FLAT_PRODUCT_NAMES}) names
     WHERE lower(replace(name, ' ', '')) IN (
       SELECT lower(replace(name, ' ', '')) FROM (${FLAT_PRODUCT_NAMES}) n2
       GROUP BY 1 HAVING count(DISTINCT name) > 1)
     GROUP BY name
     ORDER BY lower(replace(name, ' ', '')), name
     LIMIT 25`,
    [orgId],
  );
  const normalized = await query(
    `SELECT p.sku, p.name AS product, c.name AS category
     FROM products p
     JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
     WHERE p.org_id = $1
       AND lower(replace(p.name, ' ', '')) IN (
         SELECT lower(replace(name, ' ', '')) FROM (${FLAT_PRODUCT_NAMES}) n3
         GROUP BY 1 HAVING count(DISTINCT name) > 1)
     ORDER BY p.sku
     LIMIT 25`,
    [orgId],
  );
  const spellings = flat.map((r) => `"${String(r.spelling_in_spreadsheet)}" (${String(r.rows)} rows)`).join(", ");
  return {
    title: "Products spelled more than one way",
    flat: { columns: ["spelling_in_spreadsheet", "rows"], rows: flat },
    normalized: { columns: ["sku", "product", "category"], rows: normalized },
    differences: flat.length
      ? [
          `The spreadsheet spells the same product ${flat.length} ways: ${spellings}. A report grouped by name would split its sales in two.`,
          `The products table has one row for it (${normalized.map((r) => `${String(r.sku)} ${String(r.product)}`).join(", ")}), and every order line points to it by product_id.`,
        ]
      : ["Every product has one spelling in the spreadsheet."],
  };
}

async function revenueByCity(query: Query, orgId: string) {
  const flat = await query<{ city: string; customers: number; revenue: number }>(
    `SELECT trim(f.customer_city) AS city,
            count(DISTINCT lower(trim(f.customer_email)))::int AS customers,
            round(sum(trim(f.quantity)::int * trim(f.unit_price)::numeric), 2)::float8 AS revenue
     FROM staging.flat_sales f
     WHERE f.org_id = $1 AND ${SINGLE_VALUE_ROW}
     GROUP BY 1
     ORDER BY 1`,
    [orgId],
  );
  const normalized = await query<{ city: string; customers: number; revenue: number }>(
    `SELECT cu.city,
            count(DISTINCT cu.customer_id)::int AS customers,
            round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
     FROM order_items i
     JOIN orders o     ON o.org_id = i.org_id AND o.order_id = i.order_id
     JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
     WHERE i.org_id = $1
     GROUP BY cu.city
     ORDER BY cu.city`,
    [orgId],
  );
  const differences: string[] = [];
  const cities = [...new Set([...flat.map((r) => r.city), ...normalized.map((r) => r.city)])].sort();
  for (const city of cities) {
    const f = flat.find((r) => r.city === city);
    const n = normalized.find((r) => r.city === city);
    if (f?.customers !== n?.customers || f?.revenue !== n?.revenue) {
      differences.push(
        `${city}: spreadsheet ${f?.customers ?? 0} customers, ${money(f?.revenue ?? 0)} revenue; normalized ${n?.customers ?? 0} customers, ${money(n?.revenue ?? 0)} revenue.`,
      );
    }
  }
  differences.push(
    "The spreadsheet counts a customer in every city typed on their rows, and it cannot add up rows with several products in one cell, so those sales are missing. The normalized design counts each customer once, in their one current city, and includes every order line.",
  );
  return {
    title: "Revenue per city",
    flat: { columns: ["city", "customers", "revenue"], rows: flat },
    normalized: { columns: ["city", "customers", "revenue"], rows: normalized },
    differences,
  };
}

async function totalRevenue(query: Query, orgId: string) {
  const [flat] = await query<{ rows: number; rows_that_add_up: number; rows_with_lists: number; revenue: number | null }>(
    `SELECT count(*)::int AS rows,
            count(*) FILTER (WHERE ${SINGLE_VALUE_ROW})::int AS rows_that_add_up,
            count(*) FILTER (WHERE NOT (${SINGLE_VALUE_ROW}))::int AS rows_with_lists,
            round(sum(trim(f.quantity)::int * trim(f.unit_price)::numeric) FILTER (WHERE ${SINGLE_VALUE_ROW}), 2)::float8 AS revenue
     FROM staging.flat_sales f
     WHERE f.org_id = $1`,
    [orgId],
  );
  const [normalized] = await query<{ orders: number; order_lines: number; revenue: number | null }>(
    `SELECT count(DISTINCT o.order_id)::int AS orders,
            count(*)::int AS order_lines,
            round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
     FROM order_items i
     JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
     WHERE i.org_id = $1`,
    [orgId],
  );
  const flatRevenue = flat?.revenue ?? 0;
  const normRevenue = normalized?.revenue ?? 0;
  return {
    title: "Total revenue",
    flat: { columns: ["rows", "rows_that_add_up", "rows_with_lists", "revenue"], rows: flat ? [flat] : [] },
    normalized: { columns: ["orders", "order_lines", "revenue"], rows: normalized ? [normalized] : [] },
    differences: [
      `Spreadsheet total: ${money(flatRevenue)} from ${flat?.rows_that_add_up ?? 0} rows; ${flat?.rows_with_lists ?? 0} rows hold several products in one cell and cannot be summed directly (a 1NF problem).`,
      `Normalized total: ${money(normRevenue)} from ${normalized?.order_lines ?? 0} order lines. Difference: ${money(Math.round((normRevenue - flatRevenue) * 100) / 100)}, the sales hidden in those cells.`,
    ],
  };
}

const RUNNERS: Record<ComparisonName, (query: Query, orgId: string) => Promise<Omit<Comparison, "comparison" | "anomalies">>> = {
  customer_cities: customerCities,
  product_names: productNames,
  revenue_by_city: revenueByCity,
  total_revenue: totalRevenue,
};

/** Runs one comparison, or returns null when this company has no flat spreadsheet to compare. */
export async function compareDesigns(query: Query, orgId: string, comparison: ComparisonName): Promise<Comparison | null> {
  const anomalies = await anomalySummary(query, orgId);
  if (anomalies.flatRows === 0) return null;
  const result = await RUNNERS[comparison](query, orgId);
  return { comparison, ...result, anomalies };
}
