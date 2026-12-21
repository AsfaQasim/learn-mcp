import { env } from "cloudflare:workers";
import { Client } from "pg";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LOCK_ORDERS_SQL } from "../src/orders";
import { userStateOf } from "../src/user-state";
import { newCaller } from "./callers";
import { asCaller, callOnce, getDefaultToken, rpcAs, textOf, tokenOf, type RpcReply } from "./mcp";
import { peekClaims } from "./oauth-flow";
import { loadTinyCompany, orgOf, withTestDb } from "./pg";

/**
 * Step 16: no tool takes an order back, so create_order and submit_draft ask the person first,
 * through the same door as the other confirmed tools (src/guard.ts). The question shows the
 * customer, each line at today's price and the total; the yes is sealed to that total and, for
 * a draft, to its version. callOnce() is used throughout, because callTool() says yes.
 *
 * The tiny company: customer 1 is Alpha Store, SKU-001 costs 400 and SKU-002 costs 1,000.
 */

const FORMS = { elicitation: { form: {} } };
const ORDER = { customer_id: 1, items: [{ sku: "SKU-001", quantity: 2 }] };

let token: string;
let orgId: string;
beforeEach(async () => {
  token = getDefaultToken()!;
  orgId = orgOf({ accessToken: token });
  await loadTinyCompany(orgId);
});

const call = (name: string, args: Record<string, unknown> = {}, by = token) => callOnce(1, name, args, asCaller(by));
const orders = (org = orgId) =>
  withTestDb(async (c) => (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [org])).rows[0]!.n);
/** The first call: it must save nothing, say what would happen, and give a token. */
async function ask(name: string, args: Record<string, unknown> = {}, by = token) {
  const reply = await call(name, args, by);
  expect(reply.result?.isError, JSON.stringify(reply)).toBe(true);
  expect(textOf(reply)).toMatch(/^NOT DONE YET/);
  return { text: textOf(reply), sealed: tokenOf(reply)! };
}
const refused = (reply: RpcReply) => {
  expect(reply.result?.isError, JSON.stringify(reply)).toBe(true);
  return textOf(reply);
};
const done = (reply: RpcReply) => {
  expect(reply.result?.isError, textOf(reply)).toBeFalsy();
  return reply.result!.structuredContent as { orderNo: string; total: number; draftCleared?: boolean };
};
const draft = async (args: Record<string, unknown>) => expect((await call("add_to_draft", args)).result?.isError).toBeFalsy();

describe("without a confirmation, nothing is saved", () => {
  it("create_order says exactly what it would record, and records nothing", async () => {
    const before = await orders();
    const { text, sealed } = await ask("create_order", ORDER);
    expect(text).toMatch(/customer 1 "Alpha Store": 2 x SKU-001 ".+" at PKR 400\. Total PKR 800\./);
    expect(sealed).toBeTruthy();
    expect(refused(await call("create_order", { ...ORDER, confirmation_token: "v1.made.up" }))).toContain("not valid for this call");
    expect(await orders()).toBe(before);
  });

  it("submit_draft says what it would record, records nothing, and keeps the draft", async () => {
    await draft({ customer_id: 1, items: [{ sku: "SKU-001", quantity: 1 }, { sku: "SKU-002", quantity: 1 }] });
    const before = await orders();
    expect((await ask("submit_draft")).text).toMatch(/Total PKR 1400\./);
    expect(await orders()).toBe(before);
    expect((await call("view_draft")).result?.structuredContent).toMatchObject({ exists: true });
  });

  it("nothing to ask about: an unknown customer, an empty draft or a draft without a customer is refused at once", async () => {
    const unknown = await call("create_order", { customer_id: 99999, items: [{ sku: "SKU-001", quantity: 1 }] });
    expect(refused(unknown)).toMatch(/Customer 99999 was not found.*Nothing was saved/);
    expect(tokenOf(unknown)).toBeUndefined();
    expect(refused(await call("submit_draft"))).toMatch(/no products/);
    await draft({ items: [{ sku: "SKU-001", quantity: 1 }] });
    expect(refused(await call("submit_draft"))).toMatch(/no customer yet/);
  });
});

