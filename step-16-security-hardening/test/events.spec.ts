import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { askToPublish, ATTEMPTS_MAX, EVENTS_QUEUE, handleEvents, sweepOutboxes, type EventEnv, type EventMessage } from "../src/event-delivery";
import { createOrderWithEvents, cursorOf, positionOf, type Occurrence } from "../src/events";
import { SUBSCRIPTIONS_MAX } from "../src/subscriptions";
import { envelopeOf, placementOf, tenantData, type TenantContext } from "../src/tenant";
import { isPublicAddress, network, secretBytes, urlProblem } from "../src/webhook";
import { callTool, getDefaultToken, rpcAs, textOf } from "./mcp";
import { peekClaims } from "./oauth-flow";
import { loadTinyCompany, orgOf } from "./pg";

/**
 * Step 15: events. The outbox first (what is written, and what is not), then the protocol
 * methods, then delivery. No test calls the internet: `network` (src/webhook.ts) is replaced by
 * a receiver that answers the challenge and keeps what it is sent.
 */

const URL_A = "https://hooks.stockroom-customer.com/events";
const SECRET = `whsec_${Buffer.from("a".repeat(32)).toString("base64")}`;
const SECRET_2 = `whsec_${Buffer.from("b".repeat(32)).toString("base64")}`;

interface Received {
  url: string;
  headers: Record<string, string>;
  body: string;
  event: Occurrence & { cursor: string };
}
let received: Received[];
/** What the receiver answers to an event: a status, or an error to throw. */
let answer: () => Response;
let ctx: TenantContext;

beforeEach(async () => {
  const claims = peekClaims(getDefaultToken()!);
  ctx = { orgId: orgOf({ accessToken: getDefaultToken()! }), userId: String(claims.sub), role: "admin", tier: "shared", requestId: "test-request" };
  await loadTinyCompany(ctx.orgId);
  received = [];
  answer = () => new Response(null, { status: 204 });
  vi.spyOn(network, "resolve").mockResolvedValue(["8.8.8.8"]);
  vi.spyOn(network, "fetch").mockImplementation(async (url, init) => {
    const body = JSON.parse(String(init.body)) as { type?: string; challenge?: string };
    if (body.type === "verification") return Response.json({ challenge: body.challenge });
    received.push({ url, headers: init.headers as Record<string, string>, body: String(init.body), event: body as unknown as Received["event"] });
    return answer();
  });
});
afterEach(() => vi.restoreAllMocks());

const events = <T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}) => rpcAs<T>({}, `events/${method}`, params);
interface PollResult {
  events: Occurrence[];
  cursor: string;
  truncated: boolean;
  hasMore: boolean;
  nextPollMs: number;
}
const poll = async (name: string, cursor: string | null, more: Record<string, unknown> = {}) => (await events<PollResult>("poll", { name, cursor, ...more })).result!;
const subscribe = (params: Record<string, unknown> = {}) =>
  events<{ id: string; cursor: string; refreshBefore: string; truncated: boolean; deliveryStatus?: Record<string, unknown> }>("subscribe", {
    name: "order.created",
    delivery: { mode: "webhook", url: URL_A, secret: SECRET },
    ...params,
  });

const order = async (quantity = 1) => {
  const reply = await callTool(1, "create_order", { customer_id: 1, items: [{ sku: "SKU-001", quantity }] });
  expect(reply.result?.isError, textOf(reply)).toBeFalsy();
  return reply.result!.structuredContent as { orderNo: string; total: number; customer: string };
};
const dataLayer = async () => tenantData(env, ctx, await placementOf(env, ctx.orgId));

