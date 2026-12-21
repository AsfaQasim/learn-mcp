import { z } from "zod";
import { Rejection, type Query } from "./db";

/**
 * Products, suppliers and stock: the fixed queries behind the stock tools.
 *
 * Every query names the company itself ($1), and row-level security checks it again in Postgres.
 * The stock of a product is the sum of its movements (db/migrations/0001).
 */

export const PAGE_DEFAULT = 20;
export const PAGE_MAX = 50;
export const QUANTITY_MAX = 10_000;

export const SkuSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9][A-Z0-9-]{1,30}$/, "A SKU has 2 to 31 letters, digits and hyphens, for example TEA-001.");

export const StockRowSchema = z.object({
  sku: z.string(),
  product: z.string(),
  unit: z.string(),
  supplier: z.string(),
  inStock: z.number().int(),
  onOrder: z.number().int().describe("Units in purchase orders that were not delivered yet."),
  reorderPoint: z.number().int(),
  reorderQuantity: z.number().int(),
  low: z.boolean().describe("true when the stock is at or under the reorder point."),
  unitCost: z.number(),
  leadTimeDays: z.number().int(),
});
export type StockRow = z.infer<typeof StockRowSchema>;

export const StockPageSchema = z.object({
  currency: z.string(),
  total: z.number().int().describe("Products that match, on all pages."),
  low: z.number().int().describe("How many of them are low."),
  products: z.array(StockRowSchema),
  nextOffset: z.number().int().nullable().describe("Pass it as offset for the next page; null on the last page."),
});
export type StockPage = z.infer<typeof StockPageSchema>;

/** One row per product of company $1: its facts, its stock and what is on its way. */
const STOCK_CTE = `
  WITH moved AS (
    SELECT product_id, sum(quantity)::int AS units FROM stock_movements WHERE org_id = $1 GROUP BY product_id
  ), coming AS (
    SELECT l.product_id, sum(l.quantity)::int AS units
    FROM purchase_order_lines l JOIN purchase_orders o ON o.org_id = l.org_id AND o.po_id = l.po_id
    WHERE l.org_id = $1 AND o.status IN ('awaiting_approval', 'approved') GROUP BY l.product_id
  ), stock AS (
    SELECT p.product_id, p.sku, p.name AS product, p.unit, s.supplier_id, s.name AS supplier, s.lead_time_days,
           coalesce(m.units, 0) AS in_stock, coalesce(c.units, 0) AS on_order, p.reorder_point, p.reorder_quantity,
           coalesce(m.units, 0) <= p.reorder_point AS low, p.unit_cost
    FROM products p
    JOIN suppliers s ON s.org_id = p.org_id AND s.supplier_id = p.supplier_id
    LEFT JOIN moved m ON m.product_id = p.product_id
    LEFT JOIN coming c ON c.product_id = p.product_id
    WHERE p.org_id = $1
  )`;

const STOCK_SQL = `${STOCK_CTE}
  SELECT *, unit_cost::float8 AS cost, count(*) OVER ()::int AS total, (count(*) FILTER (WHERE low) OVER ())::int AS low_total
  FROM stock
  WHERE ($2::text IS NULL OR product ILIKE $2 OR sku ILIKE $2 OR supplier ILIKE $2) AND (NOT $3::boolean OR low)
  ORDER BY low DESC, (in_stock - reorder_point), sku LIMIT $4 OFFSET $5`;

interface StockDbRow {
  product_id: number;
  supplier_id: number;
  sku: string;
  product: string;
  unit: string;
  supplier: string;
  in_stock: number;
  on_order: number;
  reorder_point: number;
  reorder_quantity: number;
  low: boolean;
  cost: number;
  lead_time_days: number;
  total: number;
  low_total: number;
}
const stockRow = (r: StockDbRow): StockRow => ({
  sku: r.sku,
  product: r.product,
  unit: r.unit,
  supplier: r.supplier,
  inStock: r.in_stock,
  onOrder: r.on_order,
  reorderPoint: r.reorder_point,
  reorderQuantity: r.reorder_quantity,
  low: r.low,
  unitCost: r.cost,
  leadTimeDays: r.lead_time_days,
});

