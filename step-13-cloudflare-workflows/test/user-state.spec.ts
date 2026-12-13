import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { tenantObjectName } from "../src/tenant";
import { DRAFT_TTL_MS, userStateOf, WRITE_LIMIT, WRITE_WINDOW_MS, type UserState } from "../src/user-state";
import { callTool, getDefaultToken, textOf, type RpcReply } from "./mcp";
import { loadTinyCompany, orgOf, withTestDb } from "./pg";

/**
 * Step 11: the UserState Durable Object (the draft order and the write rate limit), first
 * on its own (RPC straight to the object), then through the real Worker's MCP tools.
 * Tenant isolation of the object names is in test/tenancy/user-state-isolation.spec.ts.
 */

/** An object for a made-up user in a made-up company, so each test starts empty. */
const freshObject = () => userStateOf(env.USER_STATE, { orgId: `org${crypto.randomUUID().slice(0, 8)}`, userId: "u1" });

const line = (sku: string, quantity: number, listPrice = 100) => ({ sku, product: `Product ${sku}`, quantity, listPrice });

describe("UserState on its own", () => {
  it(`allows exactly ${WRITE_LIMIT} write calls a minute, even when they arrive at the same moment`, async () => {
    const stub = freshObject();
    const now = Date.now();
    // Truly simultaneous: all 25 RPCs are in flight before any answer comes back.
    const results = await Promise.all(Array.from({ length: WRITE_LIMIT + 5 }, () => stub.checkWrite(now)));
    expect(results.filter((r) => r.allowed)).toHaveLength(WRITE_LIMIT);
    const refused = results.filter((r) => !r.allowed);
    expect(refused).toHaveLength(5);
    for (const r of refused) expect(r).toEqual({ allowed: false, retryAfterSeconds: WRITE_WINDOW_MS / 1000 });

    // A rolling window: half a minute later still refused, and the wait has shrunk.
    expect(await stub.checkWrite(now + 30_000)).toEqual({ allowed: false, retryAfterSeconds: 30 });
    // Once the minute has passed, the user can write again.
    expect(await stub.checkWrite(now + WRITE_WINDOW_MS + 1)).toEqual({ allowed: true, remaining: WRITE_LIMIT - 1 });
  });

  it("adds lines all or nothing: quantities of the same SKU add up, and a limit breaks nothing", async () => {
    const stub = freshObject();
    const add = (lines: ReturnType<typeof line>[], customer: { id: number; name: string } | null = null) =>
      stub.addToDraft({ customer, lines, maxLines: 3, maxQuantity: 10 });

    const first = await add([line("SKU-001", 4), line("SKU-002", 1)], { id: 7, name: "Alpha Store" });
    expect(first.ok).toBe(true);
    const second = await add([line("SKU-001", 5)]);
    expect(second.ok && second.draft.lines.map((l) => [l.sku, l.quantity])).toEqual([
      ["SKU-001", 9],
      ["SKU-002", 1],
    ]);
    // The customer set earlier is kept when a later call leaves it out.
    expect(second.ok && second.draft.customerId).toBe(7);

    // 9 + 2 = 11 > 10 on one line, and 4 lines > 3: both refused, and the draft is unchanged.
    expect(await add([line("SKU-003", 1), line("SKU-001", 2)])).toEqual({ ok: false, reason: expect.stringMatching(/SKU-001 would have 11 units/) });
    expect(await add([line("SKU-003", 1), line("SKU-004", 1)])).toEqual({ ok: false, reason: expect.stringMatching(/at most 3 products/) });
    const draft = await stub.getDraft();
    expect(draft?.lines.map((l) => l.quantity)).toEqual([9, 1]);
    expect(draft?.version).toBe(2);
  });

  it("clears the draft only if it is still the version that was submitted", async () => {
    const stub = freshObject();
    await stub.addToDraft({ customer: null, lines: [line("SKU-001", 1)], maxLines: 20, maxQuantity: 1000 });
    const saved = (await stub.getDraft())!.version;
    // Another call changes the draft while the order is being saved.
    await stub.addToDraft({ customer: null, lines: [line("SKU-002", 1)], maxLines: 20, maxQuantity: 1000 });
    expect(await stub.clearDraftIfVersion(saved)).toBe(false);
    expect((await stub.getDraft())?.lines).toHaveLength(2);
    expect(await stub.clearDraftIfVersion(saved + 1)).toBe(true);
    expect(await stub.getDraft()).toBeNull();
  });

  it("the alarm keeps a fresh draft, clears one untouched for 24 hours, and then stops", async () => {
    const stub = freshObject();
    await stub.addToDraft({ customer: null, lines: [line("SKU-001", 1)], maxLines: 20, maxQuantity: 1000 });
    const updatedAt = (await stub.getDraft())!.updatedAt;
    // One alarm, set for the moment the draft would turn 24 hours old.
    expect(await runInDurableObject(stub, (_o: UserState, state) => state.storage.getAlarm())).toBe(updatedAt + DRAFT_TTL_MS);

    // Run it early: the draft is fresh, so it stays and the alarm is set again.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.getDraft()).not.toBeNull();

    // Make the draft 24 hours old, then run the alarm: it is cleared and no alarm is left.
    await runInDurableObject(stub, (_o: UserState, state) => {
      state.storage.sql.exec("UPDATE draft_meta SET updated_at = ?", Date.now() - DRAFT_TTL_MS - 1);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.getDraft()).toBeNull();
    expect(await runInDurableObject(stub, (_o: UserState, state) => state.storage.getAlarm())).toBeNull();
  });

  it("is named from the verified company and user only, and refuses an ID that could forge a prefix", () => {
    expect(tenantObjectName({ orgId: "orgA", userId: "u1" })).toBe("org:orgA:user:u1");
    expect(() => tenantObjectName({ orgId: "orgA:user:u2", userId: "u1" })).toThrow(/invalid tenant id/);
    expect(() => tenantObjectName({ orgId: "orgA", userId: "u1:x" })).toThrow(/invalid tenant id/);
  });
});

// ------------------------------------------------------------------ through MCP

type DraftView = { exists: boolean; customerId: number | null; lines: { sku: string; quantity: number; listPrice: number }[]; estimatedTotal: number };
type Submitted = { orderNo: string; customerId: number; items: { sku: string; quantity: number; unitPrice: number }[]; total: number; draftCleared: boolean };

async function ok<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const reply = await callTool(1, name, args);
  expect(reply.result?.isError, `${name}: ${textOf(reply)}`).toBeFalsy();
  return reply.result?.structuredContent as T;
}