describe("with a confirmation: one yes, one order", () => {
  it("create_order: the second call with the token records the order, once", async () => {
    const before = await orders();
    const { sealed } = await ask("create_order", ORDER);
    expect(done(await call("create_order", { ...ORDER, confirmation_token: sealed })).total).toBe(800);
    expect(await orders()).toBe(before + 1);
    // A replay of the same yes records nothing more.
    expect(refused(await call("create_order", { ...ORDER, confirmation_token: sealed }))).toContain("not valid for this call");
    expect(await orders()).toBe(before + 1);
  });

  it("create_order: two copies of one yes sent at the same moment record one order", async () => {
    const before = await orders();
    const { sealed } = await ask("create_order", ORDER);
    const replies = await Promise.all([1, 2].map(() => call("create_order", { ...ORDER, confirmation_token: sealed })));
    expect(replies.filter((r) => !r.result?.isError)).toHaveLength(1);
    expect(await orders()).toBe(before + 1);
  });

  it("submit_draft: the yes records the draft and clears it; a replay records nothing", async () => {
    await draft({ customer_id: 1, items: [{ sku: "SKU-002", quantity: 2 }] });
    const before = await orders();
    const { sealed } = await ask("submit_draft");
    expect(done(await call("submit_draft", { confirmation_token: sealed }))).toMatchObject({ total: 2000, draftCleared: true });
    expect(refused(await call("submit_draft", { confirmation_token: sealed }))).toMatch(/no products|not valid for this call/);
    expect(await orders()).toBe(before + 1);
  });

  it("the audit log shows the question, then the order", async () => {
    const { sealed } = await ask("create_order", ORDER);
    done(await call("create_order", { ...ORDER, confirmation_token: sealed }));
    await vi.waitFor(
      async () => {
        const rows = await withTestDb(
          async (c) => (await c.query<{ outcome: string }>("SELECT outcome FROM audit_log WHERE org_id = $1 AND tool = 'create_order' ORDER BY audit_id", [orgId])).rows,
        );
        expect(rows.map((r) => r.outcome)).toEqual(["needs_confirmation", "ok"]);
      },
      { timeout: 10_000, interval: 250 },
    );
  });
});

