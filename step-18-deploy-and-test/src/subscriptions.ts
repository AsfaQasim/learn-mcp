import type { EventName } from "./events";
import { newWebhookId, type WebhookError } from "./webhook";

/**
 * One user's webhook subscriptions (step 15), kept in that user's own UserState Durable Object
 * (step 11), and what was already sent to each.
 *
 * The object is named from the verified company and user, so a subscription belongs to one
 * person in one company by construction. Its single thread makes "was this event sent already?"
 * exact: the queue may deliver a message twice, and the second one finds the event done.
 *
 * Every method is synchronous (SQLite in the same thread), like the draft and the rate limit.
 */

/** Per user and company. A chat app needs two or three. */
export const SUBSCRIPTIONS_MAX = 10;
/** How long a verified address needs no new challenge, and how long an old secret still signs. */
const VERIFIED_MS = 24 * 60 * 60 * 1000;
const OLD_SECRET_MS = 10 * 60 * 1000;
/** How long one attempt may hold an event. Longer than any request takes, so only a crashed attempt runs out. */
const CLAIM_MS = 30 * 1000;
/** How long "this event was sent" is remembered: far longer than the queue keeps a message. */
const SENT_KEPT_MS = 7 * 24 * 60 * 60 * 1000;

export interface NewSubscription {
  id: string;
  name: EventName;
  url: string;
  secret: string;
  expiresAt: number;
}

export interface DeliveryStatus {
  active: boolean;
  lastDeliveryAt: string | null;
  lastError: WebhookError | null;
}

export interface SaveResult {
  /** False when this call renewed a subscription that was still alive. */
  isNew: boolean;
  /** The oldest event still on its way, or null. The client's cursor must stay before it. */
  oldestPending: number | null;
  status: DeliveryStatus;
}

export interface OpenDelivery {
  url: string;
  secrets: string[];
  webhookId: string;
  /** Everything up to here was delivered or given up on, so the client may store it. */
  safePosition: number;
}

export class Subscriptions {
  constructor(private readonly sql: SqlStorage) {
    sql.exec(`
      CREATE TABLE IF NOT EXISTS subscriptions (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        secret TEXT NOT NULL,
        old_secret TEXT,
        old_secret_until INTEGER,
        expires_at INTEGER NOT NULL,
        last_delivery_at INTEGER,
        last_error TEXT
      );
      CREATE TABLE IF NOT EXISTS deliveries (
        subscription_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        webhook_id TEXT NOT NULL,
        pending INTEGER NOT NULL,
        claimed_until INTEGER NOT NULL DEFAULT 0,
        at INTEGER NOT NULL,
        PRIMARY KEY (subscription_id, event_id)
      );
      CREATE TABLE IF NOT EXISTS verified_urls (url TEXT PRIMARY KEY, until INTEGER NOT NULL);
    `);
  }

  /** Forgets what has run out. Called by the methods below, so no alarm is needed for it. */
  private tidy(now: number): void {
    this.sql.exec("DELETE FROM subscriptions WHERE expires_at <= ?", now);
    this.sql.exec("DELETE FROM deliveries WHERE at <= ? OR subscription_id NOT IN (SELECT id FROM subscriptions)", now - SENT_KEPT_MS);
    this.sql.exec("DELETE FROM verified_urls WHERE until <= ?", now);
  }

  /** May this user add or renew this subscription? A renewal is always allowed. */
  hasRoom(id: string, now: number): boolean {
    this.tidy(now);
    const { others } = this.sql.exec<{ others: number }>("SELECT count(*) AS others FROM subscriptions WHERE id <> ?", id).one();
    return others < SUBSCRIPTIONS_MAX;
  }

  isVerified(url: string, now: number): boolean {
    return this.sql.exec("SELECT 1 FROM verified_urls WHERE url = ? AND until > ?", url, now).toArray().length > 0;
  }

  save(sub: NewSubscription, now: number): SaveResult {
    this.tidy(now);
    this.sql.exec("INSERT INTO verified_urls (url, until) VALUES (?1, ?2) ON CONFLICT (url) DO UPDATE SET until = max(until, ?2)", sub.url, now + VERIFIED_MS);
    const before = this.sql
      .exec<{ secret: string; last_delivery_at: number | null; last_error: string | null }>("SELECT secret, last_delivery_at, last_error FROM subscriptions WHERE id = ?", sub.id)
      .toArray()[0];
    if (!before) {
      this.sql.exec("INSERT INTO subscriptions (id, name, url, secret, expires_at) VALUES (?, ?, ?, ?, ?)", sub.id, sub.name, sub.url, sub.secret, sub.expiresAt);
    } else {
      // A new secret: the old one also signs for a few minutes, for messages already on their way.
      if (before.secret !== sub.secret) {
        this.sql.exec("UPDATE subscriptions SET old_secret = secret, old_secret_until = ?, secret = ? WHERE id = ?", now + OLD_SECRET_MS, sub.secret, sub.id);
      }
      this.sql.exec("UPDATE subscriptions SET expires_at = ? WHERE id = ?", sub.expiresAt, sub.id);
    }
    return {
      isNew: !before,
      oldestPending: this.oldestPending(sub.id),
      status: {
        active: true,
        lastDeliveryAt: before?.last_delivery_at ? new Date(before.last_delivery_at).toISOString() : null,
        lastError: (before?.last_error as WebhookError | null | undefined) ?? null,
      },
    };
  }

