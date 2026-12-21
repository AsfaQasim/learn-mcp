import { DurableObject } from "cloudflare:workers";
import { companyObjectName, type TenantContext } from "./tenant";

/**
 * How much of its plan a company has used this month (step 20).
 *
 * One object per COMPANY, named org:<orgId> from the verified token, so everyone in the company
 * draws on the same allowance and no other company's. The object handles one call at a time:
 * of twenty calls that arrive together for the last five units, exactly five get through. A
 * counter in KV could not promise that, and one in Neon would need a lock for every tool call.
 *
 * It only counts. What the plan allows comes in with each call, from Neon.
 */
export interface Usage {
  used: number;
  /** The first day of the next month (UTC), when the count starts again. */
  resetsOn: string;
}
export type Take = Usage & { allowed: boolean };

const monthOf = (now: number) => new Date(now).toISOString().slice(0, 7);
function nextMonth(now: number): string {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
}

export class CompanyUsage extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS usage (month TEXT PRIMARY KEY, units INTEGER NOT NULL)");
  }

  read(now: number = Date.now()): Usage {
    const row = this.sql.exec<{ units: number }>("SELECT units FROM usage WHERE month = ?", monthOf(now)).toArray()[0];
    return { used: row?.units ?? 0, resetsOn: nextMonth(now) };
  }

  /** Takes the units, or takes nothing when they do not all fit under the limit. */
  take(units: number, limit: number, now: number = Date.now()): Take {
    const { used, resetsOn } = this.read(now);
    if (used + units > limit) return { allowed: false, used, resetsOn };
    const month = monthOf(now);
    this.sql.exec("INSERT INTO usage (month, units) VALUES (?, ?) ON CONFLICT (month) DO UPDATE SET units = units + excluded.units", month, units);
    // An earlier month's count is never needed again.
    this.sql.exec("DELETE FROM usage WHERE month < ?", month);
    return { allowed: true, used: used + units, resetsOn };
  }

  /** Gives units back for work that did not happen. Never below zero. */
  giveBack(units: number, now: number = Date.now()): void {
    this.sql.exec("UPDATE usage SET units = max(0, units - ?) WHERE month = ?", units, monthOf(now));
  }
}

/** The company's own counter. The name comes only from the VERIFIED company. */
export function companyUsageOf(namespace: DurableObjectNamespace, ctx: Pick<TenantContext, "orgId">) {
  // Cast: cloudflare.config.ts names the class as a string, so the binding's type does not know it.
  const typed = namespace as DurableObjectNamespace<CompanyUsage>;
  return typed.get(typed.idFromName(companyObjectName(ctx)));
}
