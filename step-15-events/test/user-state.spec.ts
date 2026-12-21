import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { describe, expect, it, vi } from "vitest";
import { tenantObjectName } from "../src/tenant";
import { CLAIM_MS, DRAFT_TTL_MS, UserState, userStateOf, WRITE_LIMIT, WRITE_WINDOW_MS } from "../src/user-state";
import { callTool, getDefaultToken, textOf, type RpcReply } from "./mcp";
import { peekClaims } from "./oauth-flow";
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
    const saved = (await stub.getDraft())!;
    // Another call changes the draft while the order is being saved.
    await stub.addToDraft({ customer: null, lines: [line("SKU-002", 1)], maxLines: 20, maxQuantity: 1000 });
    expect(await stub.clearSavedDraft(saved)).toBe(false);
    expect((await stub.getDraft())?.lines).toHaveLength(2);
    expect(await stub.clearSavedDraft({ id: saved.id, version: saved.version + 1 })).toBe(true);
    expect(await stub.getDraft()).toBeNull();
  });

  it("claims one snapshot, blocks edits, and recovers an interrupted submission", async () => {
    const stub = freshObject();
    await stub.addToDraft({ customer: { id: 1, name: "Customer" }, lines: [line("SKU-001", 1)], maxLines: 20, maxQuantity: 1000 });
    const saved = (await stub.beginSubmission())!;
    expect(saved).not.toBe("busy");
    if (saved === "busy") throw new Error("first claim was busy");
    expect(await stub.beginSubmission()).toBe("busy");
    expect(await stub.clearDraft()).toBe("busy");
    expect(await stub.addToDraft({ customer: null, lines: [line("SKU-002", 1)], maxLines: 20, maxQuantity: 1000 }))
      .toMatchObject({ ok: false, reason: expect.stringMatching(/being submitted/) });
    await runInDurableObject(stub, (_object, state) => {
      state.storage.sql.exec("UPDATE draft_meta SET updated_at = ? WHERE id = 1", Date.now() - 31_000);
    });
    const takeover = await stub.beginSubmission();
    expect(takeover).toMatchObject({ id: saved.id, version: saved.version });
    if (!takeover || takeover === "busy") throw new Error("takeover failed");
    expect(takeover.claimId).not.toBe(saved.claimId);
    await stub.releaseSubmission(saved, saved.claimId);
    expect(await stub.clearSavedDraft(saved, saved.claimId)).toBe(false);
    expect(await stub.clearDraft()).toBe("busy");
    await stub.releaseSubmission(takeover, takeover.claimId);
    expect((await stub.addToDraft({ customer: null, lines: [line("SKU-002", 1)], maxLines: 20, maxQuantity: 1000 })).ok).toBe(true);
    expect(await stub.clearSavedDraft(saved)).toBe(false);
    expect(await stub.clearDraft()).toBe(true);
    await stub.addToDraft({ customer: null, lines: [line("SKU-003", 1)], maxLines: 20, maxQuantity: 1000 });
    const newer = (await stub.getDraft())!;
    expect(newer.id).not.toBe(saved.id);
    expect(await stub.clearSavedDraft(saved)).toBe(true);
    expect((await stub.getDraft())?.id).toBe(newer.id);
  });

  it("lets the user drop a draft whose submission never got an answer, and stops that submission", async () => {
    const stub = freshObject();
    await stub.addToDraft({ customer: { id: 1, name: "Customer" }, lines: [line("SKU-001", 1)], maxLines: 20, maxQuantity: 1000 });
    const saved = await stub.beginSubmission();
    if (!saved || saved === "busy") throw new Error("no claim");
    expect(await stub.clearDraft()).toBe("busy");
    await runInDurableObject(stub, (_object, state) => {
      state.storage.sql.exec("UPDATE draft_meta SET updated_at = ? WHERE id = 1", Date.now() - CLAIM_MS - 1000);
    });
    expect(await stub.clearDraft()).toBe("unconfirmed");
    expect(await stub.getDraft()).toBeNull();
    expect(await stub.isCurrentSubmission(saved, saved.claimId)).toBe(false);
    expect(await stub.clearDraft()).toBe(false);
  });

  it("keeps a draft made before drafts had IDs, and gives it one ID for good", async () => {
    const stub = freshObject();
    await runInDurableObject(stub, (_object, state) => {
      // The table as the first deployed version of this step created it, with a draft in it.
      state.storage.sql.exec(`DROP TABLE draft_meta;
        CREATE TABLE draft_meta (id INTEGER PRIMARY KEY CHECK (id = 1), customer_id INTEGER, customer_name TEXT, version INTEGER NOT NULL, updated_at INTEGER NOT NULL);`);
      state.storage.sql.exec("INSERT INTO draft_meta VALUES (1, 7, 'Old Customer', 4, ?)", Date.now());
      state.storage.sql.exec("INSERT INTO draft_lines (sku, product, quantity, list_price, position) VALUES ('SKU-001', 'Product SKU-001', 3, 100, 0)");
      const upgraded = new UserState(state, env as never).getDraft()!;
      expect(upgraded).toMatchObject({ id: expect.stringMatching(/^[0-9a-f-]{36}$/), customerId: 7, customer: "Old Customer", version: 4 });
      expect(upgraded.lines.map((l) => l.quantity)).toEqual([3]);
      expect(new UserState(state, env as never).getDraft()!.id).toBe(upgraded.id);
    });
    const claim = await stub.beginSubmission();
    expect(claim).toMatchObject({ customerId: 7, version: 4, recovered: false });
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

  it("submits a draft once under concurrency and after a lost COMMIT answer", async () => {
    const orgId = orgOf({ accessToken: getDefaultToken()! });
    const userId = String(peekClaims(getDefaultToken()!).sub);
    await loadTinyCompany(orgId);
    const count = () => withTestDb(async (c) =>
      (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0]!.n);
    const before = await count();
    const eventCount = () => withTestDb(async (c) => (await c.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM events_outbox WHERE org_id = $1 AND name = 'order.created'", [orgId],
    )).rows[0]!.n);
    const eventsBefore = await eventCount();

    await ok("add_to_draft", { customer_id: 1, items: [{ sku: "SKU-001", quantity: 1 }] });
    const replies = await Promise.all([callTool(71, "submit_draft", {}), callTool(72, "submit_draft", {})]);
    expect(replies.filter((reply) => !reply.result?.isError)).toHaveLength(1);
    expect(await count()).toBe(before + 1);

    await ok("add_to_draft", { customer_id: 1, items: [{ sku: "SKU-002", quantity: 1 }] });
    const stub = userStateOf(env.USER_STATE, { orgId, userId });
    const saved = (await stub.getDraft())!;
    const real = Client.prototype.query as unknown as (this: Client, ...args: unknown[]) => Promise<unknown>;
    let orderClient: Client | null = null;
    const spy = vi.spyOn(Client.prototype, "query").mockImplementation(async function (this: Client, ...args: unknown[]) {
      const result = await real.apply(this, args);
      if (String(args[0]).includes("INSERT INTO orders")) orderClient = this;
      if (args[0] === "COMMIT" && orderClient === this) {
        spy.mockRestore();
        throw new Error("Connection terminated unexpectedly");
      }
      return result;
    } as never);
    const uncertain = await refused("submit_draft");
    expect(uncertain).toMatch(/did not confirm whether the order was saved/);
    expect(await count()).toBe(before + 2);
    expect(await refused("clear_draft")).toMatch(/being submitted/);
    expect(await refused("add_to_draft", { items: [{ sku: "SKU-003", quantity: 1 }] })).toMatch(/being submitted/);
    await runInDurableObject(stub, (_object, state) => {
      state.storage.sql.exec("UPDATE draft_meta SET updated_at = ? WHERE id = 1", Date.now() - 31_000);
    });
    expect(await refused("submit_draft")).toMatch(/already recorded as order SO-\d+.*Nothing was saved a second time/);
    expect(await count()).toBe(before + 2);
    expect(await eventCount()).toBe(eventsBefore + 2);
    expect(await stub.getDraft()).toBeNull();
    await ok("add_to_draft", { customer_id: 1, items: [{ sku: "SKU-003", quantity: 1 }] });
    expect((await stub.getDraft())!.id).not.toBe(saved.id);
  }, 90_000);

  it("never says an order was not saved when a retry could not check, and never drops lines added later", async () => {
    const orgId = orgOf({ accessToken: getDefaultToken()! });
    const userId = String(peekClaims(getDefaultToken()!).sub);
    await loadTinyCompany(orgId);
    const stub = userStateOf(env.USER_STATE, { orgId, userId });
    const count = () => withTestDb(async (c) =>
      (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0]!.n);
    const age = () => runInDurableObject(stub, (_object, state) => {
      state.storage.sql.exec("UPDATE draft_meta SET updated_at = ? WHERE id = 1", Date.now() - CLAIM_MS - 1000);
    });
    const real = Client.prototype.query as unknown as (this: Client, ...args: unknown[]) => Promise<unknown>;
    /** The connection breaks once: after the order's COMMIT, or instead of the receipt lookup. */
    const breakOnce = (at: "commit" | "receipt") => {
      let orderClient: Client | null = null;
      const spy = vi.spyOn(Client.prototype, "query").mockImplementation(async function (this: Client, ...args: unknown[]) {
        const sql = String(args[0]);
        if (at === "receipt" && sql.includes("FROM draft_submissions")) {
          spy.mockRestore();
          throw new Error("Connection terminated unexpectedly");
        }
        const result = await real.apply(this, args);
        if (sql.includes("INSERT INTO orders")) orderClient = this;
        if (at === "commit" && sql === "COMMIT" && orderClient === this) {
          spy.mockRestore();
          throw new Error("Connection terminated unexpectedly");
        }
        return result;
      } as never);
    };

    const before = await count();
    await ok("add_to_draft", { customer_id: 1, items: [{ sku: "SKU-001", quantity: 1 }] });
    breakOnce("commit");
    await refused("submit_draft");
    expect(await count()).toBe(before + 1);

    // The retry takes over but loses the database before it can look for the receipt.
    await age();
    breakOnce("receipt");
    const unsure = await refused("submit_draft");
    expect(unsure).toMatch(/may still finish/);
    expect(unsure).not.toMatch(/Nothing was saved/);
    expect(await refused("add_to_draft", { items: [{ sku: "SKU-002", quantity: 1 }] })).toMatch(/being submitted/);
    expect(await refused("clear_draft")).toMatch(/being submitted/);

    // A draft that changed after its order was saved is kept, and the user is told why.
    await runInDurableObject(stub, (_object, state) => {
      state.storage.sql.exec("UPDATE draft_meta SET version = version + 1, submitting = 0, claim_id = NULL WHERE id = 1");
    });
    await ok("add_to_draft", { items: [{ sku: "SKU-002", quantity: 1 }] });
    expect(await refused("submit_draft")).toMatch(/already recorded as order SO-\d+\. It was changed after that, and nothing was saved now.*clear_draft/);
    expect((await ok<DraftView>("view_draft")).lines).toHaveLength(2);
    expect(await count()).toBe(before + 1);
    // Its submission is left unanswered, so clearing it must warn that the order may exist.
    await stub.beginSubmission();
    await age();
    const cleared = await callTool(73, "clear_draft", {});
    expect(cleared.result?.isError).toBeFalsy();
    expect(textOf(cleared)).toMatch(/got no answer, so use list_orders.*check again in a minute/);

    // create_order has no draft to recognise, so it must never say that nothing was saved.
    breakOnce("commit");
    expect(await refused("create_order", { customer_id: 1, items: [{ sku: "SKU-001", quantity: 1 }] })).toMatch(/did not confirm whether the order was saved.*list_orders/);
    expect(await count()).toBe(before + 2);
  }, 120_000);

  it("reconciles a saved order when draft cleanup was interrupted", async () => {
    const orgId = orgOf({ accessToken: getDefaultToken()! });
    const userId = String(peekClaims(getDefaultToken()!).sub);
    await loadTinyCompany(orgId);
    const count = () => withTestDb(async (c) =>
      (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0]!.n);
    const before = await count();
    const stub = userStateOf(env.USER_STATE, { orgId, userId });

    await ok("add_to_draft", { customer_id: 1, items: [{ sku: "SKU-002", quantity: 1 }] });
    const saved = (await stub.getDraft())!;
    const order = await ok<Submitted>("submit_draft");
    expect(await count()).toBe(before + 1);

    // Restore the exact durable state that would remain if the Worker stopped after
    // Neon committed but before the Durable Object cleared this draft.
    await runInDurableObject(stub, (_object, state) => {
      state.storage.sql.exec(
        "INSERT INTO draft_meta (id, draft_id, submitting, claim_id, customer_id, customer_name, version, updated_at) VALUES (1, ?, 1, ?, 1, 'Alpha Store', ?, ?)",
        saved.id, crypto.randomUUID(), saved.version, Date.now() - 31_000,
      );
      state.storage.sql.exec("INSERT INTO draft_lines (sku, product, quantity, list_price, position) VALUES ('SKU-002', 'Basmati', 1, 1000, 0)");
    });
    expect(await refused("submit_draft")).toContain(`already recorded as order ${order.orderNo}`);
    expect(await count()).toBe(before + 1);
    expect(await stub.getDraft()).toBeNull();
  }, 90_000);

  it("keeps a draft editable after a definite save failure, then submits the corrected draft once", async () => {
    const orgId = orgOf({ accessToken: getDefaultToken()! });
    await loadTinyCompany(orgId);
    const count = () => withTestDb(async (client) => (await client.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0]!.n);
    const before = await count();
    await ok("add_to_draft", { customer_id: 1, items: [{ sku: "SKU-001", quantity: 1 }] });
    const original = await ok<DraftView>("view_draft");
    const real = Client.prototype.query as unknown as (this: Client, ...args: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(Client.prototype, "query").mockImplementation(async function (this: Client, ...args: unknown[]) {
      if (String(args[0]).includes("INSERT INTO orders")) {
        spy.mockRestore();
        throw Object.assign(new Error("forced pre-commit failure"), { code: "23503" });
      }
      return real.apply(this, args);
    } as never);
    try {
      expect(await refused("submit_draft")).toMatch(/Nothing was saved; your draft is unchanged/);
    } finally {
      spy.mockRestore();
    }
    expect(await count()).toBe(before);
    expect(await ok<DraftView>("view_draft")).toMatchObject({
      exists: true, customerId: original.customerId, lines: original.lines, estimatedTotal: original.estimatedTotal,
    });
    await ok("add_to_draft", { items: [{ sku: "SKU-002", quantity: 1 }] });
    const submitted = await ok<Submitted>("submit_draft");
    expect(submitted.items).toHaveLength(2);
    expect(await count()).toBe(before + 1);
    expect((await ok<DraftView>("view_draft")).exists).toBe(false);
  }, 90_000);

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