  /** Ends a subscription. False when there was none. */
  remove(id: string): boolean {
    const had = this.sql.exec("SELECT 1 FROM subscriptions WHERE id = ?", id).toArray().length > 0;
    this.sql.exec("DELETE FROM subscriptions WHERE id = ?", id);
    this.sql.exec("DELETE FROM deliveries WHERE subscription_id = ?", id);
    return had;
  }

  active(now: number): { id: string; name: EventName }[] {
    this.tidy(now);
    return this.sql.exec<{ id: string; name: EventName }>("SELECT id, name FROM subscriptions").toArray();
  }

  /** Notes that these events are on their way. Returns only the ones that were not sent before. */
  announce(id: string, events: { eventId: string; seq: number }[], now: number): string[] {
    const open: string[] = [];
    for (const { eventId, seq } of events) {
      this.sql.exec(
        "INSERT INTO deliveries (subscription_id, event_id, seq, webhook_id, pending, at) VALUES (?, ?, ?, ?, 1, ?) ON CONFLICT DO NOTHING",
        id,
        eventId,
        seq,
        newWebhookId(),
        now,
      );
      const { pending } = this.sql.exec<{ pending: number }>("SELECT pending FROM deliveries WHERE subscription_id = ? AND event_id = ?", id, eventId).one();
      if (pending) open.push(eventId);
    }
    return open;
  }

  /**
   * What an attempt needs, and claims the event for it. Null when there is nothing left to do
   * (sent already, unsubscribed or expired), and "busy" while another attempt is sending it: an
   * event can have two messages, when a person subscribes at the moment it is published.
   */
  open(id: string, eventId: string, now: number): OpenDelivery | "busy" | null {
    const [row] = this.sql
      .exec<{ url: string; secret: string; old_secret: string | null; old_secret_until: number | null; webhook_id: string; seq: number; claimed_until: number }>(
        `SELECT s.url, s.secret, s.old_secret, s.old_secret_until, d.webhook_id, d.seq, d.claimed_until
         FROM deliveries d JOIN subscriptions s ON s.id = d.subscription_id
         WHERE d.subscription_id = ? AND d.event_id = ? AND d.pending = 1 AND s.expires_at > ?`,
        id,
        eventId,
        now,
      )
      .toArray();
    if (!row) return null;
    if (row.claimed_until > now) return "busy";
    this.sql.exec("UPDATE deliveries SET claimed_until = ? WHERE subscription_id = ? AND event_id = ?", now + CLAIM_MS, id, eventId);
    const secrets = row.old_secret && (row.old_secret_until ?? 0) > now ? [row.secret, row.old_secret] : [row.secret];
    const oldest = this.oldestPending(id) ?? row.seq;
    return { url: row.url, secrets, webhookId: row.webhook_id, safePosition: oldest < row.seq ? oldest - 1 : row.seq };
  }

  /** Records how an attempt ended. `done` covers delivered and given up: nobody tries it again. */
  close(id: string, eventId: string, result: { done: boolean; error: WebhookError | null }, now: number): void {
    this.sql.exec("UPDATE deliveries SET claimed_until = 0, pending = ? WHERE subscription_id = ? AND event_id = ?", result.done ? 0 : 1, id, eventId);
    if (result.error === null) this.sql.exec("UPDATE subscriptions SET last_delivery_at = ?, last_error = NULL WHERE id = ?", now, id);
    else this.sql.exec("UPDATE subscriptions SET last_error = ? WHERE id = ?", result.error, id);
  }

  /** The person left the company: nothing is sent to them any more. */
  removeAll(): void {
    this.sql.exec("DELETE FROM subscriptions");
    this.sql.exec("DELETE FROM deliveries");
  }

  private oldestPending(id: string): number | null {
    return this.sql.exec<{ seq: number | null }>("SELECT min(seq) AS seq FROM deliveries WHERE subscription_id = ? AND pending = 1", id).one().seq;
  }
}
