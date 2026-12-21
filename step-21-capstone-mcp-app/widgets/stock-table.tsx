/** StockTable: the widget for show_stock. Search and paging call the same tool again, through the host. */
import { useState } from "react";
import { callTool, isNumber, isObject, isString, Shell, useToolData, Waiting } from "./shared";
import { DataTable, type Row } from "./ui";

interface Stock {
  total: number;
  low: number;
  products: Row[];
  nextOffset: number | null;
}
function parse(value: unknown): Stock | null {
  if (!isObject(value) || !isNumber(value.total) || !isNumber(value.low) || !Array.isArray(value.products)) return null;
  // The state in words, not only a colour: it can be read aloud.
  const products = value.products.filter(isObject).map((p) => ({ ...p, state: p.low === true ? "Low" : "OK" }));
  return { total: value.total, low: value.low, products, nextOffset: isNumber(value.nextOffset) ? value.nextOffset : null };
}

const COLUMNS = [
  { key: "product", label: "Product", numeric: false },
  { key: "sku", label: "SKU", numeric: false },
  { key: "inStock", label: "In stock", numeric: true },
  { key: "unit", label: "Unit", numeric: false },
  { key: "state", label: "State", numeric: false },
  { key: "reorderPoint", label: "Reorder at", numeric: true },
  { key: "onOrder", label: "On order", numeric: true },
  { key: "supplier", label: "Supplier", numeric: false },
];

export function StockTable() {
  const { app, isConnected, connectError, data, input, problem, accept, setProblem } = useToolData("StockTable", parse);
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState<string | null>(null);
  const [lowOnly, setLowOnly] = useState<boolean | null>(null);
  if (!data) return <Waiting connected={isConnected} error={connectError} problem={problem} />;

  // What the model asked for, until the user changes it here.
  const words = search ?? (isString(input?.search) ? input.search : "");
  const low = lowOnly ?? input?.low_only === true;
  const load = async (offset: number, onlyLow = low) => {
    if (!app) return;
    setBusy(true);
    try {
      accept(await callTool(app, "show_stock", { ...(words.trim() ? { search: words.trim() } : {}), low_only: onlyLow, offset }));
    } catch {
      setProblem("The stock could not be loaded. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Shell title="Stock" subtitle={`${data.total} products, ${data.low} low`}>
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          void load(0);
        }}
      >
        <input className="grow" aria-label="Search products" placeholder="Product, SKU or supplier" maxLength={60} value={words} onChange={(e) => setSearch(e.target.value)} disabled={busy} />
        <button type="submit" disabled={busy}>Search</button>
        <button
          type="button"
          aria-pressed={low}
          disabled={busy}
          onClick={() => {
            setLowOnly(!low);
            void load(0, !low);
          }}
        >
          Low only
        </button>
      </form>
      {problem ? <p className="error" role="alert">{problem}</p> : null}
      {data.products.length === 0 ? <p className="notice">No products match.</p> : <DataTable bare title="Stock" columns={COLUMNS} rows={data.products} />}
      <div className="row">
        <button type="button" disabled={busy || data.nextOffset === null} onClick={() => void load(data.nextOffset ?? 0)}>Next page</button>
        <span className="muted" role="status">{busy ? "Loading…" : data.nextOffset === null ? "Last page" : ""}</span>
      </div>
    </Shell>
  );
}
