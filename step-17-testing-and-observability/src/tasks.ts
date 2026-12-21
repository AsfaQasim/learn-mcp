import { MissingRequiredClientCapabilityError, ProtocolError, ProtocolErrorCode, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { MethodDoor } from "./guard";
import { SIZE_ANSWER_EVENT, type ReportParams, type SizeAnswer } from "./report-workflow";
import { inSpan } from "./spans";
import type { ReportView } from "./reports";
import type { TenantContext } from "./tenant";

/**
 * The MCP Tasks extension (step 14): the standard face of the step 13 Workflow.
 *
 *   one task = one sales report = one Workflow run, and all three share one ID
 *
 * generate_sales_report answers a client that supports Tasks with a task handle. The client
 * then follows the report with three protocol methods instead of this server's own tools:
 *
 *   tasks/get     the task's status, and the report once it is ready
 *   tasks/update  the person's answer while the task waits for one (input_required)
 *   tasks/cancel  stop the run
 *
 * No task is kept in this Worker: every call reads the report's row in the caller's own
 * company, so any copy of the Worker gives the same answer. And every call checks the owner:
 * a task belongs to the person who started it, so another company's task, a colleague's task
 * and a made-up ID all get the same "unknown task".
 */

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";

/** How often a client should ask. A report takes seconds, so this is quick enough and cheap. */
const POLL_INTERVAL_MS = 3000;

/** The one question a report can ask. The key is used once per task, as the spec requires. */
const SIZE_KEY = "confirm-size";

const working = { resultType: "complete" as const };

/** Did this client declare the extension on THIS request? (Nothing is remembered between requests.) */
export function supportsTasks(server: McpServer): boolean {
  return server.server.getClientCapabilities()?.extensions?.[TASKS_EXTENSION] !== undefined;
}

/** Can this client show the person a form? Without one, a task could wait for an answer nobody can give. */
export function supportsForms(server: McpServer): boolean {
  const elicitation = server.server.getClientCapabilities()?.elicitation;
  // An empty object means forms: URL mode is the one that must be named.
  return elicitation !== undefined && (elicitation.form !== undefined || elicitation.url === undefined);
}

/** The task fields every answer carries. */
function taskFields(view: ReportView) {
  return {
    taskId: view.reportId,
    createdAt: view.startedAt,
    lastUpdatedAt: view.updatedAt,
    // Reports are kept, so a handle never expires.
    ttlMs: null,
    pollIntervalMs: POLL_INTERVAL_MS,
  };
}

/** What generate_sales_report returns to a client with Tasks: the handle, and nothing to wait for. */
export function taskHandle(view: ReportView) {
  return { resultType: "task" as const, ...taskFields(view), status: "working" as const, statusMessage: "The report has started." };
}

const sizeRequest = (view: ReportView) => ({
  method: "elicitation/create" as const,
  params: {
    mode: "form" as const,
    message:
      `This sales report covers more than a year: ${view.from} to ${view.to}, ${view.expectedOrders ?? 0} orders. ` + "Do you want to build it?",
    requestedSchema: {
      type: "object" as const,
      properties: { confirm: { type: "boolean" as const, title: "Build this report", description: "Yes reads every order in that window." } },
      required: ["confirm"],
    },
  },
});

/** One report as the extension's DetailedTask. `result` is what the tool call would have returned. */
export function taskOf(view: ReportView, result: (view: ReportView) => Record<string, unknown>) {
  const fields = { ...working, ...taskFields(view) };
  switch (view.status) {
    case "running":
      return { ...fields, status: "working" as const, statusMessage: `${view.step}: ${view.ordersRead}${view.expectedOrders ? ` of ${view.expectedOrders}` : ""} orders read so far` };
    case "waiting_confirmation":
      return { ...fields, status: "input_required" as const, statusMessage: "Waiting for you to confirm the size of the report.", inputRequests: { [SIZE_KEY]: sizeRequest(view) } };
    case "cancelled":
      return { ...fields, status: "cancelled" as const, statusMessage: view.error ?? "Cancelled." };
    case "failed":
      return { ...fields, status: "failed" as const, statusMessage: view.error ?? "Failed.", error: { code: ProtocolErrorCode.InternalError, message: view.error ?? "The report failed." } };
    // The task was to BUILD the report, so it is complete as soon as the report is saved.
    // Approving and publishing it is a separate decision, made with approve_report.
    case "waiting_approval":
    case "published":
    case "refused":
      return { ...fields, status: "completed" as const, statusMessage: view.step, result: result(view) };
  }
}

const TaskIdSchema = z.object({ taskId: z.string().max(100) });
/** What a client sends back for an elicitation form. */
const AnswerSchema = z.object({ action: z.enum(["accept", "decline", "cancel"]), content: z.object({ confirm: z.boolean() }).optional() });

export interface TaskOptions {
  /** Scope, rate limit and audit for a method (guard.ts). */
  guarded: MethodDoor;
  tenant: TenantContext;
  workflow: Workflow<ReportParams>;
  /** The caller's view of a report (row-level security applies), or null. */
  read: (reportId: string) => Promise<ReportView | null>;
  /** Marks the report cancelled, unless it already ended. */
  markCancelled: (reportId: string, reason: string) => Promise<void>;
  result: (view: ReportView) => Record<string, unknown>;
  logError: (method: string, error: unknown) => void;
}

export function registerTasks(server: McpServer, options: TaskOptions): void {
  const { guarded, tenant, workflow, read, markCancelled, result, logError } = options;
  server.server.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });

  /** Runs one tasks method on a task the caller owns. Every refusal is a JSON-RPC error, never a guess. */
  const onTask = <T>(method: string, taskId: string, work: (view: ReportView) => Promise<T>): Promise<T> => guarded(method, method === "tasks/get" ? "read" : "write", async () => {
    if (!supportsTasks(server)) {
      throw new MissingRequiredClientCapabilityError({ requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } });
    }
    // The same answer for another company's task, a colleague's task and one that never existed.
    const unknown = () => new ProtocolError(ProtocolErrorCode.InvalidParams, "Unknown task");
    if (!z.uuid().safeParse(taskId).success) throw unknown();
    try {
      const view = await read(taskId);
      // An admin may read every report of the company, but a task belongs to whoever started it.
      if (!view?.startedByMe) throw unknown();
      return await work(view);
    } catch (error) {
      if (error instanceof ProtocolError) throw error;
      logError(method, error);
      throw new ProtocolError(ProtocolErrorCode.InternalError, "The task is not reachable right now. Try again in a few seconds.");
    }
  });

  server.server.setRequestHandler("tasks/get", { params: TaskIdSchema }, ({ taskId }) =>
    onTask("tasks/get", taskId, async (view) => taskOf(view, result)),
  );

  server.server.setRequestHandler("tasks/update", { params: TaskIdSchema }, ({ taskId }, ctx) =>
    onTask("tasks/update", taskId, async (view) => {
      // The SDK takes inputResponses out of every request's params and hands them over here.
      const given = ctx.mcpReq.inputResponses?.[SIZE_KEY];
      // Unknown keys and questions already answered are ignored, as the spec asks.
      if (given === undefined || view.status !== "waiting_confirmation") return working;
      const answer = AnswerSchema.safeParse(given);
      if (!answer.success) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `inputResponses["${SIZE_KEY}"] must be an answer to the form`);
      const proceed = answer.data.action === "accept" && answer.data.content?.confirm === true;
      // The user comes from the verified token, never from the request. The run checks this
      // person's membership again when the answer reaches it (src/report-workflow.ts).
      const run = await workflow.get(view.reportId);
      await inSpan("workflow send_event", { request_id: tenant.requestId }, () => run.sendEvent({ type: SIZE_ANSWER_EVENT, payload: { userId: tenant.userId, proceed } satisfies SizeAnswer }));
      console.log(JSON.stringify({ event: "report_size_answered", reportId: view.reportId, proceed, requestId: tenant.requestId }));
      return working;
    }),
  );

  server.server.setRequestHandler("tasks/cancel", { params: TaskIdSchema }, ({ taskId }) =>
    onTask("tasks/cancel", taskId, async (view) => {
      // Too late to stop: the report is built (or the run already ended). Acknowledge and change nothing.
      if (view.status !== "running" && view.status !== "waiting_confirmation") return working;
      // The row first: if the run is between two steps, its save step sees the status and stops too.
      await markCancelled(view.reportId, "Cancelled by the person who started it.");
      try {
        await inSpan("workflow terminate", { request_id: tenant.requestId }, async () => (await workflow.get(view.reportId)).terminate());
      } catch (error) {
        // The run ended in this very moment. The row already says cancelled, so nothing is saved.
        logError("tasks/cancel", error);
      }
      console.log(JSON.stringify({ event: "report_cancelled", reportId: view.reportId, requestId: tenant.requestId }));
      return working;
    }),
  );
}