describe("a yes confirms that order only", () => {
  it("not other quantities, not another tool", async () => {
    const before = await orders();
    const { sealed } = await ask("create_order", ORDER);
    expect(refused(await call("create_order", { customer_id: 1, items: [{ sku: "SKU-001", quantity: 3 }], confirmation_token: sealed }))).toContain("not valid");
    await draft({ customer_id: 1, items: [{ sku: "SKU-001", quantity: 2 }] });
    expect(refused(await call("submit_draft", { confirmation_token: sealed }))).toContain("not valid");
    expect(await orders()).toBe(before);
  });

  it("not after a price changed: the total the person saw is part of the seal", async () => {
    const before = await orders();
    const { sealed } = await ask("create_order", ORDER);
    await withTestDb((c) => c.query("UPDATE products SET list_price = 450 WHERE org_id = $1 AND sku = 'SKU-001'", [orgId]));
    expect(refused(await call("create_order", { ...ORDER, confirmation_token: sealed }))).toContain("not valid");
    expect(await orders()).toBe(before);
    // Asked again, the question shows the new total.
    expect((await ask("create_order", ORDER)).text).toContain("Total PKR 900.");
  });

  it("not when a price changes while the order is being saved: the whole order is rolled back", async () => {
    const before = await orders();
    const { sealed } = await ask("create_order", ORDER);
    const real = Client.prototype.query as unknown as (this: Client, ...args: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(Client.prototype, "query").mockImplementation(async function (this: Client, ...args: unknown[]) {
      if (args[0] === LOCK_ORDERS_SQL) {
        spy.mockRestore();
        await withTestDb((c) => c.query("UPDATE products SET list_price = 450 WHERE org_id = $1 AND sku = 'SKU-001'", [orgId]));
      }
      return real.apply(this, args);
    } as never);
    try {
      expect(refused(await call("create_order", { ...ORDER, confirmation_token: sealed }))).toMatch(/price changed after the order was confirmed.*Nothing was saved/);
    } finally {
      spy.mockRestore();
    }
    expect(await orders()).toBe(before);
  });

  it("not after the draft changed, before or during the save, and the changed draft is kept", async () => {
    await draft({ customer_id: 1, items: [{ sku: "SKU-001", quantity: 1 }] });
    const before = await orders();
    const first = await ask("submit_draft");
    await draft({ items: [{ sku: "SKU-002", quantity: 1 }] });
    expect(refused(await call("submit_draft", { confirmation_token: first.sealed }))).toContain("not valid");

    // A change that lands after the question was checked again (the door re-prices the draft,
    // the first query FROM products), but before the draft is claimed: another message adds a
    // line through the object's own method, as add_to_draft does. The stub is made here, inside
    // the Worker's request: one made in the test and used here would be another request's I/O,
    // which the Workers runtime refuses (and the server would report a database outage).
    const userId = String(peekClaims(token).sub);
    const second = await ask("submit_draft");
    const real = Client.prototype.query as unknown as (this: Client, ...args: unknown[]) => Promise<unknown>;
    let changed: { ok: boolean } | undefined;
    const spy = vi.spyOn(Client.prototype, "query").mockImplementation(async function (this: Client, ...args: unknown[]) {
      const result = await real.apply(this, args);
      if (String(args[0]).includes("FROM products")) {
        spy.mockRestore();
        changed = await userStateOf(env.USER_STATE, { orgId, userId }).addToDraft({
          customer: null,
          lines: [{ sku: "SKU-001", product: "SKU-001", quantity: 1, listPrice: 400 }],
          maxLines: 50,
          maxQuantity: 1000,
        });
      }
      return result;
    } as never);
    try {
      expect(refused(await call("submit_draft", { confirmation_token: second.sealed }))).toMatch(/changed after you confirmed it.*Nothing was saved/);
    } finally {
      spy.mockRestore();
    }
    // The change really landed in that window (else this test would prove nothing).
    expect(changed?.ok).toBe(true);
    expect(await orders()).toBe(before);
    expect((await call("view_draft")).result?.structuredContent).toMatchObject({ exists: true });
  });
});

describe("apps with forms: the person answers, not the model", () => {
  interface Asked {
    resultType: string;
    requestState: string;
    inputRequests: Record<string, { params: { message: string } }>;
  }
  const formCall = (extra: Record<string, unknown> = {}) =>
    rpcAs<RpcReply["result"] & Asked>(FORMS, "tools/call", { name: "create_order", arguments: ORDER, ...extra }, asCaller(token));
  const answer = (requestState: string, word = "order", action = "accept") => ({
    requestState,
    inputResponses: { confirm: { action, ...(action === "accept" ? { content: { word } } : {}) } },
  });

  it("a no or a wrong word saves nothing; the right word saves one order", async () => {
    const before = await orders();
    const first = (await formCall()).result!;
    expect(first.resultType).toBe("input_required");
    expect(first.inputRequests.confirm!.params.message).toMatch(/Total PKR 800\..*Type "order" to confirm/);

    expect((await formCall(answer(first.requestState, "order", "decline"))).result?.isError).toBe(true);
    const again = (await formCall()).result!;
    expect((await formCall(answer(again.requestState, "yes"))).result?.isError).toBe(true);
    expect(await orders()).toBe(before);

    const third = (await formCall()).result!;
    expect((await formCall(answer(third.requestState))).result?.isError).toBeFalsy();
    expect(await orders()).toBe(before + 1);
    // The same answer again is a replay.
    const replay = await formCall(answer(third.requestState));
    expect(replay.error !== undefined || replay.result?.isError === true).toBe(true);
    expect(await orders()).toBe(before + 1);
  });
});

describe("tenant isolation", () => {
  it("a yes from one company is refused in another, and nothing is saved in either", async () => {
    const other = await newCaller("other-company");
    await loadTinyCompany(orgOf(other));
    const [mine, theirs] = [await orders(), await orders(orgOf(other))];
    const { sealed } = await ask("create_order", ORDER);
    expect(refused(await call("create_order", { ...ORDER, confirmation_token: sealed }, other.accessToken))).toContain("not valid");
    await draft({ customer_id: 1, items: [{ sku: "SKU-001", quantity: 1 }] });
    const draftYes = (await ask("submit_draft")).sealed;
    expect(refused(await call("submit_draft", { confirmation_token: draftYes }, other.accessToken))).toMatch(/no products|not valid/);
    expect([await orders(), await orders(orgOf(other))]).toEqual([mine, theirs]);
  });

  it("another company's customer is not found, and no question is asked about it", async () => {
    const other = await newCaller("empty-company");
    const reply = await call("create_order", ORDER, other.accessToken);
    expect(refused(reply)).toMatch(/Customer 1 was not found in your company/);
    expect(tokenOf(reply)).toBeUndefined();
    expect(await orders(orgOf(other))).toBe(0);
  });
});
