/**
 * SalesChart: the widget for get_sales_summary.
 *
 * A plain SVG bar chart (no chart library: smaller bundle, nothing to load from outside).
 * The buttons switch the grouping by calling get_sales_summary again from the widget, with
 * the same date window the model chose.
 */
import { useCallback, useState } from "react";
import { callTool, formatNumber, formatPKR, isNumber, isObject, isString, Shell, useToolData, Waiting } from "./shared";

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

function Bars({ rows }: { rows: SummaryRow[] }) {
  const max = Math.max(...rows.map((r) => r.revenue), 1);
  const rowHeight = 26;
  const labelWidth = 150;
  const width = 560;
  const barSpace = width - labelWidth - 90;
  const height = rows.length * rowHeight + 8;
  return (
    <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label="Revenue per group, as horizontal bars">
      <line className="axis" x1={labelWidth} y1={0} x2={labelWidth} y2={height} />
      {rows.map((r, i) => {
        const y = i * rowHeight + 4;
        const w = Math.max(2, (r.revenue / max) * barSpace);
        // Long names are cut for the label only; the full name is in the tooltip and the table.
        const label = r.label.length > 22 ? `${r.label.slice(0, 21)}…` : r.label;
        return (
          <g key={r.key}>
            <title>{`${r.label}: ${formatPKR(r.revenue)}, ${r.orders} orders, ${r.units} units`}</title>
            <text x={labelWidth - 6} y={y + 15} textAnchor="end">
              {label}
            </text>
            <rect className="bar" x={labelWidth + 1} y={y + 3} width={w} height={rowHeight - 8} rx={3} />
            <text x={labelWidth + w + 6} y={y + 15}>
              {formatNumber(Math.round(r.revenue))}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

/** The same numbers as a table, for screen readers: the bars alone carry no readable values. */
function DataTable({ rows, groupBy }: { rows: SummaryRow[]; groupBy: Grouping }) {
  return (
    <div className="sr-only">
      <table>
        <caption>{`Sales by ${groupBy}`}</caption>
        <thead>
          <tr>
            <th scope="col">{groupBy}</th>
            <th scope="col">Revenue</th>
            <th scope="col">Orders</th>
            <th scope="col">Units</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key}>
              <th scope="row">{r.label}</th>
              <td>{formatPKR(r.revenue)}</td>
              <td>{formatNumber(r.orders)}</td>
              <td>{formatNumber(r.units)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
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
        <div className="chart">
          <Bars rows={data.rows} />
          <DataTable rows={data.rows} groupBy={data.groupBy} />
          {data.groups > data.rows.length ? <p className="muted">Showing {data.rows.length} of {data.groups} groups.</p> : null}
        </div>
      )}
    </Shell>
  );
}