/** The queue, caught: messages wait in a list until the test delivers them. */
function heldQueue() {
  const messages: EventMessage[] = [];
  const queue = {
    send: async (body: EventMessage) => void messages.push(body),
    sendBatch: async (batch: Iterable<{ body: EventMessage }>) => void messages.push(...[...batch].map((m) => m.body)),
  } as unknown as Queue;
  const held: EventEnv = {
    AUTH_DB: env.AUTH_DB,
    USER_STATE: env.USER_STATE,
    HYPERDRIVE: env.HYPERDRIVE,
    HYPERDRIVE_ENTERPRISE: env.HYPERDRIVE_ENTERPRISE,
    TENANT_CACHE: env.TENANT_CACHE,
    EVENTS_QUEUE: queue,
  };
  return { messages, env: held };
}
async function run(body: unknown, held: EventEnv, attempts = 1) {
  const batch = createMessageBatch(EVENTS_QUEUE, [{ id: "m", timestamp: new Date(), attempts, body }]);
  await handleEvents(batch, held);
  const result = await getQueueResult(batch, createExecutionContext());
  return { acked: result.explicitAcks.length === 1, retried: result.retryMessages.length === 1 };
}

/** Records an order whose "publish" message the test holds, and returns the deliver messages it leads to. */
async function heldDelivery() {
  const held = heldQueue();
  const saved = await (await dataLayer()).run("test_order", "write", (query) => createOrderWithEvents(query, ctx.orgId, 1, [{ sku: "SKU-001", quantity: 1 }]));
  await run({ kind: "publish", tenant: envelopeOf(ctx) }, held.env);
  return { ...held, saved };
}

describe("the outbox", () => {
  it("records order.created with the order, and the tool and events/poll read the same event", async () => {
    const start = (await poll("order.created", null)).cursor;
    const saved = await order(2);

    const page = await poll("order.created", start);
    expect(page.events).toHaveLength(1);
    const event = page.events[0]!;
    // Only what is needed to act on it: no email, no city, no product lines.
    expect(event.data).toEqual({ orderNo: saved.orderNo, orderDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), customer: saved.customer, total: saved.total });
    expect(page).toMatchObject({ hasMore: false, truncated: false });
    expect(page.nextPollMs).toBeGreaterThan(0);

    const listed = await callTool(2, "list_recent_events", {});
    expect(listed.result?.structuredContent).toEqual({ events: [event] });
    expect(textOf(listed)).toContain(saved.orderNo);
    // Read up to here: nothing new.
    expect((await poll("order.created", page.cursor)).events).toEqual([]);
  });

  it("a refused or rolled-back order leaves no event, and sends none", async () => {
    const refused = await callTool(1, "create_order", { customer_id: 1, items: [{ sku: "SKU-999", quantity: 1 }] });
    expect(refused.result?.isError).toBe(true);
    const data = await dataLayer();
    await expect(
      data.run("test_rollback", "write", async (query) => {
        await createOrderWithEvents(query, ctx.orgId, 1, [{ sku: "SKU-001", quantity: 1 }]);
        throw new Error("the connection broke before the commit");
      }),
    ).rejects.toThrow();
    const listed = await callTool(2, "list_recent_events", {});
    expect(listed.result?.structuredContent).toEqual({ events: [] });
    const held = heldQueue();
    expect(await run({ kind: "publish", tenant: envelopeOf(ctx) }, held.env)).toEqual({ acked: true, retried: false });
    expect(held.messages).toEqual([]);
  });

  it("sends sales.threshold_reached once per month and threshold, and 0 turns it off", async () => {
    const set = (value: number) => callTool(1, "update_company_settings", { monthly_sales_threshold: value });
    const reached = async () => (await poll("sales.threshold_reached", cursorOf(0))).events.map((e) => e.data);

    expect((await set(1)).result?.structuredContent).toMatchObject({ settings: { monthlySalesThreshold: 1 } });
    const first = await order();
    await order();
    expect(await reached()).toEqual([{ month: expect.stringMatching(/^\d{4}-\d{2}$/), total: expect.any(Number), threshold: 1 }]);
    expect((await reached())[0]).toMatchObject({ total: first.total });

    expect((await set(1_000_000_000)).result?.isError).toBeFalsy();
    await order();
    expect(await reached()).toHaveLength(1);
    expect((await set(0)).result?.structuredContent).toMatchObject({ settings: { monthlySalesThreshold: null } });
    await order();
    expect(await reached()).toHaveLength(1);
  }, 120_000); // about 60 s of Neon round trips from a distant region: twice that, assertions unchanged
});

