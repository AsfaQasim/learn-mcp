import { z } from "zod";
import type { Query } from "./db";
import { importStatus, type ImportStatus } from "./imports";
import { listOrders, salesSummary, SUMMARY_TOTALS_SQL, type SalesSummary } from "./orders";
import { answerQuestion } from "./questions";
import { reportView, ReportViewSchema, type ReportView } from "./reports";
import type { TenantContext } from "./tenant";
import type { Draft } from "./user-state";

/**
 * Step 19: the data behind show_dashboard.
 *
 * The model chooses WHICH approved parts to show and for which dates. It never sends a layout,
 * HTML, SQL or a number: each part is filled here, from the same company-scoped queries the
 * other tools use. So this file holds no SQL of its own and adds no new way to reach data.
 */

export const SECTIONS = [
  "kpis",
  "revenue_trend",
  "top_products",
  "top_customers",
  "revenue_by_city",
  "recent_orders",
  "my_draft",
  "latest_import",
  "latest_report",
] as const;
export type Section = (typeof SECTIONS)[number];

/** More than this is a wall of charts, and no longer an answer to one question. */
export const SECTIONS_MAX = 6;
const ROWS = 5;
const ORDER_ROWS = 10;
const MONTHS = 12;

const Cell = z.union([z.string(), z.number(), z.null()]);
const Base = { id: z.enum(SECTIONS), title: z.string(), note: z.string().nullable() };

// One shape for each component in widgets/ui.tsx.
export const SectionSchema = z.discriminatedUnion("kind", [
  z.object({
    ...Base,
    kind: z.literal("kpis"),
    cards: z.array(z.object({ label: z.string(), value: z.number(), unit: z.enum(["PKR", "count"]), previous: z.number().nullable(), change: z.string().nullable() })),
  }),
  z.object({ ...Base, kind: z.literal("chart"), rows: z.array(z.object({ key: z.string(), label: z.string(), value: z.number() })) }),
  z.object({
    ...Base,
    kind: z.literal("table"),
    columns: z.array(z.object({ key: z.string(), label: z.string(), numeric: z.boolean() })),
    rows: z.array(z.record(z.string(), Cell)),
  }),
  z.object({ ...Base, kind: z.literal("report"), report: ReportViewSchema }),
  z.object({ ...Base, kind: z.literal("notice") }),
]);
export type DashboardSection = z.infer<typeof SectionSchema>;

const WindowSchema = z.object({ from: z.string(), to: z.string() });
export const DashboardSchema = z.object({
  from: z.string().nullable(),
  to: z.string().nullable(),
  previous: WindowSchema.nullable().describe("The period the KPI cards compare with, or null."),
  sections: z.array(SectionSchema),
});
export type Dashboard = z.infer<typeof DashboardSchema>;

const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * The period just before this one. Whole calendar months are compared with as many whole months
 * (June with May, a quarter with the quarter before), anything else with as many days.
 */
export function previousPeriod(from: string | null, to: string | null): { from: string; to: string } | null {
  if (!from || !to || from > to) return null;
  const start = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  const wholeMonths = start.getUTCDate() === 1 && new Date(end.getTime() + DAY).getUTCDate() === 1;
  if (wholeMonths) {
    const months = (end.getUTCFullYear() - start.getUTCFullYear()) * 12 + end.getUTCMonth() - start.getUTCMonth() + 1;
    return { from: iso(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() - months, 1)), to: iso(start.getTime() - DAY) };
  }
  const length = end.getTime() - start.getTime() + DAY;
  return { from: iso(start.getTime() - length), to: iso(start.getTime() - DAY) };
}

type Totals = SalesSummary["totals"];
const average = (t: Totals) => (t.orders === 0 ? 0 : Math.round((t.revenue / t.orders) * 100) / 100);

/** The change from the period before, as people say it. Null when there is nothing to compare with. */
export function change(value: number, previous: number | null): string | null {
  if (previous === null || previous === 0) return null;
  const percent = Math.round(((value - previous) / previous) * 1000) / 10;
  return percent === 0 ? "no change" : `${percent > 0 ? "up" : "down"} ${Math.abs(percent)}%`;
}

