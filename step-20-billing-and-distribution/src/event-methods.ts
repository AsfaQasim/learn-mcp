import { createHash } from "node:crypto";
import { ProtocolError, ProtocolErrorCode, type McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { queueFor, type EventEnv } from "./event-delivery";
import { cursorOf, EVENT_NAMES, EVENT_TYPES, eventsAfter, headOf, isEventName, occurrenceOf, positionOf, type EventName } from "./events";
import type { MethodDoor } from "./guard";
import { envelopeOf, type TenantContext, type TenantData } from "./tenant";
import { userStateOf } from "./user-state";
import { secretBytes, urlProblem, verify } from "./webhook";

/**
 * The MCP Events extension (step 15): how an app subscribes to this server's events.
 *
 *   events/list         the two events, their payloads and how each can be received
 *   events/poll         "what happened since my cursor?"  Nothing is stored here for it.
 *   events/subscribe    "send it to this address"         Kept in the user's UserState object.
 *   events/unsubscribe  "stop sending"
 *
 * Push (events/stream) is not offered: it needs one open connection per subscription for hours,
 * and this server is stateless. Asking for it gets a clear "unsupported", as the spec wants.
 *
 * Both events concern the whole company, so every member may subscribe. The company and the
 * user always come from the verified token, never from a request.
 */

export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";

// The extension's own error codes.
const HEADER_MISMATCH = -32020;
const NOT_FOUND = -32023;
const RESOURCE_EXHAUSTED = -32025;
const UNSUPPORTED = -32026;
const CALLBACK_ENDPOINT = -32027;

/** A minute: quick enough for a person, and it lets the free Neon database go back to sleep. */
const POLL_MS = 60_000;
const POLL_DEFAULT = 50;
const POLL_MAX = 100;
const MINUTE = 60_000;
const TTL_MIN_MS = 5 * MINUTE;
const TTL_DEFAULT_MS = 60 * MINUTE;
const TTL_MAX_MS = 24 * 60 * MINUTE;

const complete = { resultType: "complete" as const };
const invalid = (message: string) => new ProtocolError(ProtocolErrorCode.InvalidParams, message);

const Subscription = { name: z.string().max(100), arguments: z.record(z.string(), z.unknown()).optional() };
const Replay = { cursor: z.string().max(100).nullish(), maxAgeMs: z.number().int().min(0).optional() };
const ListSchema = z.object({ cursor: z.string().optional() });
const PollSchema = z.object({ ...Subscription, ...Replay, maxEvents: z.number().int().min(1).optional() });
const StreamSchema = z.object(Subscription);
const SubscribeSchema = z.object({
  ...Subscription,
  ...Replay,
  delivery: z.object({ mode: z.string().optional(), url: z.string(), secret: z.string() }),
  ttlMs: z.number().int().min(0).nullish(),
});
const UnsubscribeSchema = z.object({ ...Subscription, delivery: z.object({ url: z.string() }) });

const DESCRIPTORS = EVENT_NAMES.map((name) => ({
  name,
  title: EVENT_TYPES[name].title,
  description: EVENT_TYPES[name].description,
  delivery: ["poll", "webhook"],
  // Neither event takes arguments: one subscription means all of them, for your company.
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  payloadSchema: z.toJSONSchema(EVENT_TYPES[name].payload),
}));

/** The same person, address and event always give the same ID. It is a label, not a key to anything. */
const subscriptionId = (tenant: Pick<TenantContext, "orgId" | "userId">, url: string, name: EventName): string =>
  `sub_${createHash("sha256").update(JSON.stringify([tenant.orgId, tenant.userId, url, name, {}])).digest("hex").slice(0, 32)}`;

export interface EventOptions {
  /** Scope, rate limit and audit for a method (guard.ts). */
  guarded: MethodDoor;
  env: Pick<EventEnv, "USER_STATE" | "EVENTS_QUEUE">;
  tenant: TenantContext;
  data: TenantData;
  baseUrl: string;
  logError: (method: string, error: unknown) => void;
}

export function registerEvents(server: McpServer, options: EventOptions): void {
  const { guarded, env, tenant, data, baseUrl, logError } = options;
  // A subscription makes this server send data out, so a connection that may only read cannot make one.
  const changes = (method: string) => method === "events/subscribe" || method === "events/unsubscribe";
  const state = () => userStateOf(env.USER_STATE, tenant);
  server.server.registerCapabilities({ extensions: { [EVENTS_EXTENSION]: {} } });

  /** The checks every method with an event name shares. Anything unexpected becomes a plain, safe error. */
  const onEvent = <T>(method: string, params: { name: string; arguments?: Record<string, unknown> }, ctx: ServerContext, work: (name: EventName) => Promise<T>): Promise<T> => guarded(method, changes(method) ? "write" : "read", async () => {
    const header = ctx.http?.req?.headers.get("mcp-name");
    if (ctx.http?.req && header !== params.name) throw new ProtocolError(HEADER_MISMATCH, "The Mcp-Name header must repeat params.name.");
    const { name } = params;
    if (!isEventName(name)) throw new ProtocolError(NOT_FOUND, "There is no event with that name.", { kind: "event" });
    if (Object.keys(params.arguments ?? {}).length > 0) throw invalid(`${name} takes no arguments.`);
    try {
      return await work(name);
    } catch (error) {
      if (error instanceof ProtocolError) throw error;
      logError(method, error);
      throw new ProtocolError(ProtocolErrorCode.InternalError, "Events are not reachable right now. Try again in a few seconds.");
    }
  });
  const position = (cursor: string): number => {
    const seq = positionOf(cursor);
    if (seq === null) throw invalid("cursor is not one this server returned.");
    return seq;
  };

  server.server.setRequestHandler("events/list", { params: ListSchema }, async () => ({ ...complete, events: DESCRIPTORS }));

  server.server.setRequestHandler("events/poll", { params: PollSchema }, (params, ctx) =>
    onEvent("events/poll", params, ctx, async (name) => {
      const after = params.cursor == null ? null : position(params.cursor);
      const page = await data.run("events_poll", "read", async (query) =>
        after === null
          ? // No cursor means "from now on": nothing from the past, only a place to start.
            { events: [], position: await headOf(query, tenant.orgId), hasMore: false, truncated: false }
          : eventsAfter(query, tenant.orgId, name, after, { limit: Math.min(params.maxEvents ?? POLL_DEFAULT, POLL_MAX), maxAgeMs: params.maxAgeMs }),
      );
      return { ...complete, events: page.events.map(occurrenceOf), cursor: cursorOf(page.position), truncated: page.truncated, hasMore: page.hasMore, nextPollMs: POLL_MS };
    }),
  );

  server.server.setRequestHandler("events/stream", { params: StreamSchema }, (params, ctx) =>
    onEvent("events/stream", params, ctx, async (): Promise<Record<string, unknown>> => {
      throw new ProtocolError(UNSUPPORTED, "This server does not offer push. Use events/poll or events/subscribe.", { feature: "deliveryMode", value: "push" });
    }),
  );

  server.server.setRequestHandler("events/subscribe", { params: SubscribeSchema }, (params, ctx) =>
    onEvent("events/subscribe", params, ctx, async (name) => {
      const { mode, url: rawUrl, secret } = params.delivery;
      if (mode !== undefined && mode !== "webhook") {
        throw new ProtocolError(UNSUPPORTED, "events/subscribe delivers by webhook only.", { feature: "deliveryMode", value: mode });
      }
      if (!secretBytes(secret)) throw invalid("delivery.secret must be whsec_ followed by the base64 of 24 to 64 random bytes.");
      const problem = urlProblem(rawUrl, new URL(baseUrl).hostname);
      if (problem) throw invalid(problem);
      const after = params.cursor == null ? null : position(params.cursor);

      // Subscribing makes this server call somebody, so it counts against the user's write limit.
      const rate = await state().checkWrite();
      if (!rate.allowed) throw new ProtocolError(RESOURCE_EXHAUSTED, `Too many changes. Try again in ${rate.retryAfterSeconds} seconds.`, { limit: "requests" });
      const id = subscriptionId(tenant, rawUrl, name);
      const before = await state().subscriptionCheck(id, rawUrl);
      if (!before.hasRoom) throw new ProtocolError(RESOURCE_EXHAUSTED, "You have the most subscriptions a user may have. End one first.", { limit: "subscriptions", max: before.max });
      if (!before.verified) {
        const failed = await verify({ url: rawUrl, secrets: [secret], subscriptionId: id });
        if (failed) {
          console.log(JSON.stringify({ event: "webhook_refused", reason: failed, requestId: tenant.requestId }));
          throw new ProtocolError(CALLBACK_ENDPOINT, "The callback address could not be confirmed.", { reason: failed });
        }
      }

      const ttl = Math.min(Math.max(params.ttlMs === undefined ? TTL_DEFAULT_MS : (params.ttlMs ?? TTL_MAX_MS), TTL_MIN_MS), TTL_MAX_MS);
      const expiresAt = Date.now() + ttl;
      const saved = await state().saveSubscription({ id, name, url: rawUrl, secret, expiresAt });

      // A new subscription with a cursor missed something: send it what happened since. A live
      // one is simply renewed, because its events are already on their way.
      const page = await data.run("events_replay", "read", async (query) =>
        saved.isNew && after !== null
          ? eventsAfter(query, tenant.orgId, name, after, { limit: POLL_MAX, maxAgeMs: params.maxAgeMs })
          : { events: [], position: await headOf(query, tenant.orgId), hasMore: false, truncated: false },
      );
      await queueFor(env, envelopeOf(tenant), id, page.events);
      const oldest = page.events[0]?.seq ?? saved.oldestPending;
      console.log(JSON.stringify({ event: "event_subscribed", name, isNew: saved.isNew, replayed: page.events.length, requestId: tenant.requestId }));
      return {
        ...complete,
        id,
        refreshBefore: new Date(expiresAt).toISOString(),
        // Never past an event that is still on its way: the client may store this cursor.
        cursor: cursorOf(oldest === null ? page.position : oldest - 1),
        // More than one page was waiting: the rest is read with events/poll from this cursor.
        truncated: page.truncated || page.hasMore,
        ...(saved.isNew ? {} : { deliveryStatus: saved.status }),
      };
    }),
  );

  server.server.setRequestHandler("events/unsubscribe", { params: UnsubscribeSchema }, (params, ctx) =>
    onEvent("events/unsubscribe", params, ctx, async (name) => {
      if (!(await state().removeSubscription(subscriptionId(tenant, params.delivery.url, name)))) {
        throw new ProtocolError(NOT_FOUND, "You have no subscription for that event and address.", { kind: "subscription" });
      }
      return complete;
    }),
  );
}
