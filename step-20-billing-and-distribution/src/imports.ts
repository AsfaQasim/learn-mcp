import { z } from "zod";
import { checkRow, type ImportOrder, type RawRow } from "./csv";
import type { Query } from "./db";
import { FIND_PRODUCTS_SQL, LOCK_ORDERS_SQL, NEXT_ORDER_SQL } from "./orders";
import { inSpan } from "./spans";
import { envelopeOf, type TenantContext, type TenantData } from "./tenant";

/**
 * Bulk order imports (step 12). The tool side (startImport, importStatus) runs in a request;
 * the queue side (saveBatch, failBatch, refuseImport) runs later, in the consumer (queue.ts).
 * Every function takes the data layer or query of ONE company, so row-level security applies
 * to background work exactly as it does to a tool call.
 */

export const BATCH_ROWS = 50;

// The characters Better Auth uses in its IDs (as in tenant.ts).
const Id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

/** One queue message: the tenant envelope (step 07), the import, and up to 50 raw CSV rows. */
export const ImportMessageSchema = z.object({
  tenant: z.object({ orgId: Id, userId: Id, requestId: z.string().max(100) }),
  importId: z.uuid(),
  rows: z.array(z.object({ rowNo: z.number().int().positive(), cells: z.array(z.string()) })).min(1).max(BATCH_ROWS),
});
export type ImportMessage = z.infer<typeof ImportMessageSchema>;

const INSERT_IMPORT_SQL = "INSERT INTO order_imports (org_id, import_id, created_by, total_rows) VALUES ($1, $2, $3, $4)";
// FOR UPDATE: two batches of one import take turns, so the last one to finish sees all rows.
const LOCK_IMPORT_SQL = "SELECT status FROM order_imports WHERE org_id = $1 AND import_id = $2 AND created_by = $3 FOR UPDATE";
const SAVED_ROWS_SQL = "SELECT row_no FROM order_import_rows WHERE org_id = $1 AND import_id = $2 AND row_no = ANY($3::int[])";
export const FIND_CUSTOMERS_SQL = "SELECT customer_id FROM customers WHERE org_id = $1 AND customer_id = ANY($2::int[])";
// Unlike create_order, an import keeps the date and the price in the file: it is history.
const INSERT_ORDERS_SQL = `
  INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date)
  SELECT $1, x.order_id, x.order_no, x.customer_id, x.order_date
  FROM unnest($2::int[], $3::text[], $4::int[], $5::date[]) AS x(order_id, order_no, customer_id, order_date)`;
const INSERT_ORDER_ITEMS_SQL = `
  INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
  SELECT $1, x.order_id, 1, x.product_id, x.quantity, x.unit_price
  FROM unnest($2::int[], $3::int[], $4::int[], $5::numeric[]) AS x(order_id, product_id, quantity, unit_price)`;
const INSERT_ROWS_SQL = `
  INSERT INTO order_import_rows (org_id, import_id, row_no, status, order_no, reason)
  SELECT $1, $2, x.row_no, CASE WHEN x.reason IS NULL THEN 'done' ELSE 'failed' END, x.order_no, x.reason
  FROM unnest($3::int[], $4::text[], $5::text[]) AS x(row_no, order_no, reason)`;
const FINISH_SQL = `
  UPDATE order_imports SET status = 'finished', finished_at = now()
  WHERE org_id = $1 AND import_id = $2 AND status = 'running'
    AND total_rows = (SELECT count(*) FROM order_import_rows WHERE org_id = $1 AND import_id = $2)`;
const REFUSE_SQL = `
  UPDATE order_imports SET status = 'refused', refused_reason = $4, finished_at = now()
  WHERE org_id = $1 AND import_id = $2 AND created_by = $3 AND status = 'running'`;

// ---------------------------------------------------------------- the tool side

/** Records the import, then queues its rows in batches of 50. Returns the import's ID at once. */
export async function startImport(data: TenantData, queue: Pick<Queue, "sendBatch">, ctx: TenantContext, rows: RawRow[]): Promise<{ importId: string; batches: number }> {
  const importId = crypto.randomUUID();
  await data.run("bulk_import_orders", "write", (query) => query(INSERT_IMPORT_SQL, [ctx.orgId, importId, ctx.userId, rows.length]));
  const messages: { body: ImportMessage }[] = [];
  for (let i = 0; i < rows.length; i += BATCH_ROWS) {
    messages.push({ body: { tenant: envelopeOf(ctx), importId, rows: rows.slice(i, i + BATCH_ROWS) } });
  }
  try {
    await inSpan("queue send", { request_id: ctx.requestId, messages: messages.length }, () => queue.sendBatch(messages));
  } catch (error) {
    // Nothing will ever process this import, so do not leave it "running" for good.
    await data.run("bulk_import_orders", "write", (query) => refuseImport(query, ctx, importId, "The rows could not be queued. Nothing was imported."));
    throw error;
  }
  return { importId, batches: messages.length };
}