function kpis(now: Totals, before: Totals | null): DashboardSection {
  const card = (label: string, unit: "PKR" | "count", value: number, previous: number | null) => ({ label, unit, value, previous, change: change(value, previous) });
  return {
    id: "kpis",
    kind: "kpis",
    title: "Key figures",
    note: now.orders === 0 ? "No sales in this period." : null,
    cards: [
      card("Revenue", "PKR", now.revenue, before?.revenue ?? null),
      card("Orders", "count", now.orders, before?.orders ?? null),
      card("Units sold", "count", now.units, before?.units ?? null),
      card("Average order", "PKR", average(now), before ? average(before) : null),
    ],
  };
}

const notice = (id: Section, title: string, note: string): DashboardSection => ({ id, kind: "notice", title, note });

function chart(id: Section, title: string, s: SalesSummary): DashboardSection {
  return {
    id,
    kind: "chart",
    title,
    note: s.rows.length === 0 ? "No sales in this period." : s.groups > s.rows.length ? `Showing ${s.rows.length} of ${s.groups}.` : null,
    rows: s.rows.map((r) => ({ key: r.key, label: r.label, value: r.revenue })),
  };
}

function importSection(s: ImportStatus | null): DashboardSection {
  if (!s) return notice("latest_import", "Latest order import", "You have not started an import yet.");
  return {
    id: "latest_import",
    kind: "table",
    title: "Latest order import",
    note: s.status === "refused" ? (s.refusedReason ?? "The import was stopped.") : s.finished ? "Finished." : "Still running: ask again in a few seconds.",
    columns: [
      { key: "result", label: "Result", numeric: false },
      { key: "rows", label: "Orders", numeric: true },
    ],
    rows: [
      { result: "Saved", rows: s.done },
      ...s.failures.map((f) => ({ result: `Failed: ${f.reason}`, rows: f.count })),
      { result: "Waiting", rows: s.waiting },
    ],
  };
}

const reportSection = (report: ReportView | null): DashboardSection =>
  report
    ? { id: "latest_report", kind: "report", title: "Latest sales report", note: null, report }
    : notice("latest_report", "Latest sales report", "There is no report for you yet.");

/** The draft comes from the user's own Durable Object. Null when that could not be reached. */
export function draftSection(draft: Draft | null | "unavailable"): DashboardSection {
  const title = "My draft order";
  if (draft === "unavailable") return notice("my_draft", title, "Your draft is not reachable right now. The rest of this dashboard is complete.");
  if (!draft || draft.lines.length === 0) return notice("my_draft", title, "You have no draft order.");
  return {
    id: "my_draft",
    kind: "table",
    title,
    note: `For ${draft.customer ?? "no customer yet"}. Nothing is recorded until you submit it. Prices are today's list prices.`,
    columns: [
      { key: "sku", label: "SKU", numeric: false },
      { key: "product", label: "Product", numeric: false },
      { key: "quantity", label: "Quantity", numeric: true },
      { key: "value", label: "Value (PKR)", numeric: true },
    ],
    rows: draft.lines.map((l) => ({ sku: l.sku, product: l.product, quantity: l.quantity, value: Math.round(l.quantity * l.listPrice * 100) / 100 })),
  };
}

