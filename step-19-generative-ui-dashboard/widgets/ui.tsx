/**
 * The widget library (step 19): five parts that every Stockroom widget is made of.
 *
 *   KpiCards   a few single numbers, each with its change. For "how did we do?"
 *   DataTable  rows with several facts each. For "which orders?", "what is in it?"
 *   BarChart   one number per group. For "which is biggest?", "is it growing?"
 *   Form       labelled inputs (Field) and what went wrong. For entering data, never for showing it
 *   Report     a finished sales report, or how far it has come
 *
 * All parts take the same props: a `title`, an optional `note` under it, and their content. `bare` hides the title where the widget around the part already shows it.
 * Colours, fonts and spacing come only from styles.css, which follows the host's theme.
 *
 * Text goes through React, which shows it as text: a customer called "<script>" stays a name.
 */
import type { ReactNode } from "react";
import { formatNumber, formatPKR, isNumber, isObject, isString } from "./shared";

interface PartProps {
  title: string;
  note?: string | null;
  bare?: boolean;
}

function Part({ title, note, bare, children }: PartProps & { children?: ReactNode }) {
  return (
    <section className="part" aria-label={title}>
      {bare ? null : <h2>{title}</h2>}
      {children}
      {note ? <p className="muted">{note}</p> : null}
    </section>
  );
}

/** A part with nothing to show but a sentence. */
export function Notice({ title, note }: { title: string; note: string }) {
  return (
    <Part title={title}>
      <p className="notice">{note}</p>
    </Part>
  );
}

// --------------------------------------------------------------------- KpiCards

export interface Kpi {
  label: string;
  value: number;
  unit: "PKR" | "count";
  /** "up 4.2%", or null when there is nothing to compare with. */
  change: string | null;
}

export function KpiCards({ cards, ...part }: PartProps & { cards: Kpi[] }) {
  return (
    <Part {...part}>
      <dl className="kpis">
        {cards.map((c) => (
          <div className="kpi" key={c.label}>
            <dt className="muted">{c.label}</dt>
            <dd>
              <strong>{c.unit === "PKR" ? formatPKR(c.value) : formatNumber(c.value)}</strong>
              {/* Words, not only a colour or an arrow: they can be read aloud. */}
              {c.change ? <span className="muted"> {c.change}</span> : null}
            </dd>
          </div>
        ))}
      </dl>
    </Part>
  );
}

// -------------------------------------------------------------------- DataTable

export interface Column {
  key: string;
  label: string;
  numeric: boolean;
}
export type Row = Record<string, unknown>;

const cell = (value: unknown) => (isNumber(value) ? formatNumber(value) : isString(value) ? value : "");

