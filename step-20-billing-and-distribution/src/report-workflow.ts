import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { z } from "zod";
import type { Query } from "./db";
import { currentRole } from "./identity";
import { companyPlan, reportNotCovered } from "./plans";
import { inSpan } from "./spans";
import { askForConfirmation, combinePages, confirmed, countOrders, endReport, lockReport, publish, readPage, saveContent, setProgress, type PageTotals } from "./reports";
import { placementOf, tenantData, type TenantContext, type TenantEnv } from "./tenant";

/**
 * The generate_sales_report Workflow (step 13). One run builds one company's sales report:
 *
 *   [over a year: count orders  ->  wait for the starter's confirmation  ->]   (step 14)
 *   read orders page 1..N  ->  compute totals  ->  save report  ->  wait for approval  ->  publish
 *
 * Cloudflare saves each step's result. If the Worker restarts or a step fails, the run goes
 * on from the last saved step instead of starting again, and a failed step is retried on its
 * own. While it waits for approval nothing runs and nothing is billed: the instance sleeps in
 * storage until the event or the timeout wakes it.
 *
 * A step can run twice (it did its work, then the Worker stopped before the result was
 * saved), so every step is safe to repeat:
 *   read a page     only reads; pages are fixed by order ID
 *   compute         pure arithmetic over the saved pages
 *   save, publish   look at the report's status under a lock first, and do nothing the second time
 *
 * A run has no request and no signed-in user, and can outlive both by days. So it carries the
 * tenant envelope, and each step that writes on someone's behalf re-reads that person's
 * membership and role from D1 right before the write. Step 20: and the company's plan from Neon. A
 * plan that was cancelled while the run waited stops it at the next of these checks.
 */

const Id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const ReportParamsSchema = z.object({
  tenant: z.object({ orgId: Id, userId: Id, requestId: z.string().max(100) }),
  from: z.iso.date(),
  to: z.iso.date(),
  /** Step 14: ask the starter to confirm the size before reading (a report over more than a year). */
  confirmSize: z.boolean().default(false),
});
export type ReportParams = z.input<typeof ReportParamsSchema>;

/** The event approve_report sends. It names the approver, so publish can check them again. */
export const APPROVAL_EVENT = "report-approval";
export const ApprovalSchema = z.object({ approverId: Id });
export type Approval = z.infer<typeof ApprovalSchema>;

/**
 * Step 14: the event tasks/update sends with the starter's answer (src/tasks.ts). The task
 * layer already checked that the answer comes from the starter; the run checks it again.
 */
export const SIZE_ANSWER_EVENT = "report-size-answer";
export const SizeAnswerSchema = z.object({ userId: Id, proceed: z.boolean() });
export type SizeAnswer = z.infer<typeof SizeAnswerSchema>;
export const SIZE_ANSWER_TIMEOUT = "1 day";

// Long enough for a weekend; after that the numbers are stale and a new report is cheap.
export const APPROVAL_TIMEOUT = "3 days";

export interface ReportEnv extends TenantEnv {
  AUTH_DB: D1Database;
}