/** Fills one part from Neon. The company and the user come from the tenant context only. */
async function neonSection(query: Query, tenant: TenantContext, section: Exclude<Section, "my_draft">, window: { from: string | null; to: string | null }): Promise<DashboardSection> {
  const { orgId, userId } = tenant;
  switch (section) {
    case "kpis": {
      const totals = async (w: { from: string | null; to: string | null }) =>
        (await query<Totals>(SUMMARY_TOTALS_SQL, [orgId, w.from, w.to]))[0] ?? { orders: 0, units: 0, revenue: 0 };
      const before = previousPeriod(window.from, window.to);
      return kpis(await totals(window), before && (await totals(before)));
    }
    case "revenue_trend":
      return chart(section, "Revenue by month", await salesSummary(query, orgId, "month", { ...window, limit: MONTHS }));
    case "top_products":
      return chart(section, "Top products by revenue", await salesSummary(query, orgId, "product", { ...window, limit: ROWS }));
    case "top_customers":
      return chart(section, "Top customers by revenue", await salesSummary(query, orgId, "customer", { ...window, limit: ROWS }));
    case "revenue_by_city": {
      const answer = await answerQuestion(query, orgId, "revenue_by_city", { ...window, limit: ROWS * 2 });
      return {
        id: section,
        kind: "table",
        title: "Revenue by city",
        note: answer.rowCount === 0 ? "No sales in this period." : null,
        columns: answer.columns.map((c) => ({ key: c, label: c.replaceAll("_", " "), numeric: answer.rows.length > 0 && typeof answer.rows[0]![c] === "number" })),
        rows: answer.rows,
      };
    }
    case "recent_orders": {
      const page = await listOrders(query, orgId, { ...window, customerId: null, sku: null }, { cursor: null, limit: ORDER_ROWS });
      return {
        id: section,
        kind: "table",
        title: "Recent orders",
        note: page.orders.length === 0 ? "No orders in this period." : page.nextCursor ? `The newest ${page.orders.length} of ${page.matching.orders}.` : null,
        columns: [
          { key: "orderNo", label: "Order", numeric: false },
          { key: "orderDate", label: "Date", numeric: false },
          { key: "customer", label: "Customer", numeric: false },
          { key: "units", label: "Units", numeric: true },
          { key: "total", label: "Total (PKR)", numeric: true },
        ],
        rows: page.orders.map(({ orderNo, orderDate, customer, units, total }) => ({ orderNo, orderDate, customer, units, total })),
      };
    }
    case "latest_import":
      return importSection(await importStatus(query, orgId, userId, null));
    case "latest_report":
      return reportSection(await reportView(query, tenant, null));
  }
}

/** All Neon parts in ONE read transaction, so the parts of a dashboard agree with each other. */
export async function neonSections(query: Query, tenant: TenantContext, sections: readonly Section[], window: { from: string | null; to: string | null }): Promise<DashboardSection[]> {
  const filled: DashboardSection[] = [];
  for (const section of sections) if (section !== "my_draft") filled.push(await neonSection(query, tenant, section, window));
  return filled;
}

const amount = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 2 });

/** The same dashboard as text: for the model, and for an app that shows no widgets. */
export function describeDashboard(d: Dashboard): string {
  const part = (s: DashboardSection): string => {
    const lines = [`## ${s.title}`];
    if (s.kind === "kpis") for (const c of s.cards) lines.push(`- ${c.label}: ${c.unit === "PKR" ? "PKR " : ""}${amount(c.value)}${c.change ? ` (${c.change})` : ""}`);
    if (s.kind === "chart") for (const r of s.rows) lines.push(`- ${r.label}: PKR ${amount(r.value)}`);
    if (s.kind === "table" && s.rows.length > 0) lines.push(s.columns.map((c) => c.label).join(" | "), ...s.rows.map((r) => s.columns.map((c) => String(r[c.key] ?? "")).join(" | ")));
    if (s.kind === "report") {
      const r = s.report;
      lines.push(`Report ${r.reportId}, ${r.from} to ${r.to}: ${r.status}.`);
      if (r.summary) {
        const { totals, months, topProducts, topCustomers } = r.summary;
        lines.push(`Total: ${totals.orders} orders, ${totals.units} units, PKR ${amount(totals.revenue)}.`);
        for (const [heading, rows] of [["By month", months], ["Top products", topProducts], ["Top customers", topCustomers]] as const)
          if (rows.length > 0) lines.push(`${heading}:`, ...rows.map((l) => `- ${l.label}: PKR ${amount(l.revenue)}`));
      }
    }
    if (s.note) lines.push(s.note);
    return lines.join("\n");
  };
  const period = d.from || d.to ? `${d.from ?? "the beginning"} to ${d.to ?? "today"}` : "all dates";
  return [`Dashboard for ${period}${d.previous ? `, compared with ${d.previous.from} to ${d.previous.to}` : ""}.`, ...d.sections.map(part)].join("\n\n");
}
