/**
 * The CSV format bulk_import_orders accepts, and the checks on one row.
 *
 * One CSV row is one order with one product. The text comes from a file somebody typed or
 * exported, so every cell is untrusted: it is validated here and then travels to Postgres
 * only as a query parameter. A failure reason never repeats a cell's text, so nothing in a
 * file can smuggle instructions into a tool result.
 */

export const CSV_COLUMNS = ["order_date", "customer_id", "sku", "quantity", "unit_price"] as const;
export const CSV_HEADER = CSV_COLUMNS.join(",");
export const CSV_MAX_ROWS = 500;
// The CSV travels through the model's context, so it stays small (about 500 short rows).
export const CSV_MAX_CHARS = 40_000;

/** One data row as it was in the file: its number (1 is the first row under the header) and its cells. */
export interface RawRow {
  rowNo: number;
  cells: string[];
}

export interface ImportOrder {
  rowNo: number;
  orderDate: string;
  customerId: number;
  sku: string;
  quantity: number;
  unitPrice: number;
}

/** A problem with the whole file, in words the model can act on. */
export class CsvError extends Error {}

/** Splits CSV text into records, with "quoted, cells" and doubled quotes (RFC 4180). */
function records(text: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell.trim() === "") {
      cell = "";
      quoted = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      out.push(row);
      row = [];
      cell = "";
    } else if (ch !== "\r") cell += ch;
  }
  if (quoted) throw new CsvError("The CSV has a quoted cell that never ends.");
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    out.push(row);
  }
  return out.map((r) => r.map((c) => c.trim()));
}

/** Checks the header and size, and returns the data rows. Blank lines are skipped. */
export function parseCsv(csv: string): RawRow[] {
  if (csv.length > CSV_MAX_CHARS) throw new CsvError(`The CSV is too long: at most ${CSV_MAX_CHARS} characters. Split it into several imports.`);
  // A byte-order mark is common in files saved by spreadsheet programs.
  const all = records(csv.replace(/^﻿/, "")).filter((r) => r.some((c) => c !== ""));
  const header = (all[0] ?? []).map((c) => c.toLowerCase()).join(",");
  if (header !== CSV_HEADER) throw new CsvError(`The first line must be exactly this header: ${CSV_HEADER}`);
  const rows = all.slice(1);
  if (rows.length === 0) throw new CsvError("The CSV has a header but no orders under it.");
  if (rows.length > CSV_MAX_ROWS) throw new CsvError(`The CSV has ${rows.length} orders: at most ${CSV_MAX_ROWS} per import. Split it into several imports.`);
  return rows.map((cells, index) => ({ rowNo: index + 1, cells }));
}

const isRealDate = (s: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const date = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(s);
};

/** Today's date where Stockroom's customers are, the same clock create_order uses. */
export const todayInKarachi = (now = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Karachi" }).format(now);

/** Turns one raw row into an order, or says what is wrong with it. */
export function checkRow({ rowNo, cells }: RawRow, today = todayInKarachi()): ImportOrder | { rowNo: number; reason: string } {
  const bad = (reason: string) => ({ rowNo, reason });
  if (cells.length !== CSV_COLUMNS.length) return bad(`The row has ${cells.length} cells, not ${CSV_COLUMNS.length}.`);
  const [orderDate, customerId, sku, quantity, unitPrice] = cells as [string, string, string, string, string];
  if (!isRealDate(orderDate) || orderDate < "2000-01-01") return bad("order_date is not a real date written as YYYY-MM-DD.");
  if (orderDate > today) return bad("order_date is in the future.");
  if (!/^[1-9]\d{0,8}$/.test(customerId)) return bad("customer_id is not a positive whole number.");
  if (!/^SKU-\d{3,6}$/.test(sku)) return bad("sku is not a product code such as SKU-007.");
  if (!/^[1-9]\d{0,3}$/.test(quantity) || Number(quantity) > 1000) return bad("quantity is not a whole number from 1 to 1000.");
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(unitPrice)) return bad("unit_price is not an amount such as 450 or 450.50.");
  return { rowNo, orderDate, customerId: Number(customerId), sku, quantity: Number(quantity), unitPrice: Number(unitPrice) };
}