export function DataTable({ columns, rows, ...part }: PartProps & { columns: Column[]; rows: Row[] }) {
  return (
    <Part {...part}>
      {rows.length === 0 ? null : (
        // Focusable, so the keyboard can scroll it.
        <div className="scroll" tabIndex={0} role="region" aria-label={part.title}>
          <table>
            <caption className="sr-only">{part.title}</caption>
            <thead>
              <tr>
                {columns.map((c) => (
                  <th key={c.key} scope="col" className={c.numeric ? "num" : undefined}>
                    {c.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, i) => (
                <tr key={i}>
                  {columns.map((c) => (
                    <td key={c.key} className={c.numeric ? "num" : undefined}>
                      {cell(row[c.key])}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Part>
  );
}

// --------------------------------------------------------------------- BarChart

export interface Bar {
  key: string;
  label: string;
  /** PKR. */
  value: number;
  detail?: string;
}

/** Horizontal bars in plain SVG: no chart library, so nothing to load from outside. */
export function BarChart({ rows, ...part }: PartProps & { rows: Bar[] }) {
  const max = Math.max(...rows.map((r) => r.value), 1);
  const rowHeight = 26;
  const labelWidth = 150;
  const width = 560;
  const barSpace = width - labelWidth - 90;
  const height = rows.length * rowHeight + 8;
  return (
    <Part {...part}>
      {rows.length === 0 ? null : (
        <div className="chart">
          {/* Hidden from screen readers, which get the same numbers as a list below. */}
          <svg viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
            <line className="axis" x1={labelWidth} y1={0} x2={labelWidth} y2={height} />
            {rows.map((r, i) => {
              const y = i * rowHeight + 4;
              const w = Math.max(2, (r.value / max) * barSpace);
              // Long names are cut for the label only; the full name is in the tooltip and the list.
              const label = r.label.length > 22 ? `${r.label.slice(0, 21)}…` : r.label;
              return (
                <g key={r.key}>
                  <title>{`${r.label}: ${formatPKR(r.value)}${r.detail ? `, ${r.detail}` : ""}`}</title>
                  <text x={labelWidth - 6} y={y + 15} textAnchor="end">
                    {label}
                  </text>
                  <rect className="bar" x={labelWidth + 1} y={y + 3} width={w} height={rowHeight - 8} rx={3} />
                  <text x={labelWidth + w + 6} y={y + 15}>
                    {formatNumber(Math.round(r.value))}
                  </text>
                </g>
              );
            })}
          </svg>
          <ul className="sr-only">
            {rows.map((r) => (
              <li key={r.key}>{`${r.label}: ${formatPKR(r.value)}${r.detail ? `, ${r.detail}` : ""}`}</li>
            ))}
          </ul>
        </div>
      )}
    </Part>
  );
}

// ------------------------------------------------------------------------- Form

/** A form: its fields, its buttons, and the message when sending it failed. */
export function Form({ onSubmit, error, children, ...part }: PartProps & { onSubmit: () => void; error?: string | null; children: ReactNode }) {
  return (
    <Part {...part}>
      <form
        onSubmit={(e) => {
          // The widget sends the data itself, through the host. The page must not reload.
          e.preventDefault();
          onSubmit();
        }}
      >
        {children}
        {error ? (
          <p className="error" role="alert">
            {error}
          </p>
        ) : null}
      </form>
    </Part>
  );
}

/** A label tied to its input. `id` must be the input's own id. */
export function Field({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children}
    </div>
  );
}

// ----------------------------------------------------------------------- Report

const STATUSES = ["running", "waiting_confirmation", "waiting_approval", "published", "refused", "failed", "cancelled"] as const;
type Status = (typeof STATUSES)[number];

interface Line {
  key: string;
  label: string;
  orders: number;
  units: number;
  revenue: number;
}
interface ReportSummary {
  totals: { orders: number; units: number; revenue: number };
  months: Line[];
  topProducts: Line[];
  topCustomers: Line[];
}
export interface ReportData {
  reportId: string;
  from: string;
  to: string;
  status: Status;
  step: string;
  ordersRead: number;
  expectedOrders: number | null;
  error: string | null;
  summary: ReportSummary | null;
}

function lines(value: unknown): Line[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (l): l is Line => isObject(l) && isString(l.key) && isString(l.label) && isNumber(l.orders) && isNumber(l.units) && isNumber(l.revenue),
  );
}

function parseSummary(value: unknown): ReportSummary | null {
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

export function parseReport(value: unknown): ReportData | null {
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

const LINE_COLUMNS: Column[] = [
  { key: "label", label: "Name", numeric: false },
  { key: "units", label: "Units", numeric: true },
  { key: "revenue", label: "Revenue (PKR)", numeric: true },
];
const asRows = (all: Line[]): Row[] => all.map(({ label, units, revenue }) => ({ label, units, revenue }));

export function Report({ report: r, ...part }: PartProps & { report: ReportData }) {
  const known = r.expectedOrders !== null && r.expectedOrders > 0;
  return (
    <Part {...part}>
      <p role="status" className={r.status === "published" ? "success" : r.status === "failed" ? "error" : undefined}>
        {HEADLINE[r.status]}
        {r.status === "running" ? `: ${r.step}, ${formatNumber(r.ordersRead)} orders read` : ""}
      </p>
      {r.status === "running" ? (
        // With no known size the bar only says "busy": it never invents a percentage.
        <progress aria-label="Orders read" max={known ? r.expectedOrders! : undefined} value={known ? Math.min(r.ordersRead, r.expectedOrders!) : undefined} />
      ) : null}
      {r.status === "waiting_confirmation" ? (
        <p className="notice">This report covers {formatNumber(r.expectedOrders ?? 0)} orders. Confirm it in the form your chat app shows.</p>
      ) : null}
      {r.error ? <p className="notice">{r.error}</p> : null}
      {r.summary ? (
        <>
          <p>
            <strong>{formatPKR(r.summary.totals.revenue)}</strong> from {formatNumber(r.summary.totals.orders)} orders, {formatNumber(r.summary.totals.units)} units.
          </p>
          {r.summary.months.length > 0 ? <DataTable title="By month" columns={LINE_COLUMNS} rows={asRows(r.summary.months)} /> : null}
          <div className="columns">
            {r.summary.topProducts.length > 0 ? <DataTable title="Top products" columns={LINE_COLUMNS} rows={asRows(r.summary.topProducts)} /> : null}
            {r.summary.topCustomers.length > 0 ? <DataTable title="Top customers" columns={LINE_COLUMNS} rows={asRows(r.summary.topCustomers)} /> : null}
          </div>
        </>
      ) : null}
    </Part>
  );
}
