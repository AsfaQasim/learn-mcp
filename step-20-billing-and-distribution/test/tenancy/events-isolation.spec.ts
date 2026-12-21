import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { handleEvents, type EventEnv, type EventMessage } from "../../src/event-delivery";
import { createOrderWithEvents, cursorOf, type Occurrence } from "../../src/events";
import { placementOf, tenantData } from "../../src/tenant";
import { network } from "../../src/webhook";
import { flowFetch, type Caller, newCaller, reconnect, verifyEmail } from "../callers";
import { asCaller, BASE, callTool, rpcAs } from "../mcp";
import { peekClaims } from "../oauth-flow";
import { loadTinyCompany, orgOf } from "../pg";

/**
 * Step 15 cross-tenant checks. Events leave the server on their own, so the question is who
 * receives them: the current members of the event's company who subscribed, and nobody else.
 *   A, B   two companies, each with its admin
 *   aInB   A's person again, now as a member of company B
 * All three subscribe to order.created, each with their own address.
 */

const SECRET = `whsec_${Buffer.from("s".repeat(32)).toString("base64")}`;
let A: Caller;
let B: Caller;
let aInB: { accessToken: string };
const sent: { url: string; event: Occurrence }[] = [];

const as = <T = Record<string, unknown>>(caller: { accessToken: string }, method: string, params: Record<string, unknown>) =>
  rpcAs<T>({}, `events/${method}`, params, asCaller(caller.accessToken));
const addressOf = (who: string) => `https://hooks.stockroom-customer.com/${who}`;
const subscribe = (caller: { accessToken: string }, who: string) =>
  as<{ id: string; cursor: string }>(caller, "subscribe", { name: "order.created", delivery: { url: addressOf(who), secret: SECRET } });
const userOf = (caller: { accessToken: string }) => String(peekClaims(caller.accessToken).sub);

/** An order in one company, published: returns the deliver messages it leads to, not yet delivered. */
async function publishOrder(caller: Caller) {
  const tenant = { orgId: orgOf(caller), userId: userOf(caller), requestId: "isolation" };
  const placement = await placementOf(env, tenant.orgId);
  const data = tenantData(env, { ...tenant, role: "admin", tier: placement.tier }, placement);
  const order = await data.run("test_order", "write", (query) => createOrderWithEvents(query, tenant.orgId, 1, [{ sku: "SKU-001", quantity: 1 }]));
  const messages: EventMessage[] = [];
  const held = {
    AUTH_DB: env.AUTH_DB,
    USER_STATE: env.USER_STATE,
    HYPERDRIVE: env.HYPERDRIVE,
    HYPERDRIVE_ENTERPRISE: env.HYPERDRIVE_ENTERPRISE,
    TENANT_CACHE: env.TENANT_CACHE,
    EVENTS_QUEUE: { sendBatch: async (batch: Iterable<{ body: EventMessage }>) => void messages.push(...[...batch].map((m) => m.body)) } as unknown as Queue,
  } satisfies EventEnv;
  const run = async (body: EventMessage) => {
    const batch = createMessageBatch("learn-mcp-step-20-events", [{ id: "m", timestamp: new Date(), attempts: 1, body }]);
    await handleEvents(batch, held);
    return getQueueResult(batch, createExecutionContext());
  };
  await run({ kind: "publish", tenant });
  return { order, messages, run };
}

beforeAll(async () => {
  vi.spyOn(network, "resolve").mockResolvedValue(["8.8.8.8"]);
  vi.spyOn(network, "fetch").mockImplementation(async (url, init) => {
    const body = JSON.parse(String(init.body)) as { type?: string; challenge?: string };
    if (body.type === "verification") return Response.json({ challenge: body.challenge });
    sent.push({ url, event: body as unknown as Occurrence });
    return new Response(null, { status: 204 });
  });

  A = await newCaller("event-a");
  B = await newCaller("event-b");
  await loadTinyCompany(orgOf(A));
  await loadTinyCompany(orgOf(B));
  const invite = (await callTool(1, "invite_member", { email: A.email }, asCaller(B.accessToken))).result?.structuredContent as { acceptUrl: string };
  await verifyEmail(A); // invitations need a verified email (S07-22)
  const accepted = await flowFetch(`${BASE}/api/auth/organization/accept-invitation`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE, cookie: A.cookie },
    body: JSON.stringify({ invitationId: new URL(invite.acceptUrl).searchParams.get("id") ?? "" }),
  });
  expect(accepted.status).toBe(200);
  aInB = await reconnect(A.email, { companyId: orgOf(B) });

  for (const [caller, who] of [[A, "a"], [B, "b"], [aInB, "a-in-b"]] as const) {
    const reply = await subscribe(caller, who);
    expect(reply.error, who).toBeUndefined();
  }
}, 240_000);
beforeEach(() => void (sent.length = 0));
afterAll(() => vi.restoreAllMocks());

