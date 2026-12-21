import { DurableObject } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";

/**
 * UserState: ONE Durable Object for each signed-in user in each company, named
 * org:<orgId>:user:<userId>. It holds three small things that must be exact for that user:
 *
 *   - the purchase-order draft they build over several messages,
 *   - their changes of the last minute (20 at most), and
 *   - the confirmations they already used, so each one works once.
 *
 * Business records live in Neon. A draft is not one: it is half an order that nobody agreed to.
 * The object runs one call at a time, and each method finishes without waiting for anything, so two
 * calls at the same moment can never both read the old value.
 */

export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
export const WRITE_LIMIT = 20;
export const WRITE_WINDOW_MS = 60 * 1000;

export interface DraftLine {
  sku: string;
  product: string;
  unit: string;
  quantity: number;
  /** The cost when the line was added, for an estimate. The order takes the cost of that moment. */
  unitCost: number;
}
export interface Draft {
  /** The same through every change. A new draft gets a new ID, and an ID becomes one order at most. */
  id: string;
  supplier: string;
  lines: DraftLine[];
  /** One more with every change. */
  version: number;
  updatedAt: number;
}

export type RateCheck = { allowed: true; remaining: number } | { allowed: false; retryAfterSeconds: number };
export type AddResult = { ok: true; draft: Draft } | { ok: false; reason: string };

export class UserState extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS draft (one INTEGER PRIMARY KEY CHECK (one = 1), id TEXT NOT NULL, supplier TEXT NOT NULL, lines TEXT NOT NULL, version INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS write_calls (at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS used_confirmations (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
    `);
  }

  /** Counts one change, if the user is under the limit. The window moves along, so a burst around a full minute counts once. */
  checkWrite(now: number = Date.now()): RateCheck {
    this.sql.exec("DELETE FROM write_calls WHERE at <= ?", now - WRITE_WINDOW_MS);
    const { n, oldest } = this.sql.exec<{ n: number; oldest: number | null }>("SELECT count(*) AS n, min(at) AS oldest FROM write_calls").one();
    if (n >= WRITE_LIMIT) return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((oldest! + WRITE_WINDOW_MS - now) / 1000)) };
    this.sql.exec("INSERT INTO write_calls (at) VALUES (?)", now);
    return { allowed: true, remaining: WRITE_LIMIT - n - 1 };
  }

  getDraft(): Draft | null {
    const row = this.sql.exec<{ id: string; supplier: string; lines: string; version: number; updated_at: number }>("SELECT id, supplier, lines, version, updated_at FROM draft").toArray()[0];
    return row ? { id: row.id, supplier: row.supplier, lines: JSON.parse(row.lines) as DraftLine[], version: row.version, updatedAt: row.updated_at } : null;
  }

  /** Adds products, all or none. A product that is already there gets the units added to it. */
  addToDraft(supplier: string, add: DraftLine[], limits: { linesMax: number; quantityMax: number }, now: number = Date.now()): AddResult {
    const current = this.getDraft();
    if (current && current.supplier !== supplier) {
      return { ok: false, reason: `Your draft is for ${JSON.stringify(current.supplier)}, and these products come from ${JSON.stringify(supplier)}. Send or clear that draft first: one order goes to one supplier.` };
    }
    const lines = new Map((current?.lines ?? []).map((l) => [l.sku, l]));
    for (const line of add) {
      const quantity = (lines.get(line.sku)?.quantity ?? 0) + line.quantity;
      if (quantity > limits.quantityMax) return { ok: false, reason: `${line.sku} would have ${quantity} units, over the ${limits.quantityMax} allowed on one line.` };
      lines.set(line.sku, { ...line, quantity });
    }
    if (lines.size > limits.linesMax) return { ok: false, reason: `A draft can have ${limits.linesMax} products, and this would make ${lines.size}.` };
    this.sql.exec(
      `INSERT INTO draft (one, id, supplier, lines, version, updated_at) VALUES (1, ?, ?, ?, ?, ?)
       ON CONFLICT (one) DO UPDATE SET lines = excluded.lines, version = excluded.version, updated_at = excluded.updated_at`,
      current?.id ?? crypto.randomUUID(),
      supplier,
      JSON.stringify([...lines.values()]),
      (current?.version ?? 0) + 1,
      now,
    );
    void this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
    return { ok: true, draft: this.getDraft()! };
  }

  /** Throws the draft away. With `saved`, only if it is still the one that was saved as an order. */
  clearDraft(saved?: Pick<Draft, "id" | "version">): boolean {
    const current = this.getDraft();
    if (!current || (saved && (current.id !== saved.id || current.version !== saved.version))) return false;
    this.sql.exec("DELETE FROM draft");
    void this.ctx.storage.deleteAlarm();
    return true;
  }

  /** A draft that nobody touched for a day is thrown away. Asleep until then, the object costs nothing. */
  override async alarm(): Promise<void> {
    const draft = this.getDraft();
    if (!draft) return;
    if (Date.now() - draft.updatedAt >= DRAFT_TTL_MS) this.clearDraft();
    else await this.ctx.storage.setAlarm(draft.updatedAt + DRAFT_TTL_MS);
  }

  /** true the first time a confirmation is used, false ever after. They are valid for five minutes, so an hour is enough to remember. */
  useConfirmation(id: string): boolean {
    const now = Date.now();
    this.sql.exec("DELETE FROM used_confirmations WHERE at <= ?", now - 60 * 60 * 1000);
    return this.sql.exec("INSERT INTO used_confirmations (id, at) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING id", id, now).toArray().length === 1;
  }
}

/** The signed-in user's own object. Its name comes from the VERIFIED company and user, never from tool input. */
export function userStateOf(namespace: DurableObjectNamespace, ctx: Pick<TenantContext, "orgId" | "userId">) {
  // cloudflare.config.ts names the class as a string, so the binding's type does not know its methods.
  const typed = namespace as DurableObjectNamespace<UserState>;
  return typed.get(typed.idFromName(tenantObjectName(ctx)));
}
