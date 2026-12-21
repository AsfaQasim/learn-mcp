/**
 * SalesChart: the widget for get_sales_summary.
 *
 * One BarChart from the library (ui.tsx), with buttons around it.
 * The buttons switch the grouping by calling get_sales_summary again from the widget, with
 * the same date window the model chose.
 */
import { useCallback, useState } from "react";
import { callTool, formatNumber, formatPKR, isNumber, isObject, isString, Shell, useToolData, Waiting } from "./shared";
import { BarChart } from "./ui";

const GROUPINGS = ["month", "product", "customer"] as const;
type Grouping = (typeof GROUPINGS)[number];

interface SummaryRow {
  key: string;
  label: string;
  orders: number;
  units: number;
  revenue: number;
}
interface Summary {
  groupBy: Grouping;
  from: string | null;
  to: string | null;
  rows: SummaryRow[];
  groups: number;
  totals: { orders: number; units: number; revenue: number };
}

function parseSummary(value: unknown): Summary | null {
  if (!isObject(value) || !Array.isArray(value.rows) || !isObject(value.totals)) return null;
  const groupBy = GROUPINGS.find((g) => g === value.groupBy);
  if (!groupBy) return null;
  const rows = value.rows.filter(
    (r): r is SummaryRow => isObject(r) && isString(r.key) && isString(r.label) && isNumber(r.orders) && isNumber(r.units) && isNumber(r.revenue),
  );
  const t = value.totals;
  if (!isNumber(t.orders) || !isNumber(t.units) || !isNumber(t.revenue)) return null;
  return {
    groupBy,
    from: isString(value.from) ? value.from : null,
    to: isString(value.to) ? value.to : null,
    rows,
    groups: isNumber(value.groups) ? value.groups : rows.length,
    totals: { orders: t.orders, units: t.units, revenue: t.revenue },
  };
}

export function SalesChart() {
  const { app, isConnected, connectError, data, input, problem, accept, setProblem } = useToolData("SalesChart", parseSummary);
  const [loading, setLoading] = useState<Grouping | null>(null);

  const regroup = useCallback(
    async (groupBy: Grouping) => {
      if (!app || !data || groupBy === data.groupBy) return;
      setLoading(groupBy);
      try {
        const args: Record<string, unknown> = { group_by: groupBy };
        if (data.from) args.from = data.from;
        if (data.to) args.to = data.to;
        if (input?.limit !== undefined) args.limit = input.limit;
        // accept() shows the new chart, or the server's own error text.
        accept(await callTool(app, "get_sales_summary", args));
      } catch (error) {
        setProblem(`Could not load that view: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        setLoading(null);
      }
    },
    [app, data, input, accept, setProblem],
  );

  if (!data) return <Waiting connected={isConnected} error={connectError} problem={problem} />;

  const window = data.from || data.to ? `${data.from ?? "the beginning"} to ${data.to ?? "today"}` : "all dates";
  return (
    <Shell
      title={`Sales by ${data.groupBy}`}
      subtitle={`${window}: ${formatNumber(data.totals.orders)} orders, ${formatNumber(data.totals.units)} units, ${formatPKR(data.totals.revenue)}.`}
      actions={
        <div className="row" role="group" aria-label="Group by">
          {GROUPINGS.map((g) => (
            <button key={g} type="button" aria-pressed={g === data.groupBy} disabled={loading !== null || !app} onClick={() => regroup(g)}>
              {loading === g ? "…" : g}
            </button>
          ))}
        </div>
      }
    >
      {problem ? <p className="error" role="alert">{problem}</p> : null}
      {data.rows.length === 0 ? (
        <p className="notice">No sales in this window.</p>
      ) : (
        <BarChart
          title={`Revenue by ${data.groupBy}`}
          rows={data.rows.map((r) => ({ key: r.key, label: r.label, value: r.revenue, detail: `${r.orders} orders, ${r.units} units` }))}
          note={data.groups > data.rows.length ? `Showing ${data.rows.length} of ${data.groups} groups.` : null}
          bare
        />
      )}
    </Shell>
  );
}
