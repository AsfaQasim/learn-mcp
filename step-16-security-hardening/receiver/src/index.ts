import { createHmac, timingSafeEqual } from "node:crypto";
import { DurableObject } from "cloudflare:workers";

/**
 * A webhook receiver, to prove that events really arrive (step 15). It stands in for the server
 * of a chat app or of a customer, so it shares no code with the MCP server and trusts nothing it
 * is sent:
 *
 *   POST /hook      checks the signature and the time, answers the challenge, keeps the event
 *   GET  /received  the last 50 events, for whoever holds the secret
 *
 * An event that arrives twice is kept once: eventId is the primary key. `times` counts the copies.
 */

const TOLERANCE_SECONDS = 5 * 60;

const same = (a: string, b: string): boolean => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
};

/** Standard Webhooks: HMAC-SHA256 over "id.timestamp.body" with the secret this receiver chose. */
function isSigned(headers: Headers, body: string, secret: string): boolean {
  const id = headers.get("webhook-id") ?? "";
  const timestamp = headers.get("webhook-timestamp") ?? "";
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > TOLERANCE_SECONDS) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const expected = `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64")}`;
  return (headers.get("webhook-signature") ?? "").split(" ").some((signature) => same(signature, expected));
}

interface Delivery {
  type?: string;
  challenge?: string;
  eventId?: string;
}

/** One object keeps the list: SQLite, so a write is visible to the very next read. */
export class Inbox extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS events (event_id TEXT PRIMARY KEY, subscription_id TEXT, body TEXT NOT NULL, times INTEGER NOT NULL, at INTEGER NOT NULL)");
  }

  keep(eventId: string, subscriptionId: string | null, body: string): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO events (event_id, subscription_id, body, times, at) VALUES (?, ?, ?, 1, ?) ON CONFLICT (event_id) DO UPDATE SET times = times + 1",
      eventId,
      subscriptionId,
      body,
      Date.now(),
    );
    this.ctx.storage.sql.exec("DELETE FROM events WHERE event_id NOT IN (SELECT event_id FROM events ORDER BY at DESC LIMIT 50)");
  }

  list() {
    return this.ctx.storage.sql
      .exec<{ subscription_id: string; body: string; times: number; at: number }>("SELECT subscription_id, body, times, at FROM events ORDER BY at DESC")
      .toArray()
      .map((r) => ({ receivedAt: new Date(r.at).toISOString(), subscriptionId: r.subscription_id, times: r.times, event: JSON.parse(r.body) as object }));
  }
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    const inbox = (env.INBOX as DurableObjectNamespace<Inbox>).getByName("inbox");

    if (request.method === "POST" && pathname === "/hook") {
      const body = await request.text();
      if (!isSigned(request.headers, body, env.WEBHOOK_SECRET)) return new Response("bad signature", { status: 401 });
      const delivery = JSON.parse(body) as Delivery;
      if (delivery.type === "verification") return Response.json({ challenge: delivery.challenge });
      if (typeof delivery.eventId !== "string") return new Response("no eventId", { status: 400 });
      await inbox.keep(delivery.eventId, request.headers.get("x-mcp-subscription-id"), body);
      return new Response(null, { status: 204 });
    }

    if (request.method === "GET" && pathname === "/received") {
      if (!same(request.headers.get("authorization") ?? "", `Bearer ${env.WEBHOOK_SECRET}`)) return new Response("unauthorized", { status: 401 });
      return Response.json(await inbox.list());
    }
    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