export const ImportStatusSchema = z.object({
  importId: z.string(),
  status: z.enum(["running", "finished", "refused"]),
  finished: z.boolean(),
  totalRows: z.number().int(),
  done: z.number().int(),
  failed: z.number().int(),
  waiting: z.number().int(),
  refusedReason: z.string().nullable(),
  /** Failures grouped by reason, most common first, with the first row numbers of each. */
  failures: z.array(z.object({ reason: z.string(), count: z.number().int(), rows: z.array(z.number().int()) })),
});
export type ImportStatus = z.infer<typeof ImportStatusSchema>;

export const FAILURE_GROUPS_MAX = 10;
export const IMPORT_SQL = `
  SELECT i.import_id::text AS import_id, i.status, i.total_rows, i.refused_reason,
         (SELECT count(*)::int FROM order_import_rows r WHERE r.org_id = $1 AND r.import_id = i.import_id AND r.status = 'done') AS done,
         (SELECT count(*)::int FROM order_import_rows r WHERE r.org_id = $1 AND r.import_id = i.import_id AND r.status = 'failed') AS failed
  FROM order_imports i
  WHERE i.org_id = $1 AND i.created_by = $2 AND ($3::uuid IS NULL OR i.import_id = $3::uuid)
  ORDER BY i.created_at DESC
  LIMIT 1`;
export const FAILURES_SQL = `
  SELECT reason, count(*)::int AS count, (array_agg(row_no ORDER BY row_no))[1:10] AS rows
  FROM order_import_rows
  WHERE org_id = $1 AND import_id = $2 AND status = 'failed'
  GROUP BY reason ORDER BY count DESC, reason LIMIT ${FAILURE_GROUPS_MAX}`;

/** One of THIS user's imports (the latest when importId is null), or null when there is none. */
export async function importStatus(query: Query, orgId: string, userId: string, importId: string | null): Promise<ImportStatus | null> {
  const [row] = await query<{ import_id: string; status: ImportStatus["status"]; total_rows: number; refused_reason: string | null; done: number; failed: number }>(
    IMPORT_SQL,
    [orgId, userId, importId],
  );
  if (!row) return null;
  const failures = row.failed > 0 ? await query<{ reason: string; count: number; rows: number[] }>(FAILURES_SQL, [orgId, row.import_id]) : [];
  return {
    importId: row.import_id,
    status: row.status,
    finished: row.status !== "running",
    totalRows: row.total_rows,
    done: row.done,
    failed: row.failed,
    waiting: row.status === "running" ? row.total_rows - row.done - row.failed : 0,
    refusedReason: row.refused_reason,
    failures,
  };
}

// --------------------------------------------------------------- the queue side

/** Step 20: how big the whole import is, for the check against the company's plan. */
export async function importSize(query: Query, orgId: string, importId: string): Promise<number> {
  const [row] = await query<{ total_rows: number }>("SELECT total_rows FROM order_imports WHERE org_id = $1 AND import_id = $2", [orgId, importId]);
  return row?.total_rows ?? 0;
}

export type BatchResult = { outcome: "saved"; done: number; failed: number; repeated: number } | { outcome: "not_found" | "closed" };

type Outcome = { rowNo: number; orderNo: string | null; reason: string | null };

/** Locks the import and returns the message's rows that nobody has dealt with yet. */
async function openBatch(query: Query, message: ImportMessage): Promise<RawRow[] | "not_found" | "closed"> {
  const { orgId, userId } = message.tenant;
  const [current] = await query<{ status: string }>(LOCK_IMPORT_SQL, [orgId, message.importId, userId]);
  if (!current) return "not_found";
  if (current.status !== "running") return "closed";
  const saved = await query<{ row_no: number }>(SAVED_ROWS_SQL, [orgId, message.importId, message.rows.map((r) => r.rowNo)]);
  const seen = new Set(saved.map((r) => r.row_no));
  return message.rows.filter((r) => !seen.has(r.rowNo));
}