describe("the Events extension's methods", () => {
  it("events/list describes both events, poll and webhook only, and push is refused as unsupported", async () => {
    const { result } = await events<{ events: { name: string; delivery: string[]; payloadSchema: { properties: object } }[] }>("list");
    expect(result!.events.map((e) => [e.name, e.delivery])).toEqual([
      ["order.created", ["poll", "webhook"]],
      ["sales.threshold_reached", ["poll", "webhook"]],
    ]);
    expect(Object.keys(result!.events[0]!.payloadSchema.properties)).toEqual(["orderNo", "orderDate", "customer", "total"]);
    expect((await events("stream", { name: "order.created" })).error).toMatchObject({ code: -32026, data: { feature: "deliveryMode", value: "push" } });
  });

  it("refuses an unknown event, arguments, a made-up cursor and a bad secret", async () => {
    expect((await events("poll", { name: "order.deleted" })).error?.code).toBe(-32023);
    expect((await events("poll", { name: "order.created", arguments: { orgId: "x" } })).error?.code).toBe(-32602);
    expect((await events("poll", { name: "order.created", cursor: "7" })).error?.code).toBe(-32602);
    expect((await subscribe({ delivery: { url: URL_A, secret: "whsec_short" } })).error?.code).toBe(-32602);
    expect((await subscribe({ delivery: { mode: "email", url: URL_A, secret: SECRET } })).error?.code).toBe(-32026);
  });

  it("pages through events, and says when a reader skipped some", async () => {
    for (let i = 0; i < 3; i++) await order();
    const first = await poll("order.created", cursorOf(0), { maxEvents: 2 });
    expect(first).toMatchObject({ hasMore: true, truncated: false });
    const second = await poll("order.created", first.cursor, { maxEvents: 2 });
    expect(second).toMatchObject({ hasMore: false });
    const numbers = [...first.events, ...second.events].map((e) => e.data);
    expect(new Set(numbers.map((d) => ("orderNo" in d ? d.orderNo : ""))).size).toBe(3);
    // Too old for the reader, and a position this company never reached.
    expect(await poll("order.created", cursorOf(0), { maxAgeMs: 0 })).toMatchObject({ events: [], truncated: true });
    expect(await poll("order.created", cursorOf(5000))).toMatchObject({ events: [], truncated: true });
  }, 120_000); // about 60 s of Neon round trips from a distant region: twice that, assertions unchanged

  it("subscribes only an address that answers the challenge, and never a private one", async () => {
    vi.mocked(network.fetch).mockResolvedValueOnce(Response.json({ challenge: "something else" }));
    expect((await subscribe()).error).toMatchObject({ code: -32027, data: { reason: "challenge_failed" } });
    vi.mocked(network.fetch).mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } }));
    expect((await subscribe()).error).toMatchObject({ code: -32027 });
    const calls = vi.mocked(network.fetch).mock.calls.length;
    // A public name that points at a private address: refused before any request.
    vi.mocked(network.resolve).mockResolvedValueOnce(["8.8.8.8", "10.0.0.5"]);
    expect((await subscribe()).error).toMatchObject({ code: -32027, data: { reason: "connection_refused" } });
    expect((await subscribe({ delivery: { url: "http://hooks.stockroom-customer.com/", secret: SECRET } })).error?.code).toBe(-32602);
    expect(vi.mocked(network.fetch).mock.calls.length).toBe(calls);
  });

  it("renews the same subscription instead of adding one, and ends it once", async () => {
    const first = (await subscribe()).result!;
    expect(first.id).toMatch(/^sub_[0-9a-f]{32}$/);
    expect(first.deliveryStatus).toBeUndefined();
    const again = (await subscribe({ ttlMs: 1 })).result!;
    expect(again).toMatchObject({ id: first.id, deliveryStatus: { active: true } });
    // Asked for a millisecond, given the shortest time this server allows: five minutes.
    expect(Date.parse(again.refreshBefore) - Date.now()).toBeGreaterThan(4 * 60_000);

    const end = { name: "order.created", delivery: { url: URL_A } };
    expect((await events("unsubscribe", end)).error).toBeUndefined();
    expect((await events("unsubscribe", end)).error).toMatchObject({ code: -32023, data: { kind: "subscription" } });
  });

  it(`allows ${SUBSCRIPTIONS_MAX} subscriptions per user`, async () => {
    for (let i = 0; i < SUBSCRIPTIONS_MAX; i++) {
      expect((await subscribe({ delivery: { url: `${URL_A}/${i}`, secret: SECRET } })).error).toBeUndefined();
    }
    expect((await subscribe({ delivery: { url: `${URL_A}/one-more`, secret: SECRET } })).error).toMatchObject({ code: -32025, data: { limit: "subscriptions" } });
    // Renewing one of the ten still works.
    expect((await subscribe({ delivery: { url: `${URL_A}/0`, secret: SECRET } })).error).toBeUndefined();
  });
});

