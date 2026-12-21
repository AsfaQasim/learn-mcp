import { z } from "zod";
import type { Query } from "./db";
import type { TenantContext } from "./tenant";

/**
 * Sales reports (steps 13 and 14): the queries and arithmetic behind the generate_sales_report
 * Workflow (report-workflow.ts), its tools and its MCP tasks (tasks.ts). Every function takes the query of ONE
 * company's transaction, so row-level security applies to a background step exactly as it
 * does to a tool call.
 */

export const REPORT_STATUSES = ["running", "waiting_confirmation", "waiting_approval", "published", "refused", "failed", "cancelled"] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

/** Orders per Workflow step. Each page is its own step, so a failure repeats one page, not the year. */
export const REPORT_PAGE_ORDERS = 500;
const TOP = 10;

/** Step 14: the longest window one report may cover, in years. Over ONE year, the person confirms first. */
export const REPORT_MAX_YEARS = 5;
/** True when from..to (both days included) is longer than this many years. ISO dates compare as text. */
export function longerThan(window: { from: string; to: string }, years: number): boolean {
  const end = new Date(`${window.from}T00:00:00Z`);
  end.setUTCFullYear(end.getUTCFullYear() + years);
  return window.to >= end.toISOString().slice(0, 10);
}

// ------------------------------------------------------------- reading pages

const TallySchema = z.object({ label: z.string(), orders: z.number(), units: z.number(), cents: z.number() });
type Tally = z.infer<typeof TallySchema>;

/** What one page step saves: subtotals, not orders, so a run's saved state stays small. */
export interface PageTotals {
  orders: number;
  units: number;
  cents: number;
  months: Record<string, Tally>;
  products: Record<string, Tally>;
  customers: Record<string, Tally>;
  /** Where the next page starts, or null after the last page. */
  nextAfter: number | null;
}

// Keyset pagination on order_id: page N always holds the same orders, even if new orders
// arrive while the report runs. Amounts are whole paisa, so sums are exact.
export const REPORT_PAGE_SQL = `
  WITH page AS (
    SELECT org_id, order_id, customer_id, to_char(order_date, 'YYYY-MM') AS month
    FROM orders
    WHERE org_id = $1 AND order_date >= $2::date AND order_date <= $3::date AND order_id > $4
    ORDER BY order_id
    LIMIT $5
  )
  SELECT p.order_id, p.month, p.customer_id, c.name || ' (' || c.city || ')' AS customer,
         pr.sku, pr.name AS product, sum(i.quantity)::int AS units,
         round(sum(i.quantity * i.unit_price) * 100)::float8 AS cents
  FROM page p
  JOIN customers c    ON c.org_id = $1 AND c.customer_id = p.customer_id
  JOIN order_items i  ON i.org_id = $1 AND i.order_id = p.order_id
  JOIN products pr    ON pr.org_id = $1 AND pr.product_id = i.product_id
  GROUP BY p.order_id, p.month, p.customer_id, c.name, c.city, pr.sku, pr.name
  ORDER BY p.order_id`;

interface PageRow {
  order_id: number;
  month: string;
  customer_id: number;
  customer: string;
  sku: string;
  product: string;
  units: number;
  cents: number;
}

function add(into: Record<string, Tally>, key: string, label: string, orders: number, units: number, cents: number): void {
  const tally = (into[key] ??= { label, orders: 0, units: 0, cents: 0 });
  tally.orders += orders;
  tally.units += units;
  tally.cents += cents;
}

const emptyTotals = (): PageTotals => ({ orders: 0, units: 0, cents: 0, months: {}, products: {}, customers: {}, nextAfter: null });

export async function readPage(
  query: Query,
  orgId: string,
  window: { from: string; to: string },
  after: number,
  pageSize = REPORT_PAGE_ORDERS,
): Promise<PageTotals> {
  const rows = await query<PageRow>(REPORT_PAGE_SQL, [orgId, window.from, window.to, after, pageSize]);
  const page = emptyTotals();
  let last = 0;
  for (const r of rows) {
    // Rows are one per order and product, ordered by order: count the order on its first row.
    const isNew = r.order_id !== last ? 1 : 0;
    last = r.order_id;
    page.orders += isNew;
    page.units += r.units;
    page.cents += r.cents;
    add(page.months, r.month, r.month, isNew, r.units, r.cents);
    add(page.customers, String(r.customer_id), r.customer, isNew, r.units, r.cents);
    add(page.products, r.sku, r.product, 1, r.units, r.cents);
  }
  page.nextAfter = page.orders === pageSize ? last : null;
  return page;
}