async function closeBatch(query: Query, message: ImportMessage, outcomes: Outcome[]): Promise<void> {
  const { orgId } = message.tenant;
  if (outcomes.length > 0) {
    await query(INSERT_ROWS_SQL, [orgId, message.importId, outcomes.map((o) => o.rowNo), outcomes.map((o) => o.orderNo), outcomes.map((o) => o.reason)]);
  }
  await query(FINISH_SQL, [orgId, message.importId]);
}

/**
 * Saves one batch in ONE transaction (the caller runs it inside data.run(..., "write")): the
 * orders, the rows' outcomes and the import's final status commit together or not at all. So
 * a message that is delivered again finds its rows already recorded and adds nothing.
 */
export async function saveBatch(query: Query, message: ImportMessage): Promise<BatchResult> {
  const { orgId } = message.tenant;
  const rows = await openBatch(query, message);
  if (!Array.isArray(rows)) return { outcome: rows };

  const outcomes: Outcome[] = [];
  const valid: ImportOrder[] = [];
  for (const row of rows) {
    const checked = checkRow(row);
    if ("reason" in checked) outcomes.push({ rowNo: checked.rowNo, orderNo: null, reason: checked.reason });
    else valid.push(checked);
  }

  const orders: (ImportOrder & { productId: number })[] = [];
  if (valid.length > 0) {
    const customers = new Set(
      (await query<{ customer_id: number }>(FIND_CUSTOMERS_SQL, [orgId, [...new Set(valid.map((o) => o.customerId))]])).map((c) => c.customer_id),
    );
    const products = new Map(
      (await query<{ product_id: number; sku: string }>(FIND_PRODUCTS_SQL, [orgId, [...new Set(valid.map((o) => o.sku))]])).map((p) => [p.sku, p.product_id]),
    );
    for (const order of valid) {
      const productId = products.get(order.sku);
      // The same "not found" whether the ID belongs to another company or to nobody.
      if (!customers.has(order.customerId)) outcomes.push({ rowNo: order.rowNo, orderNo: null, reason: "customer_id was not found in your company." });
      else if (productId === undefined) outcomes.push({ rowNo: order.rowNo, orderNo: null, reason: "sku was not found in your company." });
      else orders.push({ ...order, productId });
    }
  }

  if (orders.length > 0) {
    // The same per-company lock create_order takes, so order numbers never clash.
    await query(LOCK_ORDERS_SQL, [orgId]);
    const [next] = await query<{ order_id: number; order_number: number }>(NEXT_ORDER_SQL, [orgId]);
    if (!next) throw new Error("next order number query returned no row");
    const ids = orders.map((_, i) => next.order_id + i);
    const numbers = orders.map((_, i) => `SO-${next.order_number + i}`);
    await query(INSERT_ORDERS_SQL, [orgId, ids, numbers, orders.map((o) => o.customerId), orders.map((o) => o.orderDate)]);
    await query(INSERT_ORDER_ITEMS_SQL, [orgId, ids, orders.map((o) => o.productId), orders.map((o) => o.quantity), orders.map((o) => o.unitPrice)]);
    orders.forEach((o, i) => outcomes.push({ rowNo: o.rowNo, orderNo: numbers[i]!, reason: null }));
  }

  await closeBatch(query, message, outcomes);
  return { outcome: "saved", done: orders.length, failed: outcomes.length - orders.length, repeated: message.rows.length - rows.length };
}

export const GAVE_UP_REASON = "The row could not be saved after several tries. Import it again.";

/** Dead-letter queue: marks a message's remaining rows failed, so the import can still finish. */
export async function failBatch(query: Query, message: ImportMessage): Promise<BatchResult> {
  const rows = await openBatch(query, message);
  if (!Array.isArray(rows)) return { outcome: rows };
  await closeBatch(query, message, rows.map((r) => ({ rowNo: r.rowNo, orderNo: null, reason: GAVE_UP_REASON })));
  return { outcome: "saved", done: 0, failed: rows.length, repeated: message.rows.length - rows.length };
}

/** Stops this user's import for good. Rows already saved stay; its other messages will find it closed. */
export async function refuseImport(query: Query, who: Pick<TenantContext, "orgId" | "userId">, importId: string, reason: string): Promise<void> {
  await query(REFUSE_SQL, [who.orgId, importId, who.userId, reason]);
}
