import { z } from "zod";
import type { Query } from "./db";

/**
 * The ten business questions answer_business_question can answer.
 *
 * Each one is a FIXED query written and reviewed here. The model only picks a
 * question by name and may pass a date window and a row limit; those values
 * travel as query parameters ($2, $3, $4), never inside the SQL text. The
 * company ($1) always comes from the verified token, never from the model.
 *
 * Every join also matches org_id, and every table is filtered by org_id, so a
 * query can only ever read the caller's own company.
 *
 * Revenue is quantity x unit_price from order_items: the price paid at the
 * time of sale, not today's catalog price.
 */

export const QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "repeat_customers",
  "inactive_customers",
  "products_never_sold",
  "price_changes",
] as const;

export type QuestionName = (typeof QUESTIONS)[number];

export const QuestionSchema = z
  .enum(QUESTIONS)
  .describe(
    "Which question to answer. monthly_revenue: revenue and order count per month. " +
      "top_products: products with the most revenue. best_customers: customers who spent the most. " +
      "revenue_by_category: revenue per product category. revenue_by_city: revenue per customer city. " +
      "average_order_value: average order total per month, plus the overall average. " +
      "repeat_customers: customers with two or more orders. " +
      "inactive_customers: customers who ordered before the window but not during it (default window: the last 90 days). " +
      "products_never_sold: catalog products with no sales in the window (or ever, with no window). " +
      "price_changes: products sold at a price different from today's list price.",
  );

export const LIMIT_MAX = 25;
export const LIMIT_DEFAULT = 10;

export interface QuestionInput {
  /** Inclusive start date, YYYY-MM-DD, or null for no lower bound. */
  from: string | null;
  /** Inclusive end date, YYYY-MM-DD, or null for no upper bound. */
  to: string | null;
  limit: number;
}

export type Cell = string | number | null;
export type Row = Record<string, Cell>;

interface QuestionSpec {
  title: string;
  columns: string[];
  /** Whether `limit` applies (monthly questions always return every month in the window). */
  usesLimit: boolean;
  run: (query: Query, orgId: string, input: QuestionInput) => Promise<Row[]>;
}

// The date window, shared by most questions. NULL means "no bound".
const IN_WINDOW = "($2::date IS NULL OR o.order_date >= $2::date) AND ($3::date IS NULL OR o.order_date <= $3::date)";

// order_items joined to its order, both filtered by company.
const ITEMS_WITH_ORDERS = `
  FROM order_items i
  JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id`;