// -------------------------------------------------------------- the report

const LineSchema = z.object({ key: z.string(), label: z.string(), orders: z.number().int(), units: z.number().int(), revenue: z.number() });
export const ReportContentSchema = z.object({
  totals: z.object({ orders: z.number().int(), units: z.number().int(), revenue: z.number() }),
  months: z.array(LineSchema),
  topProducts: z.array(LineSchema),
  topCustomers: z.array(LineSchema),
});
export type ReportContent = z.infer<typeof ReportContentSchema>;

/** Adds the pages up. Pure arithmetic: the same pages always give the same report. */
export function combinePages(pages: PageTotals[]): ReportContent {
  const all = emptyTotals();
  for (const page of pages) {
    all.orders += page.orders;
    all.units += page.units;
    all.cents += page.cents;
    for (const part of ["months", "products", "customers"] as const) {
      for (const [key, t] of Object.entries(page[part])) add(all[part], key, t.label, t.orders, t.units, t.cents);
    }
  }
  const lines = (tallies: Record<string, Tally>) =>
    Object.entries(tallies).map(([key, t]) => ({ key, label: t.label, orders: t.orders, units: t.units, revenue: t.cents / 100 }));
  const best = (tallies: Record<string, Tally>) =>
    lines(tallies)
      .sort((a, b) => b.revenue - a.revenue || a.key.localeCompare(b.key))
      .slice(0, TOP);
  return {
    totals: { orders: all.orders, units: all.units, revenue: all.cents / 100 },
    months: lines(all.months).sort((a, b) => a.key.localeCompare(b.key)),
    topProducts: best(all.products),
    topCustomers: best(all.customers),
  };
}

// ------------------------------------------------- moving the report along

const INSERT_REPORT_SQL = "INSERT INTO sales_reports (org_id, report_id, created_by, from_date, to_date) VALUES ($1, $2, $3, $4, $5)";
// FOR UPDATE: whoever changes the status sees the latest one.
const LOCK_REPORT_SQL = "SELECT status FROM sales_reports WHERE org_id = $1 AND report_id = $2 AND created_by = $3 FOR UPDATE";
const PROGRESS_SQL = `
  UPDATE sales_reports SET current_step = $3, orders_read = greatest(orders_read, $4), updated_at = now()
  WHERE org_id = $1 AND report_id = $2 AND status = 'running'`;
const SAVE_SQL = `
  UPDATE sales_reports SET status = 'waiting_approval', current_step = 'waiting for an admin to approve', content = $3::jsonb, updated_at = now()
  WHERE org_id = $1 AND report_id = $2`;
const PUBLISH_SQL = `
  UPDATE sales_reports SET status = 'published', current_step = 'published', approved_by = $3, published_at = now(), updated_at = now()
  WHERE org_id = $1 AND report_id = $2`;
// Step 14: how big the window is, for the question the person is asked.
export const COUNT_SQL = "SELECT count(*)::int AS orders FROM orders WHERE org_id = $1 AND order_date >= $2::date AND order_date <= $3::date";
const ASK_SQL = `
  UPDATE sales_reports SET status = 'waiting_confirmation', current_step = 'waiting for your confirmation', expected_orders = $3, updated_at = now()
  WHERE org_id = $1 AND report_id = $2 AND status = 'running'`;
const CONFIRMED_SQL = `
  UPDATE sales_reports SET status = 'running', current_step = 'confirmed', updated_at = now()
  WHERE org_id = $1 AND report_id = $2 AND status = 'waiting_confirmation'`;
const END_SQL = `
  UPDATE sales_reports SET status = $3, current_step = 'stopped', reason = $4, updated_at = now()
  WHERE org_id = $1 AND report_id = $2 AND status IN ('running', 'waiting_confirmation', 'waiting_approval')`;

export async function insertReport(query: Query, ctx: Pick<TenantContext, "orgId" | "userId">, reportId: string, window: { from: string; to: string }): Promise<void> {
  await query(INSERT_REPORT_SQL, [ctx.orgId, reportId, ctx.userId, window.from, window.to]);
}

