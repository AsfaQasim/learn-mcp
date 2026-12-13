import { DurableObject } from "cloudflare:workers";
import { Subscriptions, SUBSCRIPTIONS_MAX, type NewSubscription, type OpenDelivery, type SaveResult } from "./subscriptions";
import { tenantObjectName, type TenantContext } from "./tenant";
import type { EventName } from "./events";
import type { WebhookError } from "./webhook";

/**
 * UserState: ONE Durable Object per signed-in user per company, named
 * org:<orgId>:user:<userId> (tenant.ts, tenantObjectName). It holds three small pieces of
 * state that must be strongly consistent for that user:
 *
 *   - a draft order, built over several tool calls (add_to_draft ... submit_draft),
 *   - a rate-limit log of the user's recent write-tool calls (20 a minute), and
 *   - from step 15, the user's event subscriptions and what was sent to each (subscriptions.ts).
 *
 * Why a Durable Object and not KV or Neon: KV is eventually consistent (two quick calls
 * could both read the old count), and Neon is the business source of truth, not a scratch
 * pad for half-built orders. One object per user is a single-threaded place where a
 * read-then-write can never interleave with another call for the same user.
 *
 * Why the /mcp handler stays stateless: this object is NOT an MCP session (the old McpAgent
 * pattern kept one object per session). The handler is still built per request; it only
 * calls this object over RPC for the few tools that need per-user state, and the object
 * outlives any session, client or device the user connects from.
 *
 * Storage is the object's own SQLite database (exports.durableObject with storage "sqlite" in cloudflare.config.ts), used
 * through the SYNCHRONOUS sql API: each RPC method runs start to finish without awaiting,
 * so no other call can run in between. That is what makes the rate limit exact even when
 * calls arrive at the same moment.
 */

/** A draft left untouched this long is cleared by the alarm. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
/** Write-tool calls allowed per user in any rolling window of WRITE_WINDOW_MS. */
export const WRITE_LIMIT = 20;
export const WRITE_WINDOW_MS = 60 * 1000;

export interface DraftLine {
  sku: string;
  product: string;
  quantity: number;
  /** The list price when the line was added, for an estimate only: submit_draft charges today's price. */
  listPrice: number;
}

export interface Draft {
  customerId: number | null;
  customer: string | null;
  lines: DraftLine[];
  /** Goes up by one on every change, so submit_draft clears only the draft it saved. */
  version: number;
  /** Milliseconds since the epoch. */
  updatedAt: number;
}

export type RateCheck = { allowed: true; remaining: number } | { allowed: false; retryAfterSeconds: number };

export type AddResult = { ok: true; draft: Draft } | { ok: false; reason: string };

export interface AddRequest {
  customer: { id: number; name: string } | null;
  lines: DraftLine[];
  maxLines: number;
  maxQuantity: number;
}