export const QUESTION_SPECS: Record<QuestionName, QuestionSpec> = {
  monthly_revenue: {
    title: "Revenue per month",
    columns: ["month", "orders", "revenue"],
    usesLimit: false,
    run: (query, orgId, { from, to }) =>
      query(
        `SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
                count(DISTINCT o.order_id)::int AS orders,
                round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
         ${ITEMS_WITH_ORDERS}
         WHERE i.org_id = $1 AND ${IN_WINDOW}
         GROUP BY 1
         ORDER BY 1`,
        [orgId, from, to],
      ),
  },

  top_products: {
    title: "Top products by revenue",
    columns: ["sku", "product", "category", "units", "revenue"],
    usesLimit: true,
    run: (query, orgId, { from, to, limit }) =>
      query(
        `SELECT p.sku, p.name AS product, c.name AS category,
                sum(i.quantity)::int AS units,
                round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
         ${ITEMS_WITH_ORDERS}
         JOIN products p   ON p.org_id = i.org_id AND p.product_id = i.product_id
         JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
         WHERE i.org_id = $1 AND ${IN_WINDOW}
         GROUP BY p.product_id, p.sku, p.name, c.name
         ORDER BY revenue DESC, p.sku
         LIMIT $4`,
        [orgId, from, to, limit],
      ),
  },

  best_customers: {
    title: "Best customers by revenue",
    columns: ["customer", "city", "orders", "revenue"],
    usesLimit: true,
    run: (query, orgId, { from, to, limit }) =>
      query(
        `SELECT cu.name AS customer, cu.city,
                count(DISTINCT o.order_id)::int AS orders,
                round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
         ${ITEMS_WITH_ORDERS}
         JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
         WHERE i.org_id = $1 AND ${IN_WINDOW}
         GROUP BY cu.customer_id, cu.name, cu.city
         ORDER BY revenue DESC, cu.name
         LIMIT $4`,
        [orgId, from, to, limit],
      ),
  },

  revenue_by_category: {
    title: "Revenue per product category",
    columns: ["category", "products_sold", "units", "revenue"],
    usesLimit: true,
    run: (query, orgId, { from, to, limit }) =>
      query(
        `SELECT c.name AS category,
                count(DISTINCT p.product_id)::int AS products_sold,
                sum(i.quantity)::int AS units,
                round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
         ${ITEMS_WITH_ORDERS}
         JOIN products p   ON p.org_id = i.org_id AND p.product_id = i.product_id
         JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
         WHERE i.org_id = $1 AND ${IN_WINDOW}
         GROUP BY c.category_id, c.name
         ORDER BY revenue DESC, c.name
         LIMIT $4`,
        [orgId, from, to, limit],
      ),
  },

  revenue_by_city: {
    title: "Revenue per customer city",
    columns: ["city", "customers", "orders", "revenue"],
    usesLimit: true,
    run: (query, orgId, { from, to, limit }) =>
      query(
        `SELECT cu.city,
                count(DISTINCT cu.customer_id)::int AS customers,
                count(DISTINCT o.order_id)::int AS orders,
                round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
         ${ITEMS_WITH_ORDERS}
         JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
         WHERE i.org_id = $1 AND ${IN_WINDOW}
         GROUP BY cu.city
         ORDER BY revenue DESC, cu.city
         LIMIT $4`,
        [orgId, from, to, limit],
      ),
  },

  average_order_value: {
    title: "Average order value per month",
    columns: ["month", "orders", "average_order_value", "smallest_order", "largest_order"],
    usesLimit: false,
    run: (query, orgId, { from, to }) =>
      query(
        // GROUPING SETS adds one extra row for the whole window, labelled "all".
        `WITH order_totals AS (
           SELECT o.order_id, o.order_date, sum(i.quantity * i.unit_price) AS total
           ${ITEMS_WITH_ORDERS}
           WHERE i.org_id = $1 AND ${IN_WINDOW}
           GROUP BY o.order_id, o.order_date
         )
         SELECT COALESCE(to_char(date_trunc('month', order_date), 'YYYY-MM'), 'all') AS month,
                count(*)::int AS orders,
                round(avg(total), 2)::float8 AS average_order_value,
                round(min(total), 2)::float8 AS smallest_order,
                round(max(total), 2)::float8 AS largest_order
         FROM order_totals
         GROUP BY GROUPING SETS ((date_trunc('month', order_date)), ())
         -- Without this, a company with no orders would still get an empty "all" row.
         HAVING count(*) > 0
         ORDER BY date_trunc('month', order_date) NULLS LAST`,
        [orgId, from, to],
      ),
  },

  repeat_customers: {
    title: "Repeat customers (two or more orders)",
    columns: ["customer", "city", "orders", "first_order", "last_order", "revenue"],
    usesLimit: true,
    run: (query, orgId, { from, to, limit }) =>
      query(
        `SELECT cu.name AS customer, cu.city,
                count(DISTINCT o.order_id)::int AS orders,
                to_char(min(o.order_date), 'YYYY-MM-DD') AS first_order,
                to_char(max(o.order_date), 'YYYY-MM-DD') AS last_order,
                round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
         ${ITEMS_WITH_ORDERS}
         JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
         WHERE i.org_id = $1 AND ${IN_WINDOW}
         GROUP BY cu.customer_id, cu.name, cu.city
         HAVING count(DISTINCT o.order_id) >= 2
         ORDER BY orders DESC, revenue DESC, cu.name
         LIMIT $4`,
        [orgId, from, to, limit],
      ),
  },

  inactive_customers: {
    title: "Inactive customers (ordered before the window, not during it)",
    columns: ["customer", "city", "last_order", "lifetime_orders", "lifetime_revenue"],
    usesLimit: true,
    run: (query, orgId, { from, to, limit }) =>
      query(
        // The window defaults to the 90 days up to today. "Lifetime" means
        // everything before the window starts.
        `WITH win AS (
           SELECT COALESCE($2::date, COALESCE($3::date, CURRENT_DATE) - 90) AS start_date,
                  COALESCE($3::date, CURRENT_DATE) AS end_date
         )
         SELECT cu.name AS customer, cu.city,
                to_char(max(o.order_date), 'YYYY-MM-DD') AS last_order,
                count(DISTINCT o.order_id)::int AS lifetime_orders,
                round(sum(i.quantity * i.unit_price), 2)::float8 AS lifetime_revenue
         FROM win, customers cu
         JOIN orders o      ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
         JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
         WHERE cu.org_id = $1
           AND o.order_date < win.start_date
           AND NOT EXISTS (
             SELECT 1 FROM orders recent
             WHERE recent.org_id = cu.org_id AND recent.customer_id = cu.customer_id
               AND recent.order_date BETWEEN win.start_date AND win.end_date
           )
         GROUP BY cu.customer_id, cu.name, cu.city
         ORDER BY max(o.order_date), cu.name
         LIMIT $4`,
        [orgId, from, to, limit],
      ),
  },

  products_never_sold: {
    title: "Products with no sales",
    columns: ["sku", "product", "category", "list_price"],
    usesLimit: true,
    run: (query, orgId, { from, to, limit }) =>
      query(
        `SELECT p.sku, p.name AS product, c.name AS category, p.list_price::float8 AS list_price
         FROM products p
         JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
         WHERE p.org_id = $1
           AND NOT EXISTS (
             SELECT 1 ${ITEMS_WITH_ORDERS}
             WHERE i.org_id = p.org_id AND i.product_id = p.product_id AND ${IN_WINDOW}
           )
         ORDER BY p.sku
         LIMIT $4`,
        [orgId, from, to, limit],
      ),
  },

  price_changes: {
    title: "Products sold at a price different from today's list price",
    columns: ["sku", "product", "list_price", "lowest_sale_price", "highest_sale_price", "lines_at_other_prices", "last_sale_at_other_price"],
    usesLimit: true,
    run: (query, orgId, { from, to, limit }) =>
      query(
        `SELECT p.sku, p.name AS product, p.list_price::float8 AS list_price,
                min(i.unit_price)::float8 AS lowest_sale_price,
                max(i.unit_price)::float8 AS highest_sale_price,
                count(*) FILTER (WHERE i.unit_price <> p.list_price)::int AS lines_at_other_prices,
                to_char(max(o.order_date) FILTER (WHERE i.unit_price <> p.list_price), 'YYYY-MM-DD') AS last_sale_at_other_price
         ${ITEMS_WITH_ORDERS}
         JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
         WHERE i.org_id = $1 AND ${IN_WINDOW}
         GROUP BY p.product_id, p.sku, p.name, p.list_price
         HAVING count(*) FILTER (WHERE i.unit_price <> p.list_price) > 0
         ORDER BY p.sku
         LIMIT $4`,
        [orgId, from, to, limit],
      ),
  },
};

export interface Answer {
  question: QuestionName;
  title: string;
  from: string | null;
  to: string | null;
  columns: string[];
  rows: Row[];
  rowCount: number;
  /** True when more rows may exist than `limit` allowed. */
  limited: boolean;
}

export async function answerQuestion(query: Query, orgId: string, question: QuestionName, input: QuestionInput): Promise<Answer> {
  const spec = QUESTION_SPECS[question];
  const rows = await spec.run(query, orgId, input);
  return {
    question,
    title: spec.title,
    from: input.from,
    to: input.to,
    columns: spec.columns,
    rows,
    rowCount: rows.length,
    limited: spec.usesLimit && rows.length === input.limit,
  };
}
