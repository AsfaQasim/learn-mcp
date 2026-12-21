import { beforeEach, describe, expect, it } from "vitest";
import { DashboardSchema, StockPageSchema } from "../src/inventory";
import { newCaller, type Caller } from "./callers";
import { asCaller, callTool, textOf } from "./mcp";
import { seed } from "./pg";

/** The stock tools. Every number was worked out by hand from the grocer sample (scripts/lib/seed.ts). */

const call = (who: Caller, name: string, args: Record<string, unknown> = {}) => callTool(1, name, args, asCaller(who.accessToken));
async function ok<T = Record<string, unknown>>(who: Caller, name: string, args: Record<string, unknown> = {}): Promise<T> {
  const reply = await call(who, name, args);
  expect(reply.result?.isError, textOf(reply)).toBeFalsy();
  return reply.result!.structuredContent as T;
}
const stockOf = async (who: Caller, sku: string) => (await ok<{ product: { inStock: number } }>(who, "get_product", { sku })).product.inStock;

let a: Caller;
beforeEach(async () => {
  a = await newCaller("stock");
  await seed(a, "grocer");
});

describe("show_stock", () => {
  it("adds the movements up, puts low ones first, and counts what is on order", async () => {
    const page = StockPageSchema.parse(await ok(a, "show_stock"));
    expect(page).toMatchObject({ currency: "PKR", total: 8, low: 4, nextOffset: null });
    // Furthest under the reorder point first: yogurt -24, milk -14, then juice and rice at -5.
    expect(page.products.map((p) => p.sku).slice(0, 4)).toEqual(["YOGURT-500", "MILK-001", "JUICE-001", "RICE-005"]);
    expect(page.products[1]).toMatchObject({ inStock: 26, onOrder: 120, reorderPoint: 40, low: true, supplier: "Margalla Dairy", unitCost: 265 });
  });

  it("searches, filters, pages, and takes a wildcard as a letter", async () => {
    const found = async (args: object) => StockPageSchema.parse(await ok(a, "show_stock", { ...args }));
    expect((await found({ search: "indus" })).products.map((p) => p.sku)).toEqual(["JUICE-001", "WATER-006"]);
    expect((await found({ low_only: true })).total).toBe(4);
    expect((await found({ search: "%" })).total).toBe(0);
    const first = await found({ limit: 5 });
    expect(first.nextOffset).toBe(5);
    const second = await found({ limit: 5, offset: 5 });
    expect(second).toMatchObject({ total: 8, nextOffset: null });
    expect(new Set([...first.products, ...second.products].map((p) => p.sku)).size).toBe(8);
  });

  it("tells an empty company what to do first", async () => {
    const empty = await newCaller("empty");
    expect(textOf(await call(empty, "show_stock"))).toContain("add_supplier");
  });
});

describe("record_stock_movement", () => {
  it("books sales, returns, damage and counts", async () => {
    expect(await ok(a, "record_stock_movement", { sku: "rice-005", kind: "sale", quantity: 5 })).toMatchObject({ before: 15, product: { inStock: 10, low: true } });
    expect(await ok(a, "record_stock_movement", { sku: "RICE-005", kind: "return", quantity: 2 })).toMatchObject({ product: { inStock: 12 } });
    expect(await ok(a, "record_stock_movement", { sku: "RICE-005", kind: "damage", quantity: 1, note: "torn bag" })).toMatchObject({ product: { inStock: 11 } });
    expect(await ok(a, "record_stock_movement", { sku: "RICE-005", kind: "count", quantity: 30 })).toMatchObject({ before: 11, product: { inStock: 30, low: false } });
    const { movements } = await ok<{ movements: { kind: string; quantity: number; note: string }[] }>(a, "get_product", { sku: "RICE-005" });
    expect(movements.slice(0, 4).map((m) => [m.kind, m.quantity])).toEqual([["count", 19], ["damage", -1], ["return", 2], ["sale", -5]]);
    expect(movements[1]!.note).toBe("torn bag");
  });

  it("never goes below zero, and says what is there", async () => {
    const reply = await call(a, "record_stock_movement", { sku: "RICE-005", kind: "sale", quantity: 16 });
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("has 15 bag in stock");
    expect((await call(a, "record_stock_movement", { sku: "NOPE-1", kind: "sale", quantity: 1 })).result?.isError).toBe(true);
    expect((await call(a, "record_stock_movement", { sku: "RICE-005", kind: "sale", quantity: 0 })).result?.isError).toBe(true);
    expect(await stockOf(a, "RICE-005")).toBe(15);
  });

  it("two people cannot sell the same last units at the same moment", async () => {
    const replies = await Promise.all([1, 2, 3].map(() => call(a, "record_stock_movement", { sku: "RICE-005", kind: "sale", quantity: 10 })));
    expect(replies.filter((r) => !r.result?.isError)).toHaveLength(1);
    expect(await stockOf(a, "RICE-005")).toBe(5);
  });
});

describe("the catalogue", () => {
  it("a manager adds a supplier and a product with its opening stock", async () => {
    const supplier = await ok<{ supplierId: number }>(a, "add_supplier", { name: "Sahil Snacks", lead_time_days: 4 });
    expect(supplier.supplierId).toBe(4);
    const product = { sku: "CHIPS-050", name: "Salted chips 50 g", supplier_number: 4, unit_cost: 45.5, reorder_point: 40, reorder_quantity: 100, opening_stock: 90 };
    expect(await ok(a, "add_product", product)).toMatchObject({ inStock: 90, low: false, unitCost: 45.5 });
    for (const [name, args] of [
      ["add_product", product],
      ["add_product", { ...product, sku: "CHIPS-051", supplier_number: 99 }],
      ["add_supplier", { name: "Sahil Snacks" }],
    ] as const) {
      const reply = await call(a, name, args);
      expect(reply.result?.isError).toBe(true);
      expect(textOf(reply)).toContain("Nothing was changed");
    }
    expect((await ok<{ suppliers: { name: string; products: number }[] }>(a, "list_suppliers")).suppliers.find((s) => s.name === "Sahil Snacks")?.products).toBe(1);
  });
});

describe("show_inventory_dashboard", () => {
  it("builds the parts in the order that was asked for, with the right figures", async () => {
    const { sections } = DashboardSchema.parse(await ok(a, "show_inventory_dashboard", { sections: ["open_orders", "key_figures", "value_by_supplier", "low_stock"] }));
    expect(sections.map((s) => s.id)).toEqual(["open_orders", "key_figures", "value_by_supplier", "low_stock"]);
    const [orders, figures, value, low] = sections;
    expect(orders!.kind === "table" && orders!.rows.map((r) => [r.orderNo, r.status, r.total])).toEqual([["PO-0002", "awaiting approval", 128000], ["PO-0001", "approved", 31800]]);
    expect(figures!.kind === "kpis" && figures!.cards.map((c) => c.value)).toEqual([166870, 8, 4, 1]);
    expect(value!.kind === "chart" && value!.rows.map((r) => [r.label, r.value])).toEqual([["Punjab Dry Foods", 107770], ["Indus Drinks", 38170], ["Margalla Dairy", 20930]]);
    expect(low!.kind === "table" && low!.rows).toHaveLength(4);
  });

  it("refuses no parts, too many and the same part twice", async () => {
    for (const sections of [[], ["key_figures", "key_figures"], ["key_figures", "low_stock", "value_by_supplier", "open_orders", "recent_movements"], ["forecast"]]) {
      const reply = await call(a, "show_inventory_dashboard", { sections });
      expect(reply.error !== undefined || reply.result?.isError === true, JSON.stringify(sections)).toBe(true);
    }
  });
});