async function refused(name: string, args: Record<string, unknown> = {}): Promise<string> {
  const reply: RpcReply = await callTool(1, name, args);
  if (reply.error) return reply.error.message;
  expect(reply.result?.isError, name).toBe(true);
  return textOf(reply);
}

describe("the draft order tools", () => {
  it("build an order over several calls, submit it to Neon, then clear the draft", async () => {
    const orgId = orgOf({ accessToken: getDefaultToken()! });
    await loadTinyCompany(orgId);

    await ok<DraftView>("add_to_draft", { customer_id: 1, items: [{ sku: "SKU-001", quantity: 2 }] });
    const draft = await ok<DraftView>("add_to_draft", { items: [{ sku: "SKU-001", quantity: 1 }, { sku: "SKU-003", quantity: 1 }] });
    expect(draft.lines.map((l) => [l.sku, l.quantity])).toEqual([
      ["SKU-001", 3],
      ["SKU-003", 1],
    ]);
    // By hand: 3 x 400 + 1 x 900.
    expect(draft.estimatedTotal).toBe(2100);
    expect(await ok<DraftView>("view_draft")).toMatchObject({ exists: true, customerId: 1, estimatedTotal: 2100 });

    const order = await ok<Submitted>("submit_draft");
    expect(order).toMatchObject({ orderNo: "SO-4", customerId: 1, total: 2100, draftCleared: true });

    // The order really is in Neon, with both lines at today's list prices.
    const rows = await withTestDb(
      async (c) =>
        (
          await c.query(
            `SELECT p.sku, i.quantity, i.unit_price::float8 AS price FROM orders o
             JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
             JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
             WHERE o.org_id = $1 AND o.order_no = 'SO-4' ORDER BY i.line_no`,
            [orgId],
          )
        ).rows,
    );
    expect(rows).toEqual([
      { sku: "SKU-001", quantity: 3, price: 400 },
      { sku: "SKU-003", quantity: 1, price: 900 },
    ]);

    expect((await ok<DraftView>("view_draft")).exists).toBe(false);
    // Submitting again finds an empty draft and records nothing.
    expect(await refused("submit_draft")).toMatch(/no products/);
  });

  it("refuses unknown customers and SKUs without touching the draft, and keeps a draft it cannot submit", async () => {
    const orgId = orgOf({ accessToken: getDefaultToken()! });
    await loadTinyCompany(orgId);

    expect(await refused("add_to_draft", { items: [{ sku: "SKU-999", quantity: 1 }] })).toMatch(/SKU-999.*Nothing was added/);
    expect(await refused("add_to_draft", { customer_id: 999 })).toMatch(/Customer 999 was not found/);
    expect((await ok<DraftView>("view_draft")).exists).toBe(false);

    await ok("add_to_draft", { items: [{ sku: "SKU-002", quantity: 1 }] });
    expect(await refused("submit_draft")).toMatch(/no customer yet/);
    expect((await ok<DraftView>("view_draft")).lines).toHaveLength(1);

    expect(await ok<{ cleared: boolean }>("clear_draft")).toEqual({ cleared: true });
    expect(await ok<{ cleared: boolean }>("clear_draft")).toEqual({ cleared: false });
  });

  it(`refuses the ${WRITE_LIMIT + 1}th write call in a minute with a clear, recoverable error; reads still work`, async () => {
    for (let i = 0; i < WRITE_LIMIT; i += 1) await ok("clear_draft");
    const message = await refused("clear_draft");
    expect(message).toMatch(new RegExp(`Rate limit reached: at most ${WRITE_LIMIT} changes per user per minute`));
    expect(message).toMatch(/Try clear_draft again in \d+ seconds/);
    // Every write tool shares the same limit, and nothing is written.
    expect(await refused("create_order", { customer_id: 1, items: [{ sku: "SKU-001", quantity: 1 }] })).toMatch(/Rate limit reached/);
    // Reading is never limited.
    expect((await ok<DraftView>("view_draft")).exists).toBe(false);
  }, 120_000);
});
