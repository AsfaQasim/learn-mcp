import { DatabaseError } from "./db";
import { currentRole } from "./identity";
import { inSpan } from "./spans";
import { failBatch, importSize, ImportMessageSchema, refuseImport, saveBatch, type ImportMessage } from "./imports";
import { companyPlan, importNotCovered } from "./plans";
import { placementOf, tenantData, type TenantContext, type TenantEnv } from "./tenant";

/**
 * The queue consumer (step 12). Cloudflare calls it in this same Worker, long after the tool
 * call that queued the rows, with no request, no token and no signed-in user. So everything a
 * request would have checked is checked again here, from the message's tenant envelope:
 *
 *   1. the message has the shape this server sends
 *   2. the user is STILL a member of the company and STILL an admin, read from D1 right
 *      before the write. The role they had when the import began is never trusted.
 *   3. step 20: the company's plan STILL covers an import of this size, read from Neon now. A
 *      plan that was cancelled while the rows waited stops the rest of them.
 *   4. the import belongs to that company and that user (saveBatch, under row-level security)
 *
 * What is retried: anything that may pass on its own, which here means the databases (Neon
 * waking up, a dropped connection). What is not: a bad message, a bad row or a lost right,
 * because the same input gives the same answer every time.
 */

/** Step 18: each environment has its own queues (cloudflare.config.ts), so only the end of the name is fixed. */
export const isDeadLetterQueue = (name: string): boolean => name.endsWith("-order-imports-dlq");

export interface QueueEnv extends TenantEnv {
  AUTH_DB: D1Database;
}

const REMOVED = "The person who started this import is no longer a member of the company, so the remaining rows were not imported.";
const DEMOTED = "The person who started this import is no longer a company admin, so the remaining rows were not imported.";

/**
 * Seconds before the next try: 10, 20, then 40, enough for a sleeping Neon compute to wake.
 * After that the message moves to the dead-letter queue, whose consumer tries once a minute.
 */
export const retryDelay = (attempts: number, deadLetter: boolean): number => (deadLetter ? 60 : 10 * 2 ** Math.min(attempts - 1, 3));

async function processMessage(env: QueueEnv, message: ImportMessage, deadLetter: boolean) {
  const { orgId, userId, requestId } = message.tenant;
  const placement = await placementOf(env, orgId, requestId);
  const role = await currentRole(env.AUTH_DB, orgId, userId);
  const ctx: TenantContext = { orgId, userId, role: role ?? "member", tier: placement.tier, requestId };
  const data = tenantData(env, ctx, placement);

  // Out of retries: only record that these rows failed. No order is written, so no role is needed.
  if (deadLetter) return data.run("import_dead_letter", "write", (query) => failBatch(query, message));

  if (role !== "admin") {
    await data.run("import_refuse", "write", (query) => refuseImport(query, ctx, message.importId, role === null ? REMOVED : DEMOTED));
    return { outcome: role === null ? "refused_removed" : "refused_demoted" };
  }
  const plan = await companyPlan(env, ctx);
  return data.run("import_batch", "write", async (query) => {
    const notCovered = importNotCovered(plan, await importSize(query, orgId, message.importId));
    if (!notCovered) return saveBatch(query, message);
    await refuseImport(query, ctx, message.importId, `${notCovered} The plan changed while the import was waiting, so the remaining rows were not imported.`);
    return { outcome: "refused_plan" as const };
  });
}

export async function handleQueue(batch: MessageBatch, env: QueueEnv): Promise<void> {
  const deadLetter = isDeadLetterQueue(batch.queue);
  for (const message of batch.messages) {
    const parsed = ImportMessageSchema.safeParse(message.body);
    if (!parsed.success) {
      console.error(JSON.stringify({ event: "import_message_invalid", queue: batch.queue }));
      message.ack();
      continue;
    }
    const { tenant, importId } = parsed.data;
    const log = { event: "import_batch", orgId: tenant.orgId, requestId: tenant.requestId, importId, deadLetter, attempts: message.attempts };
    try {
      const result = await inSpan("queue import_batch", { request_id: tenant.requestId, attempts: message.attempts }, async (set) => {
        const done = await processMessage(env, parsed.data, deadLetter);
        if ("outcome" in done) set({ outcome: String(done.outcome) });
        return done;
      });
      console.log(JSON.stringify({ ...log, ...result }));
      // Each message is acknowledged on its own, so one failure never redelivers the others.
      message.ack();
    } catch (error) {
      const detail = error instanceof DatabaseError ? { operation: error.operation, code: error.code } : { operation: "unexpected" };
      console.error(JSON.stringify({ ...log, outcome: "retry", ...detail }));
      message.retry({ delaySeconds: retryDelay(message.attempts, deadLetter) });
    }
  }
}
