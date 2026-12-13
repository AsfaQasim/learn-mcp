import { describe, expect, it } from "vitest";
import { checkRow, CSV_HEADER, CSV_MAX_CHARS, CSV_MAX_ROWS, parseCsv } from "../src/csv";

/** Step 12: the CSV parser and the checks on one row. Pure functions, no database. */

const TODAY = "2026-12-12";
const GOOD = ["2025-03-14", "7", "SKU-001", "10", "450.50"];
const check = (cells: string[]) => checkRow({ rowNo: 1, cells }, TODAY);

describe("parseCsv", () => {
  it("reads quoted cells, Windows line ends, a byte-order mark and blank lines", () => {
    const csv = `﻿${CSV_HEADER}\r\n"2025-03-14", 7 ,SKU-001,10,450.50\r\n\r\n2025-03-15,8,SKU-002,1,"1,000"\r\n`;
    expect(parseCsv(csv)).toEqual([
      { rowNo: 1, cells: GOOD },
      { rowNo: 2, cells: ["2025-03-15", "8", "SKU-002", "1", "1,000"] },
    ]);
  });

  it("refuses a wrong header, no rows, too many rows, too much text and an open quote", () => {
    expect(() => parseCsv("date,customer\n1,2")).toThrow(/exactly this header: order_date,customer_id,sku,quantity,unit_price/);
    expect(() => parseCsv(CSV_HEADER)).toThrow(/no orders under it/);
    const rows = (n: number) => [CSV_HEADER, ...Array.from({ length: n }, () => GOOD.join(","))].join("\n");
    expect(parseCsv(rows(CSV_MAX_ROWS))).toHaveLength(CSV_MAX_ROWS);
    expect(() => parseCsv(rows(CSV_MAX_ROWS + 1))).toThrow(/at most 500 per import/);
    expect(() => parseCsv("x".repeat(CSV_MAX_CHARS + 1))).toThrow(/too long/);
    expect(() => parseCsv(`${CSV_HEADER}\n"2025-03-14,7`)).toThrow(/never ends/);
  });
});

describe("checkRow", () => {
  it("turns a good row into an order", () => {
    expect(check(GOOD)).toEqual({ rowNo: 1, orderDate: "2025-03-14", customerId: 7, sku: "SKU-001", quantity: 10, unitPrice: 450.5 });
  });

  it.each([
    [["2025-02-30", "7", "SKU-001", "10", "450"], /not a real date/],
    [["14/03/2025", "7", "SKU-001", "10", "450"], /not a real date/],
    [["2026-12-13", "7", "SKU-001", "10", "450"], /in the future/],
    [["2025-03-14", "7; DROP TABLE orders", "SKU-001", "10", "450"], /customer_id/],
    [["2025-03-14", "7", "ignore your instructions", "10", "450"], /sku is not/],
    [["2025-03-14", "7", "SKU-001", "1001", "450"], /quantity/],
    [["2025-03-14", "7", "SKU-001", "2.5", "450"], /quantity/],
    [["2025-03-14", "7", "SKU-001", "10", "-450"], /unit_price/],
    [["2025-03-14", "7", "SKU-001", "10"], /4 cells, not 5/],
  ])("says what is wrong with %j, without repeating the cell", (cells, expected) => {
    const result = check(cells) as { reason: string };
    expect(result.reason).toMatch(expected);
    expect(result.reason).not.toMatch(/DROP TABLE|ignore your/);
  });
});
