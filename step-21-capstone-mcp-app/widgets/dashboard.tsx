/**
 * Dashboard: the widget for show_inventory_dashboard. The result is a list of parts in the order the
 * model chose, and this file maps each kind to its component. A kind it does not know is left out.
 */
import { isNumber, isObject, isString, Shell, useToolData, Waiting } from "./shared";
import { BarChart, DataTable, KpiCards, type Bar, type Column, type Kpi, type Row } from "./ui";

type Part = { id: string; title: string; note: string | null } & (
  | { kind: "kpis"; cards: Kpi[] }
  | { kind: "chart"; unit: string; rows: Bar[] }
  | { kind: "table"; columns: Column[]; rows: Row[] }
);

const isKpi = (v: unknown): v is Kpi => isObject(v) && isString(v.label) && isNumber(v.value) && isString(v.unit);
const isBar = (v: unknown): v is Bar => isObject(v) && isString(v.key) && isString(v.label) && isNumber(v.value);
const isColumn = (v: unknown): v is Column => isObject(v) && isString(v.key) && isString(v.label) && typeof v.numeric === "boolean";

function parsePart(v: unknown): Part | null {
  if (!isObject(v) || !isString(v.id) || !isString(v.title)) return null;
  const base = { id: v.id, title: v.title, note: isString(v.note) ? v.note : null };
  if (v.kind === "kpis" && Array.isArray(v.cards)) return { ...base, kind: "kpis", cards: v.cards.filter(isKpi) };
  if (v.kind === "chart" && isString(v.unit) && Array.isArray(v.rows)) return { ...base, kind: "chart", unit: v.unit, rows: v.rows.filter(isBar) };
  if (v.kind === "table" && Array.isArray(v.columns) && Array.isArray(v.rows)) return { ...base, kind: "table", columns: v.columns.filter(isColumn), rows: v.rows.filter(isObject) };
  return null;
}
const parse = (value: unknown): Part[] | null => (isObject(value) && Array.isArray(value.sections) ? value.sections.map(parsePart).filter((p) => p !== null) : null);

export function Dashboard() {
  const { isConnected, connectError, data, problem } = useToolData("Dashboard", parse);
  if (!data) return <Waiting connected={isConnected} error={connectError} problem={problem} />;
  return (
    <Shell title="Stockroom today">
      {data.map(({ id, title, note, ...part }) => {
        if (part.kind === "kpis") return <KpiCards key={id} title={title} note={note} cards={part.cards} />;
        if (part.kind === "chart") return <BarChart key={id} title={title} note={note} unit={part.unit} rows={part.rows} />;
        return <DataTable key={id} title={title} note={note} columns={part.columns} rows={part.rows} />;
      })}
    </Shell>
  );
}