describe("delivery", () => {
  it("an order reaches the subscriber through the real queue, signed with the subscriber's secret", async () => {
    const { id } = (await subscribe()).result!;
    const saved = await order();
    await vi.waitUntil(() => received.length > 0, { timeout: 45_000, interval: 250 });

    const { url, headers, body, event } = received[0]!;
    expect(url).toBe(URL_A);
    expect(event).toMatchObject({ name: "order.created", data: { orderNo: saved.orderNo } });
    expect(positionOf(event.cursor)).toBeGreaterThan(0);
    expect(headers["x-mcp-subscription-id"]).toBe(id);
    const expected = createHmac("sha256", Buffer.from(SECRET.slice(6), "base64")).update(`${headers["webhook-id"]}.${headers["webhook-timestamp"]}.${body}`).digest("base64");
    expect(headers["webhook-signature"]).toBe(`v1,${expected}`);
    expect(body).not.toContain(ctx.orgId);
  });

  it("ignores a message delivered twice, and an event published twice", async () => {
    await subscribe();
    const { messages, env: held } = await heldDelivery();
    expect(messages).toHaveLength(1);
    await run(messages[0], held);
    expect(await run(messages[0], held)).toEqual({ acked: true, retried: false });
    await run({ kind: "publish", tenant: envelopeOf(ctx) }, held);
    expect(messages).toHaveLength(1);
    expect(received).toHaveLength(1);
  });

  it("sends an event once when two copies of its message run at the same moment", async () => {
    await subscribe();
    const { messages, env: held } = await heldDelivery();
    const results = await Promise.all([run(messages[0], held), run(messages[0], held)]);
    expect(received).toHaveLength(1);
    // The second copy comes back later, and then finds nothing to do.
    expect(results.filter((r) => r.retried)).toHaveLength(1);
    expect(await run(messages[0], held, 2)).toEqual({ acked: true, retried: false });
    expect(received).toHaveLength(1);
  });

  it("a queue that is down loses nothing: the daily sweep publishes the event", async () => {
    await subscribe();
    const down = { send: () => Promise.reject(new Error("queue down")) } as unknown as Queue;
    await (await dataLayer()).run("test_order", "write", (query) => createOrderWithEvents(query, ctx.orgId, 1, [{ sku: "SKU-001", quantity: 1 }]));
    await expect(askToPublish(down, envelopeOf(ctx))).resolves.toBeUndefined();

    const held = heldQueue();
    await sweepOutboxes(held.env);
    const mine = held.messages.find((m) => m.tenant.orgId === ctx.orgId);
    expect(mine).toMatchObject({ kind: "publish", tenant: { userId: "service-outbox-sweep" } });
    held.messages.length = 0;
    await run(mine, held.env);
    await run(held.messages[0], held.env);
    expect(received).toHaveLength(1);
    // The company's audit log names the job: no person did this.
    const log = async () => (await callTool(1, "list_audit_log", { tool: "outbox_sweep" })).result?.structuredContent as { calls: { userId: string; outcome: string }[] };
    expect((await log()).calls).toEqual([expect.objectContaining({ userId: "service-outbox-sweep", outcome: "ok" })]);
  });

  it("tries a failing address again with the same ID, then gives up, and the event stays readable", async () => {
    await subscribe();
    const { messages, env: held, saved } = await heldDelivery();
    answer = () => new Response("an internal detail", { status: 500 });
    expect(await run(messages[0], held, 1)).toEqual({ acked: false, retried: true });
    expect(await run(messages[0], held, ATTEMPTS_MAX)).toEqual({ acked: true, retried: false });
    expect(new Set(received.map((r) => r.headers["webhook-id"])).size).toBe(1);
    // Given up: later copies send nothing.
    await run(messages[0], held, 1);
    expect(received).toHaveLength(2);

    const status = (await subscribe()).result!.deliveryStatus!;
    expect(status).toMatchObject({ lastError: "http_5xx", lastDeliveryAt: null });
    expect(JSON.stringify(status)).not.toContain("an internal detail");
    expect((await poll("order.created", cursorOf(0))).events[0]?.data).toMatchObject({ orderNo: saved.orderNo });
  });

  it("does not try again after 410, and checks the address again before every delivery", async () => {
    await subscribe();
    const first = await heldDelivery();
    answer = () => new Response(null, { status: 410 });
    expect(await run(first.messages[0], first.env)).toEqual({ acked: true, retried: false });
    const second = await heldDelivery();
    // The name now points inside a private network (DNS rebinding): nothing is sent.
    vi.mocked(network.resolve).mockResolvedValue(["169.254.169.254"]);
    expect(await run(second.messages[0], second.env)).toEqual({ acked: false, retried: true });
    expect(received).toHaveLength(1);
  });

  it("signs with both secrets for a while after the subscriber changes it", async () => {
    await subscribe();
    await subscribe({ delivery: { url: URL_A, secret: SECRET_2 } });
    const { messages, env: held } = await heldDelivery();
    await run(messages[0], held);
    expect(received[0]!.headers["webhook-signature"]!.split(" ")).toHaveLength(2);
  });

  it("a new subscription with a cursor is sent what it missed; one without starts from now", async () => {
    await order();
    await subscribe({ cursor: cursorOf(0) });
    await vi.waitUntil(() => received.length > 0, { timeout: 45_000, interval: 250 });
    await subscribe({ delivery: { url: `${URL_A}/new`, secret: SECRET } });
    expect(received.map((r) => r.url)).toEqual([URL_A]);
  });

  it("drops a message it did not write", async () => {
    const held = heldQueue();
    expect(await run({ kind: "deliver", url: "https://evil.example" }, held.env)).toEqual({ acked: true, retried: false });
    expect(received).toEqual([]);
  });
});

