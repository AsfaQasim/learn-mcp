import { z } from "zod";
import { Rejection, type Query } from "./db";
import { bookDelivery, currencyOf, lockCompany, productBySku, QUANTITY_MAX, type StockRow } from "./inventory";

/**
 * Purchase orders. Staff create them, a manager approves or cancels, staff book the delivery:
 *
 *   awaiting_approval -> approved -> received
 *   awaiting_approval or approved -> cancelled
 *
 * Every step checks the order's state in the same transaction as the change, behind the company's
 * lock, so two people cannot approve and cancel, or receive twice, at the same moment.
 */

export const LINES_MAX = 30;
export const STATUSES = ["awaiting_approval", "approved", "received", "cancelled"] as const;
export type Status = (typeof STATUSES)[number];

export const OrderSchema = z.object({
  orderNo: z.string(),
  supplier: z.string(),
  status: z.enum(STATUSES),
  note: z.string(),
  currency: z.string(),
  total: z.number(),
  createdAt: z.string(),
  expected: z.string().nullable().describe("Approval date plus the supplier's lead time; null when no delivery is on its way."),
  receivedAt: z.string().nullable(),
  lines: z.array(z.object({ sku: z.string(), product: z.string(), unit: z.string(), quantity: z.number().int(), unitCost: z.number(), lineTotal: z.number() })),
});
export type Order = z.infer<typeof OrderSchema>;

export const OrderNoSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^PO-[0-9]{4,9}$/, "An order number looks like PO-0012.");
const idOf = (orderNo: string) => Number(orderNo.slice(3));
const numberOf = (poId: number) => `PO-${String(poId).padStart(4, "0")}`;

const HEAD_COLUMNS = `
  o.po_id, o.status, o.note, s.name AS supplier,
  to_char(o.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
  to_char(o.received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS received_at,
  CASE WHEN o.status = 'approved' THEN to_char((o.decided_at AT TIME ZONE 'UTC') + make_interval(days => s.lead_time_days), 'YYYY-MM-DD') END AS expected,
  (SELECT coalesce(sum(l.quantity * l.unit_cost), 0)::float8 FROM purchase_order_lines l WHERE l.org_id = $1 AND l.po_id = o.po_id) AS total`;
const FROM = "FROM purchase_orders o JOIN suppliers s ON s.org_id = o.org_id AND s.supplier_id = o.supplier_id WHERE o.org_id = $1";

const ORDER_SQL = `SELECT ${HEAD_COLUMNS} ${FROM} AND o.po_id = $2`;
const ORDERS_SQL = `SELECT ${HEAD_COLUMNS} ${FROM} AND ($2::text[] IS NULL OR o.status = ANY($2)) ORDER BY o.po_id DESC LIMIT $3`;
const LINES_SQL = `
  SELECT p.product_id, p.sku, p.name AS product, p.unit, l.quantity, l.unit_cost::float8 AS "unitCost", (l.quantity * l.unit_cost)::float8 AS "lineTotal"
  FROM purchase_order_lines l JOIN products p ON p.org_id = l.org_id AND p.product_id = l.product_id
  WHERE l.org_id = $1 AND l.po_id = $2 ORDER BY p.sku`;

interface HeadRow {
  po_id: number;
  status: Status;
  note: string;
  supplier: string;
  created_at: string;
  received_at: string | null;
  expected: string | null;
  total: number;
}
type LineRow = Order["lines"][number] & { product_id: number };

async function load(query: Query, orgId: string, poId: number): Promise<{ order: Order; lines: LineRow[] } | null> {
  const [h] = await query<HeadRow>(ORDER_SQL, [orgId, poId]);
  if (!h) return null;
  const lines = await query<LineRow>(LINES_SQL, [orgId, poId]);
  return {
    lines,
    order: {
      orderNo: numberOf(h.po_id),
      supplier: h.supplier,
      status: h.status,
      note: h.note,
      currency: await currencyOf(query, orgId),
      total: h.total,
      createdAt: h.created_at,
      expected: h.expected,
      receivedAt: h.received_at,
      lines: lines.map(({ product_id: _id, ...line }) => line),
    },
  };
}

const unknown = (orderNo: string) => new Rejection(`There is no purchase order ${orderNo} in your company. Use list_purchase_orders to find it. Nothing was changed.`);

export async function getOrder(query: Query, orgId: string, orderNo: string): Promise<Order> {
  const found = await load(query, orgId, idOf(orderNo));
  if (!found) throw unknown(orderNo);
  return found.order;
}

