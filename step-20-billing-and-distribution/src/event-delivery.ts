import { recordCall } from "./audit";
import { z } from "zod";
import { cursorOf, markPublished, OccurrenceSchema, occurrenceOf, unpublishedEvents, type StoredEvent } from "./events";
import { currentRole } from "./identity";
import { placementOf, tenantData, type TenantEnv, type TenantEnvelope, type TenantContext } from "./tenant";
import { inSpan } from "./spans";
import { userStateOf } from "./user-state";
import { deliver } from "./webhook";

/**
 * From the outbox to the subscribers (step 15), in two kinds of queue message:
 *
 *   publish  "company X has new events": reads the outbox, finds the subscribers and queues
 *            one deliver message per event and subscription
 *   deliver  one event for one subscription: one signed request to one address
 *
 * So a slow address never holds up create_order (which only wrote a row) and never holds up
 * the other subscribers (each has its own message and its own retries).
 *
 * A message can arrive twice. Publishing twice finds the events marked, and delivering twice
 * finds the event done in the subscriber's UserState object. When even that fails (the server
 * stopped between sending and noting it), the receiver sees the same webhook-id and eventId.
 *
 * There is no request and no token here. Who may receive is read from D1 each time: events go
 * to the CURRENT members of the event's own company, and to nobody else.
 */

/** Step 18: each environment has its own queues (cloudflare.config.ts), so only the end of the name is fixed. */
export const isEventsQueue = (name: string): boolean => name.endsWith("-events");

export interface EventEnv extends TenantEnv {
  AUTH_DB: D1Database;
  USER_STATE: DurableObjectNamespace;
  EVENTS_QUEUE: Queue;
}

const Id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const EnvelopeSchema = z.object({ orgId: Id, userId: Id, requestId: z.string().max(100) });
export const EventMessageSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("publish"), tenant: EnvelopeSchema }),
  z.object({
    kind: z.literal("deliver"),
    /** The SUBSCRIBER in the event's company, not the person who caused the event. */
    tenant: EnvelopeSchema,
    subscriptionId: z.string().regex(/^sub_[0-9a-f]{32}$/),
    event: OccurrenceSchema,
  }),
]);
export type EventMessage = z.infer<typeof EventMessageSchema>;
type DeliverMessage = Extract<EventMessage, { kind: "deliver" }>;

/** The daily sweep has no person behind it, so it runs under this name (sweepOutboxes). */
export const OUTBOX_SWEEP = "service-outbox-sweep";

const PUBLISH_BATCH = 50;
// A queue accepts 100 messages per call.
const SEND_BATCH = 100;
/** Five attempts, 10 s, 30 s, 90 s and 270 s apart, then the event is given up for this subscriber. */
export const ATTEMPTS_MAX = 5;
export const deliveryDelay = (attempts: number): number => 10 * 3 ** Math.min(attempts - 1, 3);

async function sendAll(queue: Pick<Queue, "sendBatch">, messages: EventMessage[]): Promise<void> {
  for (let i = 0; i < messages.length; i += SEND_BATCH) {
    const batch = messages.slice(i, i + SEND_BATCH).map((body) => ({ body }));
    await inSpan("queue send", { request_id: batch[0]?.body.tenant.requestId, messages: batch.length }, () => queue.sendBatch(batch));
  }
}

/**
 * Asks for a company's outbox to be published. Called after a commit. If the queue is down the
 * tool call still succeeds: the event waits in the outbox for the next order or the daily sweep.
 */
export async function askToPublish(queue: Pick<Queue, "send">, tenant: TenantEnvelope): Promise<void> {
  try {
    await inSpan("queue send", { request_id: tenant.requestId, messages: 1 }, () => queue.send({ kind: "publish", tenant } satisfies EventMessage));
  } catch {
    console.error(JSON.stringify({ event: "publish_deferred", requestId: tenant.requestId }));
  }
}

/** Queues the given events for one subscription, leaving out the ones it already got. */
export async function queueFor(
  env: Pick<EventEnv, "USER_STATE" | "EVENTS_QUEUE">,
  subscriber: TenantEnvelope,
  subscriptionId: string,
  events: StoredEvent[],
): Promise<number> {
  if (events.length === 0) return 0;
  const open = new Set(await userStateOf(env.USER_STATE, subscriber).announceDeliveries(subscriptionId, events.map(({ eventId, seq }) => ({ eventId, seq }))));
  const messages = events
    .filter((e) => open.has(e.eventId))
    .map((e): EventMessage => ({ kind: "deliver", tenant: subscriber, subscriptionId, event: occurrenceOf(e) }));
  await sendAll(env.EVENTS_QUEUE, messages);
  return messages.length;
}

