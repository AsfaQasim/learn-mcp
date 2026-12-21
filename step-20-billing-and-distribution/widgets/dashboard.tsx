/**
 * Dashboard: the widget for show_dashboard (step 19).
 *
 * The tool's result is a list of parts, in the order the model chose. Each part names its kind,
 * and this file only maps a kind to its component in the library. A kind it does not know, or
 * data in another shape, is left out: the widget never guesses, and never shows raw HTML.
 */
import { isNumber, isObject, isString, Shell, useToolData, Waiting } from "./shared";
import { BarChart, DataTable, KpiCards, Notice, parseReport, Report, type Bar, type Column, type Kpi, type ReportData, type Row } from "./ui";

type Part = { id: string; title: string; note: string | null } & (
  | { kind: "kpis"; cards: Kpi[] }
  | { kind: "chart"; rows: Bar[] }
  | { kind: "table"; columns: Column[]; rows: Row[] }
  | { kind: "report"; report: ReportData }
  | { kind: "notice" }
);
interface DashboardData {
  from: string | null;
  to: string | null;
  previous: { from: string; to: string } | null;
  parts: Part[];
}

const isKpi = (v: unknown): v is Kpi => isObject(v) && isString(v.label) && isNumber(v.value) && (v.unit === "PKR" || v.unit === "count") && (v.change === null || isString(v.change));
const isBar = (v: unknown): v is Bar => isObject(v) && isString(v.key) && isString(v.label) && isNumber(v.value);
const isColumn = (v: unknown): v is Column => isObject(v) && isString(v.key) && isString(v.label) && typeof v.numeric === "boolean";

function parsePart(v: unknown): Part | null {
  if (!isObject(v) || !isString(v.id) || !isString(v.title)) return null;
  const base = { id: v.id, title: v.title, note: isString(v.note) ? v.note : null };
  if (v.kind === "kpis" && Array.isArray(v.cards)) return { ...base, kind: "kpis", cards: v.cards.filter(isKpi) };
  if (v.kind === "chart" && Array.isArray(v.rows)) return { ...base, kind: "chart", rows: v.rows.filter(isBar) };
  if (v.kind === "table" && Array.isArray(v.columns) && Array.isArray(v.rows)) return { ...base, kind: "table", columns: v.columns.filter(isColumn), rows: v.rows.filter(isObject) };
  if (v.kind === "notice") return { ...base, kind: "notice" };
  const report = v.kind === "report" ? parseReport(v.report) : null;
  return report ? { ...base, kind: "report", report } : null;
}

function parseDashboard(value: unknown): DashboardData | null {
  if (!isObject(value) || !Array.isArray(value.sections)) return null;
  const p = value.previous;
  return {
    from: isString(value.from) ? value.from : null,
    to: isString(value.to) ? value.to : null,
    previous: isObject(p) && isString(p.from) && isString(p.to) ? { from: p.from, to: p.to } : null,
    parts: value.sections.map(parsePart).filter((x) => x !== null),
  };
}

function PartView({ part }: { part: Part }) {
  const { title, note } = part;
  switch (part.kind) {
    case "kpis":
      return <KpiCards title={title} note={note} cards={part.cards} />;
    case "chart":
      return <BarChart title={title} note={note} rows={part.rows} />;
    case "table":
      return <DataTable title={title} note={note} columns={part.columns} rows={part.rows} />;
    case "report":
      return <Report title={`${title}: ${part.report.from} to ${part.report.to}`} note={note} report={part.report} />;
    case "notice":
      return <Notice title={title} note={note ?? ""} />;
  }
}

export function Dashboard() {
  const { isConnected, connectError, data, problem } = useToolData("Dashboard", parseDashboard);
  if (!data) return <Waiting connected={isConnected} error={connectError} problem={problem} />;
  const period = data.from || data.to ? `${data.from ?? "the beginning"} to ${data.to ?? "today"}` : "All dates";
  return (
    <Shell title="Sales dashboard" subtitle={data.previous ? `${period}, compared with ${data.previous.from} to ${data.previous.to}` : period}>
      {problem ? <p className="error" role="alert">{problem}</p> : null}
      {data.parts.map((part) => (
        <PartView key={part.id} part={part} />
      ))}
    </Shell>
  );
}