export const OrderSummarySchema = OrderSchema.omit({ lines: true, note: true, currency: true });
export type OrderSummary = z.infer<typeof OrderSummarySchema>;
export async function listOrders(query: Query, orgId: string, statuses: readonly Status[] | null, limit: number): Promise<OrderSummary[]> {
  const rows = await query<HeadRow>(ORDERS_SQL, [orgId, statuses, limit]);
  return rows.map((h) => ({ orderNo: numberOf(h.po_id), supplier: h.supplier, status: h.status, total: h.total, createdAt: h.created_at, expected: h.expected, receivedAt: h.received_at }));
}
/** The rows of the dashboard's "open orders" part. */
export const openOrderRows = async (query: Query, orgId: string) =>
  (await listOrders(query, orgId, ["awaiting_approval", "approved"], 12)).map(({ orderNo, supplier, status, total, expected }) => ({ orderNo, supplier, status: status.replace("_", " "), total, expected }));

// ---------------------------------------------------------------- create

export interface NewOrder {
  items: { sku: string; quantity: number }[];
  note: string;
  draft: { id: string; version: number } | null;
}

/**
 * Creates one order for one supplier, at today's costs. Nothing is sent to the supplier, and
 * nothing counts as bought until a manager approves.
 */
export async function createOrder(query: Query, orgId: string, userId: string, request: NewOrder): Promise<{ order: Order; repeated: boolean }> {
  await lockCompany(query, orgId);
  if (request.draft) {
    const [receipt] = await query<{ po_id: number; draft_version: number }>("SELECT po_id, draft_version FROM purchase_orders WHERE org_id = $1 AND draft_id = $2", [orgId, request.draft.id]);
    if (receipt) {
      if (receipt.draft_version !== request.draft.version) {
        throw new Rejection(
          `This draft was already sent as ${numberOf(receipt.po_id)}, and was changed afterwards. Look at that order with show_purchase_order, then clear the draft and start a new one for what is missing. Nothing was changed.`,
        );
      }
      return { order: (await load(query, orgId, receipt.po_id))!.order, repeated: true };
    }
  }

  const seen = new Set<string>();
  const lines: { productId: number; quantity: number; unitCost: number }[] = [];
  let supplier: { id: number; name: string } | null = null;
  for (const item of request.items) {
    if (seen.has(item.sku)) throw new Rejection(`${item.sku} is in the list twice. Add the quantities together. Nothing was saved.`);
    seen.add(item.sku);
    const product = await productBySku(query, orgId, item.sku);
    if (!product) throw new Rejection(`There is no product ${item.sku} in your company. Use show_stock to find the right SKU. Nothing was saved.`);
    if (supplier && supplier.id !== product.supplierId) {
      throw new Rejection(`One order goes to one supplier: ${item.sku} comes from ${JSON.stringify(product.supplier)}, the others from ${JSON.stringify(supplier.name)}. Make two orders. Nothing was saved.`);
    }
    supplier = { id: product.supplierId, name: product.supplier };
    lines.push({ productId: product.productId, quantity: item.quantity, unitCost: product.unitCost });
  }
  if (!supplier) throw new Rejection("An order needs at least one product. Nothing was saved.");

  // In hundredths, so the sum is exact.
  const total = lines.reduce((sum, l) => sum + l.quantity * Math.round(l.unitCost * 100), 0) / 100;
  const [settings] = await query<{ order_limit: number; currency: string }>("SELECT order_limit::float8 AS order_limit, currency FROM company_settings WHERE org_id = $1", [orgId]);
  if (settings && settings.order_limit > 0 && total > settings.order_limit) {
    throw new Rejection(
      `This order is worth ${total} ${settings.currency}, over your company's limit of ${settings.order_limit} for one order. Nothing was saved. A manager can change the limit with update_company_settings.`,
    );
  }

  const [row] = await query<{ po_id: number }>(
    `INSERT INTO purchase_orders (org_id, po_id, supplier_id, note, created_by, draft_id, draft_version)
     VALUES ($1, (SELECT coalesce(max(po_id), 0) + 1 FROM purchase_orders WHERE org_id = $1), $2, $3, $4, $5, $6) RETURNING po_id`,
    [orgId, supplier.id, request.note, userId, request.draft?.id ?? null, request.draft?.version ?? null],
  );
  for (const l of lines) {
    await query("INSERT INTO purchase_order_lines (org_id, po_id, product_id, quantity, unit_cost) VALUES ($1, $2, $3, $4, $5)", [orgId, row!.po_id, l.productId, l.quantity, l.unitCost]);
  }
  return { order: (await load(query, orgId, row!.po_id))!.order, repeated: false };
}