async function publish(env: EventEnv, tenant: TenantEnvelope): Promise<{ events: number; deliveries: number }> {
  const started = performance.now();
  const placement = await placementOf(env, tenant.orgId, tenant.requestId);
  const ctx: TenantContext = { ...tenant, role: "member", tier: placement.tier };
  const data = tenantData(env, ctx, placement);
  const events = await data.run("events_unpublished", "read", (query) => unpublishedEvents(query, tenant.orgId, PUBLISH_BATCH));
  if (events.length === 0) return { events: 0, deliveries: 0 };

  // Subscriptions live with each user, so the company's members are asked one by one. Asking
  // the CURRENT members also means that a person who was removed is never asked again.
  const members = await env.AUTH_DB.prepare('SELECT "userId" AS id FROM "member" WHERE "organizationId" = ?1').bind(tenant.orgId).all<{ id: string }>();
  let deliveries = 0;
  for (const { id: userId } of members.results) {
    const subscriber = { ...tenant, userId };
    for (const sub of await userStateOf(env.USER_STATE, subscriber).activeSubscriptions()) {
      deliveries += await queueFor(env, subscriber, sub.id, events.filter((e) => e.name === sub.name));
    }
  }
  // Marked only now. If this run stopped earlier, the next one starts again and every
  // subscriber's object leaves out what it already has.
  await data.run("events_published", "write", (query) => markPublished(query, tenant.orgId, events.map((e) => e.seq)));
  // A person's publish follows from their own audited tool call. The sweep's follows from nothing
  // a person did, so the company's audit log says who it was. A sweep with nothing to do writes no row.
  if (tenant.userId === OUTBOX_SWEEP) await recordCall(data, ctx, "outbox_sweep", "ok", performance.now() - started);
  if (events.length === PUBLISH_BATCH) await env.EVENTS_QUEUE.send({ kind: "publish", tenant } satisfies EventMessage);
  return { events: events.length, deliveries };
}

type Outcome = "delivered" | "nothing_to_do" | "not_a_member" | "given_up" | "retry";

async function deliverOne(env: EventEnv, message: DeliverMessage, attempts: number): Promise<{ outcome: Outcome; error?: string }> {
  const { tenant, subscriptionId, event } = message;
  const state = userStateOf(env.USER_STATE, tenant);
  // Retries can take minutes, and the person may have been removed since. Ask again, now.
  if ((await currentRole(env.AUTH_DB, tenant.orgId, tenant.userId)) === null) {
    await state.removeSubscriptions();
    return { outcome: "not_a_member" };
  }
  const open = await state.openDelivery(subscriptionId, event.eventId);
  if (!open) return { outcome: "nothing_to_do" };
  // Another copy is sending it right now. Look again later: by then it is done, or free to try.
  if (open === "busy") return { outcome: "retry", error: "busy" };

  const body = JSON.stringify({ ...event, cursor: cursorOf(open.safePosition) });
  const result = await deliver({ url: open.url, secrets: open.secrets, webhookId: open.webhookId, subscriptionId, body });
  const giveUp = !result.ok && (result.final || attempts >= ATTEMPTS_MAX);
  await state.closeDelivery(subscriptionId, event.eventId, { done: result.ok || giveUp, error: result.ok ? null : result.error });
  if (result.ok) return { outcome: "delivered" };
  return { outcome: giveUp ? "given_up" : "retry", error: result.error };
}

export async function handleEvents(batch: MessageBatch, env: EventEnv): Promise<void> {
  // Deliveries run side by side: one slow address must not hold up the others in the batch.
  await Promise.all(
    batch.messages.map(async (message) => {
      const parsed = EventMessageSchema.safeParse(message.body);
      if (!parsed.success) {
        console.error(JSON.stringify({ event: "event_message_invalid" }));
        return message.ack();
      }
      const body = parsed.data;
      const log = { event: `event_${body.kind}`, orgId: body.tenant.orgId, requestId: body.tenant.requestId, attempts: message.attempts };
      try {
        const result = await inSpan(`queue event_${body.kind}`, { request_id: body.tenant.requestId, attempts: message.attempts }, async (set) => {
          const done = body.kind === "publish" ? await publish(env, body.tenant) : await deliverOne(env, body, message.attempts);
          if ("outcome" in done) set({ outcome: done.outcome });
          return done;
        });
        console.log(JSON.stringify({ ...log, ...(body.kind === "deliver" ? { eventId: body.event.eventId, subscriptionId: body.subscriptionId } : {}), ...result }));
        if ("outcome" in result && result.outcome === "retry") message.retry({ delaySeconds: deliveryDelay(message.attempts) });
        else message.ack();
      } catch {
        // A database or an object that cannot be reached: the same message again, a little later.
        console.error(JSON.stringify({ ...log, outcome: "retry" }));
        message.retry({ delaySeconds: deliveryDelay(message.attempts) });
      }
    }),
  );
}

/**
 * The daily safety net (cloudflare.config.ts, triggers.scheduled): asks every company's outbox
 * to be published, for events whose queue message was lost. Nobody is signed in, so it runs
 * under its own name and can do one thing only: ask for publishing. It reads no company data.
 */
export async function sweepOutboxes(env: EventEnv): Promise<void> {
  const companies = await env.AUTH_DB.prepare('SELECT "id" FROM "organization"').all<{ id: string }>();
  const requestId = crypto.randomUUID();
  await sendAll(
    env.EVENTS_QUEUE,
    companies.results.map(({ id }): EventMessage => ({ kind: "publish", tenant: { orgId: id, userId: OUTBOX_SWEEP, requestId } })),
  );
  console.log(JSON.stringify({ event: "outbox_sweep", identity: OUTBOX_SWEEP, companies: companies.results.length, requestId }));
}
