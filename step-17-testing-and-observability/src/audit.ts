import { z } from "zod";
import type { Query } from "./db";
import type { TenantContext, TenantData } from "./tenant";

/**
 * The audit log (step 16): who called which tool, when, and how it ended, for the company's own
 * admins. One row per tools/call, in the company's own database, under the same forced
 * row-level security as its sales.
 *
 * What is never in it: arguments, results, names, emails, tokens. A log that repeats the data
 * is one more place to leak it from. The request ID links a row to the Worker's logs.
 *
 * The connector role may INSERT and SELECT and nothing else (migration 0014), so even a bug in
 * this server cannot rewrite or delete history.
 */

export const OUTCOMES = ["ok", "refused", "needs_confirmation", "error"] as const;
export type Outcome = (typeof OUTCOMES)[number];

export interface AuditEntry {
  at: string;
  userId: string;
  tool: string;
  outcome: Outcome;
  durationMs: number;
  requestId: string;
}

const INSERT_SQL = "INSERT INTO audit_log (org_id, user_id, tool, outcome, duration_ms, request_id) VALUES ($1, $2, $3, $4, $5, $6)";
export const AUDIT_SQL = `
  SELECT to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at, user_id, tool, outcome, duration_ms, request_id
  FROM audit_log
  WHERE org_id = $1 AND ($2::text IS NULL OR tool = $2) AND ($3::text IS NULL OR outcome = $3)
  ORDER BY audit_id DESC LIMIT $4`;

/**
 * Writes one row. A failed write never fails the tool call the user is waiting for, but it is
 * never silent either: the same facts go to the Worker's logs, marked so an alert can find them.
 */
export async function recordCall(data: TenantData, ctx: TenantContext, tool: string, outcome: Outcome, durationMs: number, errorType?: string): Promise<void> {
  const entry = { tool, outcome, durationMs: Math.round(durationMs), orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId, ...(errorType ? { errorType } : {}) };
  try {
    await data.run("audit", "write", (query) => query(INSERT_SQL, [ctx.orgId, ctx.userId, tool, outcome, entry.durationMs, ctx.requestId]));
    console.log(JSON.stringify({ event: "tool_call", ...entry }));
  } catch {
    console.error(JSON.stringify({ event: "audit_write_failed", ...entry }));
  }
}

/** The calls that reached a tool, by their tenant context: one object per request. */
const arrived = new WeakSet<TenantContext>();
export const markArrived = (ctx: TenantContext): void => void arrived.add(ctx);

const ToolCallSchema = z.object({ method: z.literal("tools/call"), params: z.object({ name: z.string() }) });

/**
 * Step 17: the log line of a tool call that the SDK refused before any tool ran: a missing scope
 * (403), input that does not fit the schema, or a tool that does not exist. Such a call never
 * passes the door in guard.ts, so without this the log would not know about it.
 *
 * `body` is a copy of the request. The answer may be a stream, and the tool runs while it is
 * being read, so this waits for its end before it decides. An unknown tool's name is text from
 * outside and is not repeated. These lines are in the logs only, not in the audit table.
 */
export async function logIfNotArrived(ctx: TenantContext, body: Request, response: Response, isTool: (name: string) => boolean, started: number): Promise<void> {
  const call = ToolCallSchema.safeParse(await body.json().catch(() => null));
  if (!call.success) return void (await response.body?.cancel());
  await response.text().catch(() => "");
  if (arrived.has(ctx)) return;
  const known = isTool(call.data.params.name);
  const errorType = response.status === 403 ? "scope" : known ? "invalid_input" : "unknown_tool";
  console.log(JSON.stringify({ event: "tool_call", tool: known ? call.data.params.name : "unknown", outcome: "refused", durationMs: Math.round(performance.now() - started), orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId, errorType }));
}

export async function readAudit(query: Query, orgId: string, filter: { tool: string | null; outcome: Outcome | null; limit: number }): Promise<AuditEntry[]> {
  const rows = await query<{ at: string; user_id: string; tool: string; outcome: Outcome; duration_ms: number; request_id: string }>(AUDIT_SQL, [
    orgId,
    filter.tool,
    filter.outcome,
    filter.limit,
  ]);
  return rows.map((r) => ({ at: r.at, userId: r.user_id, tool: r.tool, outcome: r.outcome, durationMs: r.duration_ms, requestId: r.request_id }));
}