// ---------------------------------------------------------- approve, cancel, receive

const DECIDE_SQL = "UPDATE purchase_orders SET status = $3, decided_by = $4, decided_at = now() WHERE org_id = $1 AND po_id = $2 AND status = ANY($5) RETURNING po_id";
const RECEIVE_SQL = "UPDATE purchase_orders SET status = 'received', received_by = $3, received_at = now() WHERE org_id = $1 AND po_id = $2 AND status = 'approved' RETURNING po_id";

export async function decideOrder(query: Query, orgId: string, userId: string, orderNo: string, decision: "approved" | "cancelled"): Promise<Order> {
  await lockCompany(query, orgId);
  const from: Status[] = decision === "approved" ? ["awaiting_approval"] : ["awaiting_approval", "approved"];
  const [changed] = await query(DECIDE_SQL, [orgId, idOf(orderNo), decision, userId, from]);
  const found = await load(query, orgId, idOf(orderNo));
  if (!found) throw unknown(orderNo);
  if (!changed) throw new Rejection(`${orderNo} is ${found.order.status.replace("_", " ")}, so it cannot be ${decision} now. Nothing was changed.`);
  return found.order;
}

const NOT_DELIVERABLE: Record<Status, string> = {
  awaiting_approval: "a manager has not approved it yet",
  approved: "its state could not be read",
  received: "its delivery was booked already",
  cancelled: "it was cancelled",
};

export async function receiveOrder(query: Query, orgId: string, userId: string, orderNo: string): Promise<Order> {
  await lockCompany(query, orgId);
  const poId = idOf(orderNo);
  const [changed] = await query(RECEIVE_SQL, [orgId, poId, userId]);
  const found = await load(query, orgId, poId);
  if (!found) throw unknown(orderNo);
  if (!changed) throw new Rejection(`The delivery of ${orderNo} cannot be booked, because ${NOT_DELIVERABLE[found.order.status]}. Nothing was changed.`);
  for (const line of found.lines) await bookDelivery(query, orgId, userId, line.product_id, line.quantity, poId);
  return found.order;
}

// ------------------------------------------------------------ the reorder form

export const ReorderFormSchema = z.object({
  currency: z.string(),
  suppliers: z.array(
    z.object({
      name: z.string(),
      leadTimeDays: z.number().int(),
      products: z.array(
        z.object({
          sku: z.string(),
          product: z.string(),
          unit: z.string(),
          unitCost: z.number(),
          inStock: z.number().int(),
          onOrder: z.number().int(),
          suggested: z.number().int().describe("What to order now, or 0: nothing is needed, or enough is on its way."),
        }),
      ),
    }),
  ),
  limits: z.object({ linesMax: z.number().int(), quantityMax: z.number().int() }),
  truncated: z.boolean(),
});
export type ReorderForm = z.infer<typeof ReorderFormSchema>;

/** Order when stock and what is on its way are together at or under the reorder point. */
export const suggestedQuantity = (p: Pick<StockRow, "inStock" | "onOrder" | "reorderPoint" | "reorderQuantity">) =>
  p.inStock + p.onOrder > p.reorderPoint ? 0 : Math.max(p.reorderQuantity, p.reorderPoint + 1 - p.inStock - p.onOrder);

export function reorderForm(page: { currency: string; total: number; products: StockRow[] }): ReorderForm {
  const groups = new Map<string, ReorderForm["suppliers"][number]>();
  for (const p of page.products) {
    const group = groups.get(p.supplier) ?? { name: p.supplier, leadTimeDays: p.leadTimeDays, products: [] };
    group.products.push({ sku: p.sku, product: p.product, unit: p.unit, unitCost: p.unitCost, inStock: p.inStock, onOrder: p.onOrder, suggested: suggestedQuantity(p) });
    groups.set(p.supplier, group);
  }
  // Suppliers with something to order come first.
  const need = (g: ReorderForm["suppliers"][number]) => g.products.filter((p) => p.suggested > 0).length;
  return {
    currency: page.currency,
    suppliers: [...groups.values()].sort((a, b) => need(b) - need(a) || a.name.localeCompare(b.name)),
    limits: { linesMax: LINES_MAX, quantityMax: QUANTITY_MAX },
    truncated: page.total > page.products.length,
  };
}