describe("which addresses a webhook may use", () => {
  it.each([
    "http://hooks.acme.com/",
    "https://user:pass@hooks.acme.com/",
    "https://hooks.acme.com:8443/",
    "https://127.0.0.1/",
    "https://2130706433/",
    "https://0x7f.1/",
    "https://[::1]/",
    "https://localhost/",
    "https://db.internal/",
    "https://printer.local./",
    "https://stockroom.workers.dev/mcp",
    "not a url",
  ])("refuses %s", (url) => expect(urlProblem(url, "stockroom.workers.dev")).not.toBeNull());

  it("accepts an ordinary https address", () => expect(urlProblem("https://hooks.acme.com/in?x=1", "stockroom.workers.dev")).toBeNull());

  it("knows public addresses from private, local and reserved ones", () => {
    for (const ip of ["8.8.8.8", "104.16.1.1", "172.32.0.1", "2606:4700::1111"]) expect(isPublicAddress(ip), ip).toBe(true);
    for (const ip of [
      "0.0.0.0", "10.1.2.3", "100.64.0.1", "127.0.0.1", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.1.1", "198.18.0.1", "224.0.0.1",
      "255.255.255.255", "999.1.1.1", "::1", "::", "::ffff:10.0.0.1", "fe80::1", "fc00::1", "fd12::1", "2001:db8::1", "2002:0a00:0001::", "64:ff9b::a00:1", "",
    ]) expect(isPublicAddress(ip), ip).toBe(false);
  });

  it("takes only secrets of 24 to 64 bytes", () => {
    expect(secretBytes(SECRET)).toHaveLength(32);
    for (const bad of ["", "abc", "whsec_", `whsec_${btoa("x".repeat(23))}`, `whsec_${btoa("x".repeat(65))}`]) expect(secretBytes(bad), bad).toBeNull();
  });
});
