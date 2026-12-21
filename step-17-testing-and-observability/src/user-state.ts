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

/** How long one submit_draft call owns the draft before a retry may take over. */
export const CLAIM_MS = 30_000;

export interface DraftLine {
  sku: string;
  product: string;
  quantity: number;
  /** The list price when the line was added, for an estimate only: submit_draft charges today's price. */
  listPrice: number;
}

export interface Draft {
  /** Stable across edits; a new draft gets a new ID. Used to identify a submitted order. */
  id: string;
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
        draft_id TEXT,
        submitting INTEGER NOT NULL DEFAULT 0,
        claim_id TEXT,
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
    const columns = this.sql.exec<{ name: string }>("PRAGMA table_info(draft_meta)").toArray();
    if (!columns.some((column) => column.name === "draft_id")) this.sql.exec("ALTER TABLE draft_meta ADD COLUMN draft_id TEXT");
    if (!columns.some((column) => column.name === "submitting")) this.sql.exec("ALTER TABLE draft_meta ADD COLUMN submitting INTEGER NOT NULL DEFAULT 0");
    if (!columns.some((column) => column.name === "claim_id")) this.sql.exec("ALTER TABLE draft_meta ADD COLUMN claim_id TEXT");
    this.sql.exec("UPDATE draft_meta SET draft_id = ? WHERE draft_id IS NULL", crypto.randomUUID());
    this.sql.exec("CREATE TABLE IF NOT EXISTS used_confirmations (id TEXT PRIMARY KEY, at INTEGER NOT NULL)");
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
      .exec<{ draft_id: string; customer_id: number | null; customer_name: string | null; version: number; updated_at: number }>(
        "SELECT draft_id, customer_id, customer_name, version, updated_at FROM draft_meta WHERE id = 1",
      )
      .toArray()[0];
    if (!meta) return null;
    const lines = this.sql
      .exec<{ sku: string; product: string; quantity: number; list_price: number }>(
        "SELECT sku, product, quantity, list_price FROM draft_lines ORDER BY position",
      )
      .toArray()
      .map((l) => ({ sku: l.sku, product: l.product, quantity: l.quantity, listPrice: l.list_price }));
    return { id: meta.draft_id, customerId: meta.customer_id, customer: meta.customer_name, lines, version: meta.version, updatedAt: meta.updated_at };
  }

  /**
   * Adds lines (a SKU already in the draft gets the new quantity added to it) and, if given,
   * sets the customer. All or nothing: if any line would break a limit, nothing changes.
   */
  addToDraft(request: AddRequest, now: number = Date.now()): AddResult {
    return this.ctx.storage.transactionSync((): AddResult => {
      if (this.isSubmitting()) return { ok: false, reason: "This draft is being submitted. Retry submit_draft to resolve it before editing." };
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
        `INSERT INTO draft_meta (id, draft_id, customer_id, customer_name, version, updated_at) VALUES (1, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET customer_id = excluded.customer_id, customer_name = excluded.customer_name,
           version = excluded.version, updated_at = excluded.updated_at`,
        current?.id ?? crypto.randomUUID(),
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

  /**
   * Clears the draft. Returns whether there was one, "busy" while a submission is running, or
   * "unconfirmed" when it cleared a draft whose submission never got an answer: that order may
   * have been saved. A submission still stalled somewhere then finds its draft gone and stops.
   */
  clearDraft(): boolean | "busy" | "unconfirmed" {
    const draft = this.getDraft();
    const submitting = this.isSubmitting();
    if (draft && submitting && Date.now() - draft.updatedAt < CLAIM_MS) return "busy";
    this.deleteDraft();
    return submitting ? "unconfirmed" : draft !== null;
  }

  /**
   * Clears the draft only if it is still the version submit_draft saved, so a line added
   * by another call while the order was being written is not thrown away.
   */
  clearSavedDraft(saved: Pick<Draft, "id" | "version">, claimId?: string): boolean {
    const current = this.getDraft();
    if (!current || current.id !== saved.id) return true;
    if (current.version !== saved.version) return false;
    const claim = this.sql.exec<{ submitting: number; claim_id: string | null }>("SELECT submitting, claim_id FROM draft_meta WHERE id = 1").one();
    if (claim.submitting === 1 && claim.claim_id !== claimId) return false;
    this.deleteDraft();
    return true;
  }

  /** Claim the snapshot before Neon is called. A retry can read the same claim after a crash. */
  beginSubmission(): (Draft & { claimId: string; recovered: boolean }) | "busy" | null {
    return this.ctx.storage.transactionSync(() => {
      const draft = this.getDraft();
      if (!draft) return null;
      // A live request owns the claim for 30 seconds. After an interrupted request,
      // submit_draft can take it over and check the database's durable receipt.
      const recovered = this.isSubmitting();
      if (recovered && Date.now() - draft.updatedAt < CLAIM_MS) return "busy";
      const claimId = crypto.randomUUID();
      this.sql.exec("UPDATE draft_meta SET submitting = 1, claim_id = ?, updated_at = ? WHERE id = 1", claimId, Date.now());
      this.scheduleAlarm();
      return { ...draft, claimId, recovered };
    });
  }

  /** Release a failed, definitely uncommitted attempt so the user can edit or retry. */
  releaseSubmission(saved: Pick<Draft, "id" | "version">, claimId: string): void {
    const current = this.getDraft();
    if (current?.id === saved.id && current.version === saved.version) {
      this.sql.exec("UPDATE draft_meta SET submitting = 0, claim_id = NULL WHERE id = 1 AND claim_id = ?", claimId);
    }
  }

  /** Fences a stale attempt after it obtains the company's database lock. */
  isCurrentSubmission(saved: Pick<Draft, "id" | "version">, claimId: string): boolean {
    const current = this.getDraft();
    if (current?.id !== saved.id || current.version !== saved.version) return false;
    const claim = this.sql.exec<{ submitting: number; claim_id: string | null }>("SELECT submitting, claim_id FROM draft_meta WHERE id = 1").one();
    return claim.submitting === 1 && claim.claim_id === claimId;
  }

  private isSubmitting(): boolean {
    return this.sql.exec<{ submitting: number }>("SELECT submitting FROM draft_meta WHERE id = 1").toArray()[0]?.submitting === 1;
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

  /**
   * Step 16: true the first time a confirmation is used, false ever after. The object handles one
   * call at a time, so of two copies sent together only one gets through. Kept for an hour: a
   * confirmation is valid for five minutes.
   */
  useConfirmation(id: string): boolean {
    const now = Date.now();
    this.sql.exec("DELETE FROM used_confirmations WHERE at <= ?", now - 60 * 60 * 1000);
    return this.sql.exec("INSERT INTO used_confirmations (id, at) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING id", id, now).toArray().length === 1;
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