/** The run's status, locked for this transaction, or null when the envelope's user has no such report. */
export async function lockReport(query: Query, who: Pick<TenantContext, "orgId" | "userId">, reportId: string): Promise<ReportStatus | null> {
  const [row] = await query<{ status: ReportStatus }>(LOCK_REPORT_SQL, [who.orgId, reportId, who.userId]);
  return row?.status ?? null;
}

export const setProgress = (query: Query, orgId: string, reportId: string, step: string, ordersRead: number) =>
  query(PROGRESS_SQL, [orgId, reportId, step, ordersRead]);
export const saveContent = (query: Query, orgId: string, reportId: string, content: ReportContent) =>
  query(SAVE_SQL, [orgId, reportId, JSON.stringify(content)]);
export const publish = (query: Query, orgId: string, reportId: string, approvedBy: string) => query(PUBLISH_SQL, [orgId, reportId, approvedBy]);
/** Ends a run that will not be published. A run that already ended keeps its first ending. */
export const endReport = (query: Query, orgId: string, reportId: string, status: "refused" | "failed" | "cancelled", reason: string) =>
  query(END_SQL, [orgId, reportId, status, reason]);

export async function countOrders(query: Query, orgId: string, window: { from: string; to: string }): Promise<number> {
  const [row] = await query<{ orders: number }>(COUNT_SQL, [orgId, window.from, window.to]);
  return row?.orders ?? 0;
}
export const askForConfirmation = (query: Query, orgId: string, reportId: string, orders: number) => query(ASK_SQL, [orgId, reportId, orders]);
export const confirmed = (query: Query, orgId: string, reportId: string) => query(CONFIRMED_SQL, [orgId, reportId]);

// ------------------------------------------------------------ reading status

// A member sees the reports they started and the published ones; an admin sees all of the
// company's, because admins approve them.
export const REPORT_SQL = `
  SELECT report_id::text AS report_id, created_by = $2 AS mine, to_char(from_date, 'YYYY-MM-DD') AS from_date, to_char(to_date, 'YYYY-MM-DD') AS to_date,
         status, current_step, orders_read, expected_orders, content, reason, created_at, updated_at
  FROM sales_reports
  WHERE org_id = $1 AND (created_by = $2 OR $3::boolean OR status = 'published')
    AND ($4::uuid IS NULL OR report_id = $4::uuid)
  ORDER BY (created_by = $2) DESC, created_at DESC
  LIMIT 1`;

export const ReportViewSchema = z.object({
  reportId: z.string(),
  from: z.string(),
  to: z.string(),
  startedByMe: z.boolean(),
  status: z.enum(REPORT_STATUSES),
  step: z.string(),
  ordersRead: z.number().int(),
  /** How many orders the person was asked to confirm, for a report over more than a year. */
  expectedOrders: z.number().int().nullable(),
  startedAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  error: z.string().nullable(),
  /** Set once the totals are saved; the five best products and customers only. */
  summary: ReportContentSchema.nullable(),
});
export type ReportView = z.infer<typeof ReportViewSchema>;

/** One report this user may see (their latest when reportId is null), or null. */
export async function reportView(query: Query, who: Pick<TenantContext, "orgId" | "userId" | "role">, reportId: string | null): Promise<ReportView | null> {
  const [row] = await query<{
    report_id: string;
    mine: boolean;
    from_date: string;
    to_date: string;
    status: ReportStatus;
    current_step: string;
    orders_read: number;
    expected_orders: number | null;
    created_at: string | Date;
    updated_at: string | Date;
    content: ReportContent | null;
    reason: string | null;
  }>(REPORT_SQL, [who.orgId, who.userId, who.role === "admin", reportId]);
  if (!row) return null;
  const c = row.content;
  return {
    reportId: row.report_id,
    from: row.from_date,
    to: row.to_date,
    startedByMe: row.mine,
    status: row.status,
    step: row.current_step,
    ordersRead: row.orders_read,
    expectedOrders: row.expected_orders,
    startedAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    error: row.reason,
    summary: c ? { ...c, topProducts: c.topProducts.slice(0, 5), topCustomers: c.topCustomers.slice(0, 5) } : null,
  };
}
