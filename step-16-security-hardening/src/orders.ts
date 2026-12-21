import { z } from "zod";
import { Rejection, type Query } from "./db";

/**
 * The step 6 order tools' queries: list_orders, get_sales_summary and create_order.
 *
 * As in questions.ts, every query is fixed text written here; the model's values travel as
 * parameters, and the company ($1) comes from the verified token. Every table in every query
 * is still filtered by org_id even though row-level security also filters it: the policy is
 * the second guard, not an excuse to drop the first (and test/query-check.spec.ts fails any
 * query that leaves org_id out).
 */

// ---------------------------------------------------------------- list_orders

export const PAGE_MAX = 50;
export const PAGE_DEFAULT = 20;

/** The position after the last row of a page: keyset pagination on (order_date, order_id). */
const CursorSchema = z.object({ d: z.iso.date(), id: z.number().int().positive() }).strict();
type Cursor = z.infer<typeof CursorSchema>;

// Cursors are opaque to the model: base64url JSON. They hold no company: the company always
// comes from the token, so a cursor pasted into another company's session only positions a
// page inside that company's own rows.
export function encodeCursor(cursor: Cursor): string {
  return btoa(JSON.stringify(cursor)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Returns null for anything that is not a cursor this server made. */
export function decodeCursor(raw: string): Cursor | null {
  try {
    const json = atob(raw.replace(/-/g, "+").replace(/_/g, "/"));
    const parsed = CursorSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export interface OrderFilters {
  from: string | null;
  to: string | null;
  customerId: number | null;
  sku: string | null;
}

export interface OrderRow {
  orderNo: string;
  orderDate: string;
  customerId: number;
  customer: string;
  city: string;
  lines: number;
  units: number;
  total: number;
}

export interface OrderPage {
  orders: OrderRow[];
  /** Pass back as `cursor` for the next page; null on the last page. */
  nextCursor: string | null;
  /** Totals over EVERY order matching the filters, not only this page. */
  matching: { orders: number; revenue: number };
}

// The filters shared by the page query and the totals query ($2 to $5).
const ORDER_FILTERS = `
  o.org_id = $1
  AND ($2::date IS NULL OR o.order_date >= $2::date)
  AND ($3::date IS NULL OR o.order_date <= $3::date)
  AND ($4::int  IS NULL OR o.customer_id = $4::int)
  AND ($5::text IS NULL OR EXISTS (
        SELECT 1 FROM order_items f
        JOIN products fp ON fp.org_id = f.org_id AND fp.product_id = f.product_id
        WHERE f.org_id = o.org_id AND f.order_id = o.order_id AND fp.sku = $5::text))`;

export const LIST_ORDERS_SQL = `
  SELECT o.order_id, o.order_no, to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
         c.customer_id, c.name AS customer, c.city,
         count(*)::int AS lines, sum(i.quantity)::int AS units,
         round(sum(i.quantity * i.unit_price), 2)::float8 AS total
  FROM orders o
  JOIN customers c   ON c.org_id = o.org_id AND c.customer_id = o.customer_id
  JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
  WHERE ${ORDER_FILTERS}
    AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::int))
  GROUP BY o.order_id, o.order_no, o.order_date, c.customer_id, c.name, c.city
  ORDER BY o.order_date DESC, o.order_id DESC
  LIMIT $8`;

export const ORDER_TOTALS_SQL = `
  SELECT count(DISTINCT o.order_id)::int AS orders,
         coalesce(round(sum(i.quantity * i.unit_price), 2), 0)::float8 AS revenue
  FROM orders o
  JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
  WHERE ${ORDER_FILTERS}`;

interface ListRow {
  order_id: number;
  order_no: string;
  order_date: string;
  customer_id: number;
  customer: string;
  city: string;
  lines: number;
  units: number;
  total: number;
}

export async function listOrders(
  query: Query,
  orgId: string,
  filters: OrderFilters,
  page: { cursor: Cursor | null; limit: number },
): Promise<OrderPage> {
  const filterParams = [orgId, filters.from, filters.to, filters.customerId, filters.sku];
  // One extra row tells us whether another page exists, without a second count.
  const rows = await query<ListRow>(LIST_ORDERS_SQL, [
    ...filterParams,
    page.cursor?.d ?? null,
    page.cursor?.id ?? null,
    page.limit + 1,
  ]);
  const [totals] = await query<{ orders: number; revenue: number }>(ORDER_TOTALS_SQL, filterParams);
  const shown = rows.slice(0, page.limit);
  const last = shown.at(-1);
  return {
    orders: shown.map((r) => ({
      orderNo: r.order_no,
      orderDate: r.order_date,
      customerId: r.customer_id,
      customer: r.customer,
      city: r.city,
      lines: r.lines,
      units: r.units,
      total: r.total,
    })),
    nextCursor: rows.length > page.limit && last ? encodeCursor({ d: last.order_date, id: last.order_id }) : null,
    matching: totals ?? { orders: 0, revenue: 0 },
  };
}

// ---------------------------------------------------------- get_sales_summary

export const GROUPINGS = ["month", "product", "customer"] as const;
export type Grouping = (typeof GROUPINGS)[number];
export const SUMMARY_MAX = 36;
export const SUMMARY_DEFAULT = 12;

export interface SummaryRow {
  key: string;
  label: string;
  orders: number;
  units: number;
  revenue: number;
}

export interface SalesSummary {
  groupBy: Grouping;
  from: string | null;
  to: string | null;
  rows: SummaryRow[];
  /** How many groups exist in the window; more than rows.length when limit cut the list. */
  groups: number;
  totals: { orders: number; units: number; revenue: number };
}

const IN_WINDOW = "($2::date IS NULL OR o.order_date >= $2::date) AND ($3::date IS NULL OR o.order_date <= $3::date)";

// The key and label of each grouping, and how its rows are ordered. Fixed text: the model
// picks one of three names, it never sends SQL.
const GROUP_SQL: Record<Grouping, { key: string; label: string; joins: string; order: string }> = {
  month: {
    key: "to_char(date_trunc('month', o.order_date), 'YYYY-MM')",
    label: "to_char(date_trunc('month', o.order_date), 'Mon YYYY')",
    joins: "",
    // The most recent months; reversed into calendar order below.
    order: "key DESC",
  },
  product: {
    key: "p.sku",
    label: "p.name",
    joins: "JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id",
    order: "revenue DESC, key",
  },
  customer: {
    key: "c.customer_id::text",
    label: "c.name || ' (' || c.city || ')'",
    joins: "JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id",
    order: "revenue DESC, key",
  },
};

export function summarySql(groupBy: Grouping): string {
  const g = GROUP_SQL[groupBy];
  return `
    WITH grouped AS (
      SELECT ${g.key} AS key, ${g.label} AS label,
             count(DISTINCT o.order_id)::int AS orders,
             sum(i.quantity)::int AS units,
             round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
      FROM order_items i
      JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
      ${g.joins}
      WHERE i.org_id = $1 AND ${IN_WINDOW}
      GROUP BY 1, 2
    )
    SELECT key, label, orders, units, revenue, count(*) OVER ()::int AS groups
    FROM grouped
    ORDER BY ${g.order}
    LIMIT $4`;
}

export const SUMMARY_TOTALS_SQL = `
  SELECT count(DISTINCT o.order_id)::int AS orders,
         coalesce(sum(i.quantity), 0)::int AS units,
         coalesce(round(sum(i.quantity * i.unit_price), 2), 0)::float8 AS revenue
  FROM order_items i
  JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
  WHERE i.org_id = $1 AND ${IN_WINDOW}`;

export async function salesSummary(
  query: Query,
  orgId: string,
  groupBy: Grouping,
  input: { from: string | null; to: string | null; limit: number },
): Promise<SalesSummary> {
  const rows = await query<SummaryRow & { groups: number }>(summarySql(groupBy), [orgId, input.from, input.to, input.limit]);
  const [totals] = await query<SalesSummary["totals"]>(SUMMARY_TOTALS_SQL, [orgId, input.from, input.to]);
  const clean = rows.map(({ groups: _groups, ...row }) => row);
  return {
    groupBy,
    from: input.from,
    to: input.to,
    rows: groupBy === "month" ? clean.reverse() : clean,
    groups: rows[0]?.groups ?? 0,
    totals: totals ?? { orders: 0, units: 0, revenue: 0 },
  };
}

// --------------------------------------------------------------- create_order

export const ITEMS_MAX = 20;
export const QUANTITY_MAX = 1000;

export interface NewOrderItem {
  sku: string;
  quantity: number;
}

export interface CreatedOrder {
  orderNo: string;
  orderDate: string;
  customerId: number;
  customer: string;
  items: { lineNo: number; sku: string; product: string; quantity: number; unitPrice: number; lineTotal: number }[];
  total: number;
}

export const FIND_CUSTOMER_SQL = "SELECT customer_id, name FROM customers WHERE org_id = $1 AND customer_id = $2";
export const FIND_PRODUCTS_SQL =
  "SELECT product_id, sku, name, list_price::float8 AS list_price FROM products WHERE org_id = $1 AND sku = ANY($2::text[])";
// One writer per company at a time, so two concurrent orders never pick the same number.
// The lock ends with the transaction.
export const LOCK_ORDERS_SQL = "SELECT pg_advisory_xact_lock(hashtextextended('stockroom:orders:' || $1, 0))";
export const NEXT_ORDER_SQL = `
  SELECT coalesce(max(order_id), 0)::int + 1 AS order_id,
         coalesce(max(substring(order_no FROM 4)::int), 0) + 1 AS order_number
  FROM orders WHERE org_id = $1`;
export const INSERT_ORDER_SQL = `
  INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date)
  VALUES ($1, $2, $3, $4, (now() AT TIME ZONE 'Asia/Karachi')::date)
  RETURNING to_char(order_date, 'YYYY-MM-DD') AS order_date`;
// The unit price is copied from today's list price INSIDE the database, in the same
// statement, so the order keeps the price it was sold at even if the catalog changes later
// (the step 5 design: order_items.unit_price is history, not a duplicate).
export const INSERT_ITEMS_SQL = `
  INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
  SELECT $1, $2, x.line_no, x.product_id, x.quantity, p.list_price
  FROM unnest($3::int[], $4::int[], $5::int[]) AS x(line_no, product_id, quantity)
  JOIN products p ON p.org_id = $1 AND p.product_id = x.product_id
  RETURNING line_no, product_id, quantity, unit_price::float8 AS unit_price`;

/** The customer and products of an order, from the caller's company only. Throws Rejection like createOrder. */
async function findOrderParts(query: Query, orgId: string, customerId: number, items: NewOrderItem[]) {
  const [customer] = await query<{ customer_id: number; name: string }>(FIND_CUSTOMER_SQL, [orgId, customerId]);
  if (!customer) {
    throw new Rejection(`Customer ${customerId} was not found in your company. Use list_orders to see your customers' IDs.`);
  }

  const skus = items.map((i) => i.sku);
  const products = await query<{ product_id: number; sku: string; name: string; list_price: number }>(FIND_PRODUCTS_SQL, [orgId, skus]);
  const bySku = new Map(products.map((p) => [p.sku, p]));
  const missing = skus.filter((s) => !bySku.has(s));
  if (missing.length > 0) {
    throw new Rejection(
      `Product${missing.length === 1 ? "" : "s"} ${missing.join(", ")} ${missing.length === 1 ? "was" : "were"} not found in your company. ` +
        "Use get_sales_summary with group_by product to see your SKUs.",
    );
  }
  return { customer, products, bySku };
}

/** Step 16: what an order WOULD be, read the way createOrder reads it, to show before asking. */
export interface OrderPreview {
  customer: string;
  lines: { sku: string; product: string; quantity: number; unitPrice: number }[];
  total: number;
}

export async function previewOrder(query: Query, orgId: string, customerId: number, items: NewOrderItem[]): Promise<OrderPreview> {
  const { customer, bySku } = await findOrderParts(query, orgId, customerId, items);
  const lines = items.map((i) => {
    const p = bySku.get(i.sku)!;
    return { sku: p.sku, product: p.name, quantity: i.quantity, unitPrice: p.list_price };
  });
  // The same rounding as createOrder below, so a confirmed total and a saved one compare exactly.
  const totals = lines.map((l) => Math.round(l.quantity * l.unitPrice * 100) / 100);
  return { customer: customer.name, lines, total: Math.round(totals.reduce((sum, t) => sum + t * 100, 0)) / 100 };
}

/** Step 16: what the person saw and said yes to. The saved order must hold to it. */
export interface ConfirmedOrder {
  total: number;
  /** For submit_draft: the draft and its version that the person saw. */
  draft?: { id: string; version: number };
}

/** Throws (and so rolls the order back) when a price changed between the yes and the save. */
export function asConfirmed(order: CreatedOrder, seen: ConfirmedOrder): CreatedOrder {
  if (order.total !== seen.total) {
    throw new Rejection(`A price changed after the order was confirmed: the total would be PKR ${order.total}, not PKR ${seen.total}. Ask the user to confirm the new total.`);
  }
  return order;
}

/**
 * Inserts one order and all its lines. Must run inside forTenant(..., "write"): the header
 * and the lines commit together or not at all.
 *
 * A customer or product that is not in the caller's company gets the SAME "not found"
 * whether it exists for another company or not at all (book lesson 19.10): the message
 * names only what the caller sent, and with row-level security the query could not tell
 * the two apart anyway.
 */
export async function createOrder(query: Query, orgId: string, customerId: number, items: NewOrderItem[]): Promise<CreatedOrder> {
  await query(LOCK_ORDERS_SQL, [orgId]);

  const { customer, products, bySku } = await findOrderParts(query, orgId, customerId, items);

  const [next] = await query<{ order_id: number; order_number: number }>(NEXT_ORDER_SQL, [orgId]);
  if (!next) throw new Error("next order number query returned no row");
  const orderNo = `SO-${next.order_number}`;
  const [header] = await query<{ order_date: string }>(INSERT_ORDER_SQL, [orgId, next.order_id, orderNo, customer.customer_id]);

  const lineNos = items.map((_, index) => index + 1);
  const productIds = items.map((i) => bySku.get(i.sku)!.product_id);
  const quantities = items.map((i) => i.quantity);
  const inserted = await query<{ line_no: number; product_id: number; quantity: number; unit_price: number }>(INSERT_ITEMS_SQL, [
    orgId,
    next.order_id,
    lineNos,
    productIds,
    quantities,
  ]);
  if (inserted.length !== items.length) {
    // Never commit an order with missing lines: throwing here rolls the whole order back.
    throw new Error(`expected ${items.length} order lines, inserted ${inserted.length}`);
  }

  const byId = new Map(products.map((p) => [p.product_id, p]));
  const lines = inserted
    .sort((a, b) => a.line_no - b.line_no)
    .map((l) => {
      const product = byId.get(l.product_id)!;
      return {
        lineNo: l.line_no,
        sku: product.sku,
        product: product.name,
        quantity: l.quantity,
        unitPrice: l.unit_price,
        lineTotal: Math.round(l.quantity * l.unit_price * 100) / 100,
      };
    });
  return {
    orderNo,
    orderDate: header?.order_date ?? "",
    customerId: customer.customer_id,
    customer: customer.name,
    items: lines,
    total: Math.round(lines.reduce((sum, l) => sum + l.lineTotal * 100, 0)) / 100,
  };
}
