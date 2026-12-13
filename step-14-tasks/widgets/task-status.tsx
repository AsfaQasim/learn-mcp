/**
 * TaskStatus: the widget for generate_sales_report and get_report_status (step 14).
 *
 * It shows a report's progress and then the report itself. While the report is being built it
 * asks get_report_status again every few seconds, through the host, so the user sees real
 * stages (orders read so far), not a timer. In an app with MCP tasks the host follows the task
 * on its own and hands this widget the finished report.
 *
 * The widget has no Cancel button: cancelling is the task protocol's job (tasks/cancel), which
 * the chat app sends, and a widget can only call this server's tools.
 */
import { useEffect } from "react";
import { callTool, formatNumber, formatPKR, isNumber, isObject, isString, Shell, useToolData, Waiting } from "./shared";

// Often enough to feel live; a hidden or forgotten widget stops after about five minutes.
const POLL_MS = 3000;
const MAX_POLLS = 100;

const STATUSES = ["running", "waiting_confirmation", "waiting_approval", "published", "refused", "failed", "cancelled"] as const;
type Status = (typeof STATUSES)[number];

interface Line {
  key: string;
  label: string;
  orders: number;
  units: number;
  revenue: number;
}
interface Summary {
  totals: { orders: number; units: number; revenue: number };
  months: Line[];
  topProducts: Line[];
  topCustomers: Line[];
}
interface Report {
  reportId: string;
  from: string;
  to: string;
  status: Status;
  step: string;
  ordersRead: number;
  expectedOrders: number | null;
  error: string | null;
  summary: Summary | null;
}

function lines(value: unknown): Line[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (l): l is Line => isObject(l) && isString(l.key) && isString(l.label) && isNumber(l.orders) && isNumber(l.units) && isNumber(l.revenue),
  );
}

function parseSummary(value: unknown): Summary | null {
  if (!isObject(value) || !isObject(value.totals)) return null;
  const t = value.totals;
  if (!isNumber(t.orders) || !isNumber(t.units) || !isNumber(t.revenue)) return null;
  return {
    totals: { orders: t.orders, units: t.units, revenue: t.revenue },
    months: lines(value.months),
    topProducts: lines(value.topProducts),
    topCustomers: lines(value.topCustomers),
  };
}

function parseReport(value: unknown): Report | null {
  if (!isObject(value) || !isString(value.reportId) || !isString(value.from) || !isString(value.to)) return null;
  const status = STATUSES.find((s) => s === value.status);
  if (!status) return null;
  return {
    reportId: value.reportId,
    from: value.from,
    to: value.to,
    status,
    step: isString(value.step) ? value.step : "",
    ordersRead: isNumber(value.ordersRead) ? value.ordersRead : 0,
    expectedOrders: isNumber(value.expectedOrders) ? value.expectedOrders : null,
    error: isString(value.error) ? value.error : null,
    summary: parseSummary(value.summary),
  };
}

const HEADLINE: Record<Status, string> = {
  running: "Building the report",
  waiting_confirmation: "Waiting for your confirmation",
  waiting_approval: "Ready: waiting for an admin to approve it",
  published: "Published to your company",
  refused: "Not published",
  failed: "Could not be finished",
  cancelled: "Cancelled",
};

function Table({ title, rows }: { title: string; rows: Line[] }) {
  if (rows.length === 0) return null;
  return (
    <section>
      <h2>{title}</h2>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col" className="num">Units</th>
              <th scope="col" className="num">Revenue</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key}>
                <td>{r.label}</td>
                <td className="num">{formatNumber(r.units)}</td>
                <td className="num">{formatPKR(r.revenue)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export function TaskStatus() {
  const { app, isConnected, connectError, data, problem, accept, setProblem } = useToolData("TaskStatus", parseReport);
  const reportId = data?.reportId;
  const moving = data?.status === "running" || data?.status === "waiting_confirmation";

  useEffect(() => {
    if (!app || !reportId || !moving) return;
    let stopped = false;
    let polls = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const next = () => {
      if (!stopped && polls++ < MAX_POLLS) timer = setTimeout(ask, POLL_MS);
    };
    const ask = async () => {
      try {
        const result = await callTool(app, "get_report_status", { report_id: reportId });
        if (!stopped) accept(result);
      } catch (error) {
        if (!stopped) setProblem(`Could not check the report: ${error instanceof Error ? error.message : String(error)}`);
      }
      // One question at a time: the next one starts only after this one is answered.
      next();
    };
    next();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [app, reportId, moving, accept, setProblem]);

  if (!data) return <Waiting connected={isConnected} error={connectError} problem={problem} />;

  const known = data.expectedOrders !== null && data.expectedOrders > 0;
  return (
    <Shell title="Sales report" subtitle={`${data.from} to ${data.to}`}>
      <p role="status" className={data.status === "published" ? "success" : data.status === "failed" ? "error" : undefined}>
        {HEADLINE[data.status]}
        {data.status === "running" ? `: ${data.step}, ${formatNumber(data.ordersRead)} orders read` : ""}
      </p>
      {problem ? <p className="error" role="alert">{problem}</p> : null}
      {data.status === "running" ? (
        // With no known size the bar only says "busy": it never invents a percentage.
        <progress aria-label="Orders read" max={known ? data.expectedOrders! : undefined} value={known ? Math.min(data.ordersRead, data.expectedOrders!) : undefined} />
      ) : null}
      {data.status === "waiting_confirmation" ? (
        <p className="notice">This report covers {formatNumber(data.expectedOrders ?? 0)} orders. Confirm it in the form your chat app shows.</p>
      ) : null}
      {data.error ? <p className="notice">{data.error}</p> : null}
      {data.summary ? (
        <>
          <p>
            <strong>{formatPKR(data.summary.totals.revenue)}</strong> from {formatNumber(data.summary.totals.orders)} orders, {formatNumber(data.summary.totals.units)} units.
          </p>
          <Table title="By month" rows={data.summary.months} />
          <div className="columns">
            <Table title="Top products" rows={data.summary.topProducts} />
            <Table title="Top customers" rows={data.summary.topCustomers} />
          </div>
        </>
      ) : null}
    </Shell>
  );
}
