import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { ReorderFormSchema, suggestedQuantity, type Order } from "../src/orders";
import { DRAFT_TTL_MS, userStateOf, WRITE_LIMIT, type UserState } from "../src/user-state";
import { newCaller, type Caller } from "./callers";
import { asCaller, callOnce, callTool, textOf } from "./mcp";
import { peekClaims } from "./oauth-flow";
import { orgOf, seed, withTestDb } from "./pg";

/** Purchase orders: the form, the draft, and the way from a request to the shelf. */

const call = (who: Caller, name: string, args: Record<string, unknown> = {}) => callTool(1, name, args, asCaller(who.accessToken));
async function ok<T = Order>(who: Caller, name: string, args: Record<string, unknown> = {}): Promise<T> {
  const reply = await call(who, name, args);
  expect(reply.result?.isError, textOf(reply)).toBeFalsy();
  return reply.result!.structuredContent as T;
}
async function refused(who: Caller, name: string, args: Record<string, unknown>, text: string | RegExp): Promise<void> {
  const reply = await call(who, name, args);
  expect(reply.result?.isError).toBe(true);
  expect(textOf(reply)).toMatch(text);
}
const stockOf = async (who: Caller, sku: string) => (await ok<{ product: { inStock: number } }>(who, "get_product", { sku })).product.inStock;
const userOf = (who: Caller) => String(peekClaims(who.accessToken).sub);
const setRole = (who: Caller, role: string) => env.AUTH_DB.prepare('UPDATE "member" SET "role" = ?1 WHERE "userId" = ?2 AND "organizationId" = ?3').bind(role, userOf(who), orgOf(who)).run();
const ordersIn = (who: Caller) => withTestDb(async (c) => (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM purchase_orders WHERE org_id = $1", [orgOf(who)])).rows[0]!.n);

let a: Caller;
beforeEach(async () => {
  a = await newCaller("orders");
  await seed(a, "grocer");
});

describe("the reorder form", () => {
  it("suggests what is low and not on its way yet, suppliers with a need first", async () => {
    const form = ReorderFormSchema.parse(await ok(a, "open_reorder_form"));
    const wanted = form.suppliers.flatMap((s) => s.products.filter((p) => p.suggested > 0).map((p) => [s.name, p.sku, p.suggested]));
    // Milk and rice are low too, but enough is on order.
    expect(wanted).toEqual([["Indus Drinks", "JUICE-001", 72], ["Margalla Dairy", "YOGURT-500", 60]]);
    expect(form.suppliers.at(-1)!.name).toBe("Punjab Dry Foods");
  });

  it("always suggests enough to get over the reorder point", () => {
    expect(suggestedQuantity({ inStock: 0, onOrder: 0, reorderPoint: 100, reorderQuantity: 10 })).toBe(101);
    expect(suggestedQuantity({ inStock: 10, onOrder: 0, reorderPoint: 10, reorderQuantity: 5 })).toBe(5);
    expect(suggestedQuantity({ inStock: 11, onOrder: 0, reorderPoint: 10, reorderQuantity: 5 })).toBe(0);
  });
});

describe("an order's way", () => {
  it("is created, approved and delivered, and only the delivery changes the stock", async () => {
    const order = await ok(a, "create_purchase_order", { items: [{ sku: "YOGURT-500", quantity: 60 }, { sku: "BUTTER-200", quantity: 3 }], note: "Ring the bell" });
    expect(order).toMatchObject({ orderNo: "PO-0003", status: "awaiting_approval", supplier: "Margalla Dairy", total: 12360, expected: null, note: "Ring the bell" });
    await refused(a, "receive_delivery", { order_no: "PO-0003" }, /not approved it yet/);
    expect(await ok(a, "approve_purchase_order", { order_no: "PO-0003" })).toMatchObject({ status: "approved" });
    await refused(a, "approve_purchase_order", { order_no: "PO-0003" }, /is approved/);
    expect(await stockOf(a, "YOGURT-500")).toBe(0);

    const done = await ok(a, "receive_delivery", { order_no: "po-0003" });
    expect(done.status).toBe("received");
    expect(done.receivedAt).not.toBeNull();
    expect(await stockOf(a, "YOGURT-500")).toBe(60);
    await refused(a, "receive_delivery", { order_no: "PO-0003" }, /booked already/);
    await refused(a, "cancel_purchase_order", { order_no: "PO-0003" }, /is received/);
    expect(await stockOf(a, "YOGURT-500")).toBe(60);
  });

  it("two people who book the same delivery at once book it once", async () => {
    const replies = await Promise.all([1, 2].map(() => call(a, "receive_delivery", { order_no: "PO-0001" })));
    expect(replies.filter((r) => !r.result?.isError)).toHaveLength(1);
    expect(await stockOf(a, "MILK-001")).toBe(146);
  });

  it("asks before approving, cancelling and receiving, and names the order", async () => {
    for (const [name, order_no] of [["approve_purchase_order", "PO-0002"], ["cancel_purchase_order", "PO-0002"], ["receive_delivery", "PO-0001"]] as const) {
      const reply = await callOnce(1, name, { order_no }, asCaller(a.accessToken));
      expect(textOf(reply)).toMatch(/^NOT DONE YET/);
      expect(textOf(reply)).toContain(order_no);
    }
    expect(await ok(a, "show_purchase_order", { order_no: "PO-0002" })).toMatchObject({ status: "awaiting_approval", total: 128000 });
    expect((await ok(a, "cancel_purchase_order", { order_no: "PO-0002" })).status).toBe("cancelled");
  });

  it("keeps the price of the day it was made", async () => {
    await withTestDb((c) => c.query("UPDATE products SET unit_cost = 999 WHERE org_id = $1 AND sku = 'MILK-001'", [orgOf(a)]));
    expect((await ok(a, "show_purchase_order", { order_no: "PO-0001" })).total).toBe(31800);
  });

  it("refuses two suppliers, a product twice, an unknown one, and an order over the limit", async () => {
    const before = await ordersIn(a);
    await refused(a, "create_purchase_order", { items: [{ sku: "YOGURT-500", quantity: 1 }, { sku: "JUICE-001", quantity: 1 }] }, /one supplier/);
    await refused(a, "create_purchase_order", { items: [{ sku: "YOGURT-500", quantity: 1 }, { sku: "yogurt-500", quantity: 1 }] }, /twice/);
    await refused(a, "create_purchase_order", { items: [{ sku: "NOPE-1", quantity: 1 }] }, /no product NOPE-1/);
    await ok(a, "update_company_settings", { order_limit: 10000 });
    await refused(a, "create_purchase_order", { items: [{ sku: "YOGURT-500", quantity: 60 }] }, /worth 10800 PKR, over your company's limit of 10000/);
    expect(await ordersIn(a)).toBe(before);
  });

  it("staff order and receive; only a manager approves, cancels and changes the catalogue", async () => {
    await setRole(a, "member");
    expect((await ok(a, "create_purchase_order", { items: [{ sku: "JUICE-001", quantity: 72 }] })).status).toBe("awaiting_approval");
    expect((await ok(a, "receive_delivery", { order_no: "PO-0001" })).status).toBe("received");
    for (const [name, args] of [
      ["approve_purchase_order", { order_no: "PO-0002" }],
      ["cancel_purchase_order", { order_no: "PO-0002" }],
      ["add_supplier", { name: "X" }],
      ["update_company_settings", { order_limit: 0 }],
    ] as const) {
      await refused(a, name, args, /only a manager/);
    }
    expect((await ok(a, "show_purchase_order", { order_no: "PO-0002" })).status).toBe("awaiting_approval");
  });
});

describe("the draft", () => {
  const stateOf = (who: Caller) => userStateOf(env.USER_STATE, { orgId: orgOf(who), userId: userOf(who) });

  it("grows over several messages, becomes one order, and is gone", async () => {
    await ok(a, "add_to_order_draft", { items: [{ sku: "RICE-005", quantity: 10 }] });
    const draft = await ok<{ supplier: string; estimatedTotal: number; lines: { quantity: number }[] }>(a, "add_to_order_draft", { items: [{ sku: "RICE-005", quantity: 5 }, { sku: "LENTIL-001", quantity: 4 }] });
    expect(draft).toMatchObject({ supplier: "Punjab Dry Foods", estimatedTotal: 29110 });
    expect(draft.lines.map((l) => l.quantity)).toEqual([15, 4]);
    await refused(a, "add_to_order_draft", { items: [{ sku: "JUICE-001", quantity: 1 }] }, /one supplier/);
    expect(await ok(a, "submit_order_draft", { note: "weekly" })).toMatchObject({ orderNo: "PO-0003", total: 29110, note: "weekly" });
    expect(await ok(a, "view_order_draft")).toMatchObject({ supplier: null, lines: [] });
    await refused(a, "submit_order_draft", {}, /no order draft/);
  });

  it("becomes one order at most: sent twice at once, and sent again after a lost answer", async () => {
    await ok(a, "add_to_order_draft", { items: [{ sku: "RICE-005", quantity: 10 }] });
    const draft = (await stateOf(a).getDraft())!;
    const before = await ordersIn(a);
    await Promise.all([call(a, "submit_order_draft"), call(a, "submit_order_draft")]);
    expect(await ordersIn(a)).toBe(before + 1);

    // The order was saved, but the answer was lost and the draft is still there.
    const bring = (version: number) =>
      runInDurableObject(stateOf(a), (_: UserState, state) => {
        state.storage.sql.exec("INSERT OR REPLACE INTO draft (one, id, supplier, lines, version, updated_at) VALUES (1, ?, ?, ?, ?, ?)", draft.id, draft.supplier, JSON.stringify(draft.lines), version, Date.now());
      });
    await bring(draft.version);
    expect((await ok(a, "submit_order_draft")).orderNo).toBe("PO-0003");
    expect(await ordersIn(a)).toBe(before + 1);
    // And when it was changed after that, the user is told, not given a second order with the same products.
    await bring(draft.version + 1);
    await refused(a, "submit_order_draft", {}, /already sent as PO-0003/);
    expect(await ordersIn(a)).toBe(before + 1);
  });

  it("is thrown away after a day, and not before", async () => {
    await ok(a, "add_to_order_draft", { items: [{ sku: "RICE-005", quantity: 10 }] });
    expect(await runDurableObjectAlarm(stateOf(a))).toBe(true);
    expect(await stateOf(a).getDraft()).not.toBeNull();
    await runInDurableObject(stateOf(a), (_: UserState, state) => void state.storage.sql.exec("UPDATE draft SET updated_at = ?", Date.now() - DRAFT_TTL_MS));
    await runDurableObjectAlarm(stateOf(a));
    expect(await stateOf(a).getDraft()).toBeNull();
  });

  it("limits changes to 20 a minute, for this user only, and reading goes on", async () => {
    for (let i = 0; i < WRITE_LIMIT; i += 1) await stateOf(a).checkWrite();
    await refused(a, "record_stock_movement", { sku: "RICE-005", kind: "sale", quantity: 1 }, /Rate limit reached/);
    expect(await stockOf(a, "RICE-005")).toBe(15);
    const b = await newCaller("other");
    await seed(b, "pharmacy");
    await ok(b, "record_stock_movement", { sku: "MASK-050", kind: "sale", quantity: 1 });
  });
});