/** % and _ are wildcards in LIKE, so what the user typed is escaped first. */
const like = (text: string) => `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export async function stockPage(query: Query, orgId: string, filter: { search: string | null; lowOnly: boolean; limit: number; offset: number }): Promise<StockPage> {
  const rows = await query<StockDbRow>(STOCK_SQL, [orgId, filter.search === null ? null : like(filter.search), filter.lowOnly, filter.limit, filter.offset]);
  const total = rows[0]?.total ?? 0;
  const next = filter.offset + rows.length;
  return { currency: await currencyOf(query, orgId), total, low: rows[0]?.low_total ?? 0, products: rows.map(stockRow), nextOffset: rows.length > 0 && next < total ? next : null };
}

export async function currencyOf(query: Query, orgId: string): Promise<string> {
  const [row] = await query<{ currency: string }>("SELECT currency FROM company_settings WHERE org_id = $1", [orgId]);
  return row?.currency ?? "PKR";
}

// ------------------------------------------------------------------ suppliers

export const SupplierSchema = z.object({
  supplierId: z.number().int(),
  name: z.string(),
  email: z.string().nullable(),
  leadTimeDays: z.number().int(),
  terms: z.string().describe("Payment, delivery and return terms, as the company typed them."),
  products: z.number().int().describe("How many of the company's products it supplies."),
});
export type Supplier = z.infer<typeof SupplierSchema>;

const SUPPLIERS_SQL = `
  SELECT s.supplier_id AS "supplierId", s.name, s.email, s.lead_time_days AS "leadTimeDays", s.terms,
         (SELECT count(*)::int FROM products p WHERE p.org_id = $1 AND p.supplier_id = s.supplier_id) AS products
  FROM suppliers s WHERE s.org_id = $1 ORDER BY s.name LIMIT 100`;
export const listSuppliers = (query: Query, orgId: string) => query<Supplier>(SUPPLIERS_SQL, [orgId]);

/**
 * One writer at a time for a company's stock and numbers. Two people who sell the last box at the
 * same moment take turns here, so the second one sees that it is gone. It ends with the transaction.
 */
export const lockCompany = (query: Query, orgId: string) => query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`stock:${orgId}`]);

export interface NewSupplier {
  name: string;
  email: string | null;
  leadTimeDays: number;
  terms: string;
}
export async function addSupplier(query: Query, orgId: string, s: NewSupplier): Promise<Supplier> {
  await lockCompany(query, orgId);
  const [row] = await query<{ supplier_id: number }>(
    `INSERT INTO suppliers (org_id, supplier_id, name, email, lead_time_days, terms)
     VALUES ($1, (SELECT coalesce(max(supplier_id), 0) + 1 FROM suppliers WHERE org_id = $1), $2, $3, $4, $5)
     ON CONFLICT (org_id, name) DO NOTHING RETURNING supplier_id`,
    [orgId, s.name, s.email, s.leadTimeDays, s.terms],
  );
  if (!row) throw new Rejection(`Your company already has a supplier called ${JSON.stringify(s.name)}. Nothing was changed.`);
  return { supplierId: row.supplier_id, ...s, products: 0 };
}

// ------------------------------------------------------------------- products

export interface NewProduct {
  sku: string;
  name: string;
  unit: string;
  supplierId: number;
  unitCost: number;
  reorderPoint: number;
  reorderQuantity: number;
  openingStock: number;
}
export async function addProduct(query: Query, orgId: string, userId: string, p: NewProduct): Promise<StockRow> {
  await lockCompany(query, orgId);
  const [supplier] = await query("SELECT 1 FROM suppliers WHERE org_id = $1 AND supplier_id = $2", [orgId, p.supplierId]);
  if (!supplier) throw new Rejection(`There is no supplier ${p.supplierId} in your company. Use list_suppliers to find it, or add_supplier first. Nothing was changed.`);
  const [row] = await query<{ product_id: number }>(
    `INSERT INTO products (org_id, product_id, sku, name, unit, supplier_id, unit_cost, reorder_point, reorder_quantity)
     VALUES ($1, (SELECT coalesce(max(product_id), 0) + 1 FROM products WHERE org_id = $1), $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (org_id, sku) DO NOTHING RETURNING product_id`,
    [orgId, p.sku, p.name, p.unit, p.supplierId, p.unitCost, p.reorderPoint, p.reorderQuantity],
  );
  if (!row) throw new Rejection(`Your company already has a product with the SKU ${p.sku}. Nothing was changed.`);
  if (p.openingStock > 0) await insertMovement(query, orgId, userId, row.product_id, p.openingStock, "opening", "");
  const { productId: _p, supplierId: _s, ...added } = (await productBySku(query, orgId, p.sku))!;
  return added;
}

const PRODUCT_SQL = `${STOCK_CTE} SELECT *, unit_cost::float8 AS cost FROM stock WHERE sku = $2`;
export type Product = StockRow & { productId: number; supplierId: number };
export async function productBySku(query: Query, orgId: string, sku: string): Promise<Product | null> {
  const [row] = await query<StockDbRow>(PRODUCT_SQL, [orgId, sku]);
  return row ? { ...stockRow(row), productId: row.product_id, supplierId: row.supplier_id } : null;
}
/** The same without the internal IDs, which no tool takes or shows. */
export async function stockRowOf(query: Query, orgId: string, sku: string): Promise<StockRow | null> {
  const product = await productBySku(query, orgId, sku);
  if (!product) return null;
  const { productId: _p, supplierId: _s, ...row } = product;
  return row;
}

// ------------------------------------------------------------------ movements

/** What a person may book. "delivery" comes from receive_delivery only, "opening" from add_product. */
export const MOVEMENT_KINDS = ["sale", "damage", "return", "count"] as const;
export type MovementKind = (typeof MOVEMENT_KINDS)[number];

export const MovementSchema = z.object({
  at: z.string(),
  kind: z.string(),
  quantity: z.number().int().describe("Negative when stock left."),
  note: z.string(),
  orderNo: z.string().nullable(),
});
export type Movement = z.infer<typeof MovementSchema>;

const insertMovement = (query: Query, orgId: string, userId: string, productId: number, quantity: number, kind: string, note: string, poId: number | null = null) =>
  query("INSERT INTO stock_movements (org_id, product_id, quantity, kind, note, po_id, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)", [orgId, productId, quantity, kind, note, poId, userId]);
export const bookDelivery = (query: Query, orgId: string, userId: string, productId: number, quantity: number, poId: number) =>
  insertMovement(query, orgId, userId, productId, quantity, "delivery", "", poId);

const MOVEMENTS_SQL = `
  SELECT to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at, m.kind, m.quantity, m.note,
         'PO-' || to_char(m.po_id, 'FM999990000') AS "orderNo"
  FROM stock_movements m JOIN products p ON p.org_id = m.org_id AND p.product_id = m.product_id
  WHERE m.org_id = $1 AND p.sku = $2 ORDER BY m.movement_id DESC LIMIT 10`;
export const lastMovements = (query: Query, orgId: string, sku: string) => query<Movement>(MOVEMENTS_SQL, [orgId, sku]);

/**
 * Books one change of stock. For "count", `quantity` is what was counted, and the difference is
 * booked; otherwise it is how many units moved. The stock never goes below zero.
 */
export async function recordMovement(
  query: Query,
  orgId: string,
  userId: string,
  move: { sku: string; kind: MovementKind; quantity: number; note: string },
): Promise<{ before: number; product: StockRow }> {
  await lockCompany(query, orgId);
  const product = await productBySku(query, orgId, move.sku);
  if (!product) throw new Rejection(`There is no product ${move.sku} in your company. Use show_stock to find the right SKU. Nothing was changed.`);
  if (move.kind !== "count" && move.quantity < 1) throw new Rejection("quantity must be at least 1. Nothing was changed.");
  const change = move.kind === "count" ? move.quantity - product.inStock : move.kind === "return" ? move.quantity : -move.quantity;
  if (product.inStock + change < 0) {
    throw new Rejection(`${move.sku} has ${product.inStock} ${product.unit} in stock, so ${move.quantity} cannot leave. Nothing was changed. If the shelf says otherwise, book a count first.`);
  }
  // A count that agrees with the books needs no row.
  if (change !== 0) await insertMovement(query, orgId, userId, product.productId, change, move.kind, move.note);
  return { before: product.inStock, product: (await stockRowOf(query, orgId, move.sku))! };
}

// ------------------------------------------------------------------ dashboard

export const SECTIONS = ["key_figures", "low_stock", "value_by_supplier", "open_orders", "recent_movements"] as const;
export type SectionId = (typeof SECTIONS)[number];

const Base = { id: z.enum(SECTIONS), title: z.string(), note: z.string().nullable() };
const CellSchema = z.union([z.string(), z.number(), z.null()]);
type CellRow = Record<string, string | number | null>;
export const PartSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("kpis"), ...Base, cards: z.array(z.object({ label: z.string(), value: z.number(), unit: z.string() })) }),
  z.object({ kind: z.literal("chart"), ...Base, unit: z.string(), rows: z.array(z.object({ key: z.string(), label: z.string(), value: z.number() })) }),
  z.object({ kind: z.literal("table"), ...Base, columns: z.array(z.object({ key: z.string(), label: z.string(), numeric: z.boolean() })), rows: z.array(z.record(z.string(), CellSchema)) }),
]);
export type Part = z.infer<typeof PartSchema>;
export const DashboardSchema = z.object({ sections: z.array(PartSchema) });

const FIGURES_SQL = `${STOCK_CTE}
  SELECT count(*)::int AS products, count(*) FILTER (WHERE low)::int AS low, count(*) FILTER (WHERE in_stock = 0)::int AS out,
         coalesce(sum(in_stock * unit_cost), 0)::float8 AS value FROM stock`;
const VALUE_SQL = `${STOCK_CTE}
  SELECT supplier_id::text AS key, supplier AS label, sum(in_stock * unit_cost)::float8 AS value FROM stock GROUP BY supplier_id, supplier ORDER BY value DESC, label LIMIT 12`;
const RECENT_SQL = `
  SELECT to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS at, p.sku, p.name AS product, m.kind, m.quantity, m.note
  FROM stock_movements m JOIN products p ON p.org_id = m.org_id AND p.product_id = m.product_id
  WHERE m.org_id = $1 ORDER BY m.movement_id DESC LIMIT 12`;

const text = (key: string, label: string) => ({ key, label, numeric: false });
const number = (key: string, label: string) => ({ key, label, numeric: true });

/** One part of the dashboard. `openOrders` comes from orders.ts, which builds on this file. */
async function part(query: Query, orgId: string, id: SectionId, currency: string, openOrders: () => Promise<CellRow[]>): Promise<Part> {
  switch (id) {
    case "key_figures": {
      const [f] = await query<{ products: number; low: number; out: number; value: number }>(FIGURES_SQL, [orgId]);
      const cards = [
        { label: "Stock value", value: f!.value, unit: currency },
        { label: "Products", value: f!.products, unit: "" },
        { label: "Low", value: f!.low, unit: "" },
        { label: "Out of stock", value: f!.out, unit: "" },
      ];
      return { id, kind: "kpis", title: "Stock today", note: "The value is the stock at today's supplier prices.", cards };
    }
    case "low_stock": {
      const page = await stockPage(query, orgId, { search: null, lowOnly: true, limit: 12, offset: 0 });
      const note = page.total === 0 ? "Nothing is at or under its reorder point." : page.total > 12 ? `The first 12 of ${page.total}. show_stock has the rest.` : null;
      const rows = page.products.map(({ sku, product, inStock, reorderPoint, onOrder }) => ({ sku, product, inStock, reorderPoint, onOrder }));
      return { id, kind: "table", title: "Low stock", note, columns: [text("sku", "SKU"), text("product", "Product"), number("inStock", "In stock"), number("reorderPoint", "Reorder at"), number("onOrder", "On order")], rows };
    }
    case "value_by_supplier": {
      const rows = await query<{ key: string; label: string; value: number }>(VALUE_SQL, [orgId]);
      return { id, kind: "chart", title: "Stock value by supplier", note: rows.length === 0 ? "No products yet." : null, unit: currency, rows };
    }
    case "open_orders": {
      const rows = await openOrders();
      return {
        id, kind: "table", title: "Open purchase orders", note: rows.length === 0 ? "No order is waiting." : `Totals are in ${currency}.`,
        columns: [text("orderNo", "Order"), text("supplier", "Supplier"), text("status", "Status"), number("total", "Total"), text("expected", "Expected")], rows,
      };
    }
    case "recent_movements": {
      const rows = await query<CellRow>(RECENT_SQL, [orgId]);
      return {
        id, kind: "table", title: "Latest stock movements", note: rows.length === 0 ? "Nothing has moved yet." : "Times are UTC.",
        columns: [text("at", "When"), text("product", "Product"), text("kind", "What"), number("quantity", "Units"), text("note", "Note")], rows,
      };
    }
  }
}

/** The parts, in the order the model asked for, all from one snapshot of one transaction. */
export async function dashboard(query: Query, orgId: string, sections: readonly SectionId[], openOrders: () => Promise<CellRow[]>): Promise<Part[]> {
  const currency = await currencyOf(query, orgId);
  const parts: Part[] = [];
  for (const id of sections) parts.push(await part(query, orgId, id, currency, openOrders));
  return parts;
}