describe("events stay in their company", () => {
  it("an order reaches the subscribers of its own company and nobody else", async () => {
    const fromA = await publishOrder(A);
    for (const message of fromA.messages) await fromA.run(message);
    // A's person is also a member of B, with a subscription there: that one must stay silent.
    expect(sent.map((s) => s.url)).toEqual([addressOf("a")]);

    sent.length = 0;
    const fromB = await publishOrder(B);
    for (const message of fromB.messages) await fromB.run(message);
    expect(sent.map((s) => s.url).sort()).toEqual([addressOf("a-in-b"), addressOf("b")]);
    expect(sent.every((s) => "orderNo" in s.event.data && s.event.data.orderNo === fromB.order.orderNo)).toBe(true);
  });

  it("events/poll and list_recent_events show only the caller's company, whatever cursor they bring", async () => {
    const { order: ofB } = await publishOrder(B);
    const mine = (await as<{ events: Occurrence[] }>(A, "poll", { name: "order.created", cursor: cursorOf(0) })).result!.events;
    const theirs = (await as<{ events: Occurrence[] }>(B, "poll", { name: "order.created", cursor: cursorOf(0) })).result!.events;
    expect(theirs.some((e) => "orderNo" in e.data && e.data.orderNo === ofB.orderNo)).toBe(true);
    const idsOfB = new Set(theirs.map((e) => e.eventId));
    expect(mine.some((e) => idsOfB.has(e.eventId))).toBe(false);

    const listed = (await callTool(1, "list_recent_events", {}, asCaller(A.accessToken))).result?.structuredContent as { events: Occurrence[] };
    expect(listed.events.length).toBeGreaterThan(0);
    expect(listed.events.some((e) => idsOfB.has(e.eventId))).toBe(false);
  });

  it("nobody can end or renew another person's subscription: the same address is a different one", async () => {
    const end = (caller: { accessToken: string }, who: string) => as(caller, "unsubscribe", { name: "order.created", delivery: { url: addressOf(who) } });
    expect((await end(A, "b")).error?.code).toBe(-32023);
    expect((await end(aInB, "b")).error?.code).toBe(-32023);
    expect((await end(B, "a-in-b")).error?.code).toBe(-32023);
    const ids = await Promise.all([A, B, aInB].map(async (caller) => (await subscribe(caller, "shared")).result!.id));
    expect(new Set(ids).size).toBe(3);
    for (const caller of [A, B, aInB]) await end(caller, "shared");
  });

  it("a message whose envelope names another company finds no subscription and sends nothing", async () => {
    const { messages, run } = await publishOrder(B);
    const forB = messages.find((m) => m.tenant.userId === userOf(B))!;
    await run({ ...forB, tenant: { ...forB.tenant, orgId: orgOf(A), userId: userOf(A) } });
    // Not a member there at all.
    await run({ ...forB, tenant: { ...forB.tenant, orgId: orgOf(A) } });
    expect(sent).toEqual([]);
  });

  it("a person demoted while the event was on its way still gets it: every member may read orders", async () => {
    const setRole = (role: string) =>
      env.AUTH_DB.prepare('UPDATE "member" SET "role" = ?1 WHERE "organizationId" = ?2 AND "userId" = ?3').bind(role, orgOf(B), userOf(B)).run();
    const { order, messages, run } = await publishOrder(B);
    const forB = messages.find((m) => m.tenant.userId === userOf(B))!;
    await setRole("member");
    try {
      await run(forB);
      expect(sent.map((s) => s.url)).toEqual([addressOf("b")]);
      // Nothing an admin sees and a member does not: the event holds only what list_orders shows.
      expect(sent[0]!.event.data).toEqual({ orderNo: order.orderNo, orderDate: order.orderDate, customer: order.customer, total: order.total });
      expect((await callTool(1, "list_company_members", {}, asCaller(B.accessToken))).result?.isError).toBe(true);
    } finally {
      await setRole("admin");
    }
  });

  it("a person removed while the event was on its way gets nothing, then or later", async () => {
    const { messages, run } = await publishOrder(B);
    const forA = messages.find((m) => m.tenant.userId === userOf(A))!;
    expect(forA).toBeDefined();
    await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "organizationId" = ?1 AND "userId" = ?2').bind(orgOf(B), userOf(A)).run();

    const result = await run(forA);
    expect(result.explicitAcks).toEqual(["m"]);
    expect(sent).toEqual([]);
    // The next event is not even queued for them, and their token no longer opens the company.
    const next = await publishOrder(B);
    expect(next.messages.map((m) => m.tenant.userId)).toEqual([userOf(B)]);
    await expect(callTool(1, "list_recent_events", {}, asCaller(aInB.accessToken))).rejects.toThrow("403");
  });
});
