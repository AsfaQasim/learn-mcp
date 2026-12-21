/**
 * The widget library: four parts that every Stockroom widget is made of.
 *
 *   KpiCards   a few single numbers. For "how did we do?"
 *   DataTable  rows with several facts each. For "which orders?", "what is in it?"
 *   BarChart   one number per group. For "which is biggest?", "is it growing?"
 *   Field      a labelled input of a form. For entering data, never for showing it
 *
 * All parts that show data take the same props: a `title`, an optional `note` under it, and
 * their data. `bare` hides the title where the widget around the part already shows it.
 * Colours, fonts and spacing come only from styles.css, which follows the host's theme.
 *
 * Text goes through React, which shows it as text: a customer called "<script>" stays a name.
 */
import type { ReactNode } from "react";
import { formatMoney, formatNumber, isNumber, isString } from "./shared";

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

// --------------------------------------------------------------------- KpiCards

export interface Kpi {
  label: string;
  value: number;
  /** The currency, or "" for a count. */
  unit: string;
}

export function KpiCards({ cards, ...part }: PartProps & { cards: Kpi[] }) {
  return (
    <Part {...part}>
      <dl className="kpis">
        {cards.map((c) => (
          <div className="kpi" key={c.label}>
            <dt className="muted">{c.label}</dt>
            <dd>
              <strong>{formatMoney(c.value, c.unit)}</strong>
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
  value: number;
}

/** Horizontal bars in plain SVG: no chart library, so nothing to load from outside. */
export function BarChart({ rows, unit, ...part }: PartProps & { rows: Bar[]; unit: string }) {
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
                  <title>{`${r.label}: ${formatMoney(r.value, unit)}`}</title>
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
              <li key={r.key}>{`${r.label}: ${formatMoney(r.value, unit)}`}</li>
            ))}
          </ul>
        </div>
      )}
    </Part>
  );
}

// ------------------------------------------------------------------------ Field

/** A label tied to its input. `id` must be the input's own id. */
export function Field({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children}
    </div>
  );
}