// A database step: five tries, about 5 s, 10 s, 20 s and 40 s apart, so a sleeping or
// restarting Neon compute costs a pause and not the report.
const DATABASE_STEP = { retries: { limit: 4, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" } satisfies WorkflowStepConfig;

const STARTER_REMOVED = "The person who started this report is no longer a member of the company.";
const SIZE_DECLINED = "You chose not to run this report, so nothing was read.";
const SIZE_NOT_ANSWERED = "Nobody confirmed the size of this report within a day. Start it again if it is still needed.";
const APPROVER_LOST = "The person who approved this report is no longer an admin of the company, so it was not published.";
const NOT_APPROVED = "No admin approved the report within 3 days. Start a new one for current numbers.";
const ROW_GONE = "the report row is missing or already ended";
const FAILED = "The report could not be finished after several tries. Start it again.";

/**
 * Step 17: step.do with a span around each try of a step, so a trace shows which step was slow or
 * was tried again. The page number stays out of the span's name, so all pages count as one step.
 */
function tracedSteps(step: WorkflowStep, requestId: string): WorkflowStep["do"] {
  // Cast: step.do has two forms (with and without settings), and the work is always the last argument.
  const run = step as unknown as { do: (...args: unknown[]) => unknown };
  const traced = (name: string, ...rest: unknown[]) => {
    const work = rest.pop() as (...args: unknown[]) => Promise<unknown>;
    return run.do(name, ...rest, (...args: unknown[]) => inSpan(`workflow step: ${name.replace(/ \d+$/, "")}`, { request_id: requestId }, () => work(...args)));
  };
  return traced as unknown as WorkflowStep["do"];
}

export class SalesReportWorkflow extends WorkflowEntrypoint<ReportEnv, ReportParams> {
  override async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep) {
    const parsed = ReportParamsSchema.safeParse(event.payload);
    // Only this Worker creates runs, so this is a bug, and trying again would not help.
    if (!parsed.success) throw new NonRetryableError("invalid report parameters");
    const { tenant, from, to, confirmSize } = parsed.data;
    const { orgId, userId } = tenant;
    const reportId = event.instanceId;
    const log = (outcome: string) => console.log(JSON.stringify({ event: "sales_report", reportId, outcome, requestId: tenant.requestId }));

    const doStep = tracedSteps(step, tenant.requestId);

    /** One transaction in the company's own database, through the step 07 tenant router. */
    const inTenant = async <T>(operation: string, work: (query: Query) => Promise<T>): Promise<T> => {
      const placement = await placementOf(this.env, orgId, tenant.requestId);
      const ctx: TenantContext = { ...tenant, role: "member", tier: placement.tier };
      return tenantData(this.env, ctx, placement).run(operation, "write", work);
    };
    /** Null while the company's plan still covers this report, else the reason to stop. */
    const planStopped = async (): Promise<string | null> => {
      const notCovered = reportNotCovered(await companyPlan(this.env, { orgId }), { from, to });
      return notCovered && `${notCovered} The plan changed after the report was started, so it was stopped.`;
    };
    const end = (status: "refused" | "failed" | "cancelled", reason: string) =>
      doStep(`record: ${status}`, DATABASE_STEP, () =>
        inTenant("report_end", async (query) => {
          await endReport(query, orgId, reportId, status, reason);
          return { status, reason };
        }),
      );

    try {
      // Step 14: the task is in input_required while this waits. Nothing is read before the answer.
      if (confirmSize) {
        await doStep("ask to confirm the size", DATABASE_STEP, () =>
          inTenant("report_ask", async (query) => {
            const orders = await countOrders(query, orgId, { from, to });
            await askForConfirmation(query, orgId, reportId, orders);
            return { orders };
          }),
        );
        let answer: SizeAnswer;
        try {
          const received = await step.waitForEvent<SizeAnswer>("wait for confirmation", { type: SIZE_ANSWER_EVENT, timeout: SIZE_ANSWER_TIMEOUT });
          answer = SizeAnswerSchema.parse(received.payload);
        } catch {
          log("not_confirmed");
          return await end("cancelled", SIZE_NOT_ANSWERED);
        }
        // The wait may have taken hours: is the person who answered the starter, and still a member?
        const go = await doStep("apply the answer", DATABASE_STEP, async () => {
          if (answer.userId !== userId) throw new NonRetryableError("the answer came from someone else");
          if ((await currentRole(this.env.AUTH_DB, orgId, userId)) === null) return { cancelled: STARTER_REMOVED };
          if (!answer.proceed) return { cancelled: SIZE_DECLINED };
          await inTenant("report_confirm", (query) => confirmed(query, orgId, reportId));
          return { cancelled: null };
        });
        if (go.cancelled) {
          log("cancelled");
          return await end("cancelled", go.cancelled);
        }
      }

      // The run may have waited a day for its answer. Reading the orders is the expensive part.
      const covered = await doStep("check the plan", DATABASE_STEP, async () => ({ refused: await planStopped() }));
      if (covered.refused) {
        log("refused_plan");
        return await end("refused", covered.refused);
      }

      const pages: PageTotals[] = [];
      let after: number | null = 0;
      let read = 0;
      while (after !== null) {
        const start: number = after;
        const page: PageTotals = await doStep(`read orders page ${pages.length + 1}`, DATABASE_STEP, () =>
          inTenant("report_read", async (query) => {
            const totals = await readPage(query, orgId, { from, to }, start);
            await setProgress(query, orgId, reportId, `read orders page ${pages.length + 1}`, read + totals.orders);
            return totals;
          }),
        );
        pages.push(page);
        read += page.orders;
        after = page.nextAfter;
      }

      const content = await doStep("compute totals", async () => combinePages(pages));

      const saved = await doStep("save report", DATABASE_STEP, async () => {
        const stopped = await planStopped();
        const found = await inTenant("report_save", async (query) => {
          const status = await lockReport(query, tenant, reportId);
          if (status === "running") {
            if ((await currentRole(this.env.AUTH_DB, orgId, userId)) === null) return { status, refused: STARTER_REMOVED };
            if (stopped) return { status, refused: stopped };
            await saveContent(query, orgId, reportId, content);
          }
          return { status, refused: null };
        });
        // Thrown out here: inside the transaction it would come back as a DatabaseError and be tried
        // again. "waiting_approval" means an earlier try of this step already saved it.
        if (found.status !== "running" && found.status !== "waiting_approval") throw new NonRetryableError(ROW_GONE);
        return { refused: found.refused };
      });
      if (saved.refused) {
        log("refused");
        return await end("refused", saved.refused);
      }

      let approval: Approval;
      try {
        const received = await step.waitForEvent<Approval>("wait for approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
        approval = ApprovalSchema.parse(received.payload);
      } catch {
        log("not_approved");
        return await end("refused", NOT_APPROVED);
      }

      // The approval may be minutes old by the time this runs, so both people are checked now.
      const published = await doStep("publish", DATABASE_STEP, async () => {
        const stopped = await planStopped();
        const found = await inTenant("report_publish", async (query) => {
          const status = await lockReport(query, tenant, reportId);
          // Both people are checked only while the report still waits, with its row locked: a try that
          // runs again after the publish was saved must find it published, whatever their roles are now.
          if (status === "waiting_approval") {
            if ((await currentRole(this.env.AUTH_DB, orgId, approval.approverId)) !== "admin") return { status, refused: APPROVER_LOST };
            if ((await currentRole(this.env.AUTH_DB, orgId, userId)) === null) return { status, refused: STARTER_REMOVED };
            if (stopped) return { status, refused: stopped };
            await publish(query, orgId, reportId, approval.approverId);
          }
          return { status, refused: null };
        });
        if (found.status !== "waiting_approval" && found.status !== "published") throw new NonRetryableError(ROW_GONE);
        return { refused: found.refused };
      });
      if (published.refused) {
        log("refused");
        return await end("refused", published.refused);
      }
      log("published");
      return { status: "published" as const, reason: null };
    } catch (error) {
      // Out of retries. Tell the user through the report's row, then let the run end as
      // "errored", so it also shows up in `cf workflows instances list`.
      log("failed");
      await end("failed", FAILED);
      throw error;
    }
  }
}