export class UserState extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  private readonly subscriptions: Subscriptions;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // Runs on every start of the object (cheap: IF NOT EXISTS). No business data here,
    // only this user's draft and their recent write calls.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS draft_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        customer_id INTEGER,
        customer_name TEXT,
        version INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS draft_lines (
        sku TEXT PRIMARY KEY,
        product TEXT NOT NULL,
        quantity INTEGER NOT NULL,
        list_price REAL NOT NULL,
        position INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS write_calls (at INTEGER NOT NULL);
    `);
    this.subscriptions = new Subscriptions(this.sql);
  }

  /**
   * Records one write-tool call if the user is under the limit. A rolling window: the
   * calls of the last minute count, so a burst at second 59 cannot double up with one at
   * second 61 the way a fixed per-minute counter would allow.
   */
  checkWrite(now: number = Date.now()): RateCheck {
    this.sql.exec("DELETE FROM write_calls WHERE at <= ?", now - WRITE_WINDOW_MS);
    const used = this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM write_calls").one().n;
    if (used >= WRITE_LIMIT) {
      const oldest = this.sql.exec<{ at: number }>("SELECT min(at) AS at FROM write_calls").one().at;
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((oldest + WRITE_WINDOW_MS - now) / 1000)) };
    }
    this.sql.exec("INSERT INTO write_calls (at) VALUES (?)", now);
    return { allowed: true, remaining: WRITE_LIMIT - used - 1 };
  }

  /** The current draft, or null when there is none. */
  getDraft(): Draft | null {
    const meta = this.sql
      .exec<{ customer_id: number | null; customer_name: string | null; version: number; updated_at: number }>(
        "SELECT customer_id, customer_name, version, updated_at FROM draft_meta WHERE id = 1",
      )
      .toArray()[0];
    if (!meta) return null;
    const lines = this.sql
      .exec<{ sku: string; product: string; quantity: number; list_price: number }>(
        "SELECT sku, product, quantity, list_price FROM draft_lines ORDER BY position",
      )
      .toArray()
      .map((l) => ({ sku: l.sku, product: l.product, quantity: l.quantity, listPrice: l.list_price }));
    return { customerId: meta.customer_id, customer: meta.customer_name, lines, version: meta.version, updatedAt: meta.updated_at };
  }

  /**
   * Adds lines (a SKU already in the draft gets the new quantity added to it) and, if given,
   * sets the customer. All or nothing: if any line would break a limit, nothing changes.
   */
  addToDraft(request: AddRequest, now: number = Date.now()): AddResult {
    return this.ctx.storage.transactionSync((): AddResult => {
      const current = this.getDraft();
      const lines = new Map((current?.lines ?? []).map((l) => [l.sku, { ...l }]));
      for (const line of request.lines) {
        const existing = lines.get(line.sku);
        const quantity = (existing?.quantity ?? 0) + line.quantity;
        if (quantity > request.maxQuantity) {
          return { ok: false, reason: `${line.sku} would have ${quantity} units, more than the ${request.maxQuantity} allowed on one line.` };
        }
        lines.set(line.sku, { ...line, quantity });
      }
      if (lines.size > request.maxLines) {
        return { ok: false, reason: `A draft can have at most ${request.maxLines} products; this would make ${lines.size}.` };
      }

      const version = (current?.version ?? 0) + 1;
      const customer = request.customer ?? (current?.customerId != null ? { id: current.customerId, name: current.customer ?? "" } : null);
      this.sql.exec(
        `INSERT INTO draft_meta (id, customer_id, customer_name, version, updated_at) VALUES (1, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET customer_id = excluded.customer_id, customer_name = excluded.customer_name,
           version = excluded.version, updated_at = excluded.updated_at`,
        customer?.id ?? null,
        customer?.name ?? null,
        version,
        now,
      );
      this.sql.exec("DELETE FROM draft_lines");
      let position = 0;
      for (const l of lines.values()) {
        this.sql.exec(
          "INSERT INTO draft_lines (sku, product, quantity, list_price, position) VALUES (?, ?, ?, ?, ?)",
          l.sku,
          l.product,
          l.quantity,
          l.listPrice,
          position++,
        );
      }
      this.scheduleAlarm();
      return { ok: true, draft: this.getDraft()! };
    });
  }

  /** Clears the draft. Returns whether there was one. */
  clearDraft(): boolean {
    const had = this.getDraft() !== null;
    this.deleteDraft();
    return had;
  }

  /**
   * Clears the draft only if it is still the version submit_draft saved, so a line added
   * by another call while the order was being written is not thrown away.
   */
  clearDraftIfVersion(version: number): boolean {
    const current = this.getDraft();
    if (!current || current.version !== version) return false;
    this.deleteDraft();
    return true;
  }

  /**
   * The cleanup alarm. When no request arrives, the object is evicted from memory and costs
   * nothing; its SQLite storage stays. The alarm wakes it once, clears a draft left
   * untouched for DRAFT_TTL_MS, forgets old write calls, and sets itself again only if a
   * (newer) draft is still there to watch.
   */
  override async alarm(): Promise<void> {
    const now = Date.now();
    const draft = this.getDraft();
    if (draft && now - draft.updatedAt >= DRAFT_TTL_MS) {
      this.deleteDraft();
      console.log(JSON.stringify({ event: "draft_expired", lines: draft.lines.length }));
    }
    this.sql.exec("DELETE FROM write_calls WHERE at <= ?", now - WRITE_WINDOW_MS);
    this.scheduleAlarm();
  }

  // ------------------------------------------- step 15: event subscriptions (subscriptions.ts)

  /** Before subscribing: is there room, and did this address already pass the challenge? */
  subscriptionCheck(id: string, url: string): { hasRoom: boolean; max: number; verified: boolean } {
    const now = Date.now();
    return { hasRoom: this.subscriptions.hasRoom(id, now), max: SUBSCRIPTIONS_MAX, verified: this.subscriptions.isVerified(url, now) };
  }
  saveSubscription(sub: NewSubscription): SaveResult {
    return this.subscriptions.save(sub, Date.now());
  }
  removeSubscription(id: string): boolean {
    return this.subscriptions.remove(id);
  }
  removeSubscriptions(): void {
    this.subscriptions.removeAll();
  }
  activeSubscriptions(): { id: string; name: EventName }[] {
    return this.subscriptions.active(Date.now());
  }
  announceDeliveries(id: string, events: { eventId: string; seq: number }[]): string[] {
    return this.subscriptions.announce(id, events, Date.now());
  }
  openDelivery(id: string, eventId: string): OpenDelivery | "busy" | null {
    return this.subscriptions.open(id, eventId, Date.now());
  }
  closeDelivery(id: string, eventId: string, result: { done: boolean; error: WebhookError | null }): void {
    this.subscriptions.close(id, eventId, result, Date.now());
  }

  private deleteDraft(): void {
    this.sql.exec("DELETE FROM draft_lines");
    this.sql.exec("DELETE FROM draft_meta");
    this.scheduleAlarm();
  }

  /**
   * One alarm per object at a time: when the current draft would be DRAFT_TTL_MS old. Every
   * change moves it, and with no draft there is no alarm. The write-call log needs none: it
   * holds at most WRITE_LIMIT rows and checkWrite prunes it on every call.
   */
  private scheduleAlarm(): void {
    const draft = this.getDraft();
    if (draft) void this.ctx.storage.setAlarm(draft.updatedAt + DRAFT_TTL_MS);
    else void this.ctx.storage.deleteAlarm();
  }
}

/**
 * The signed-in user's own UserState object. The name comes only from the VERIFIED company
 * and user IDs in the tenant context, never from tool input, so no argument can reach
 * another user's draft or rate limit. The same user in two companies gets two objects.
 */
export function userStateOf(namespace: DurableObjectNamespace, ctx: Pick<TenantContext, "orgId" | "userId">) {
  // cloudflare.config.ts names the class as a string ("UserState"), so the binding's type does
  // not know its methods. This is the one place that says which class the namespace holds.
  const typed = namespace as DurableObjectNamespace<UserState>;
  return typed.get(typed.idFromName(tenantObjectName(ctx)));
}
