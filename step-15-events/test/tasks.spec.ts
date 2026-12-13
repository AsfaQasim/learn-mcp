import { introspectWorkflowInstance } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SIZE_ANSWER_EVENT } from "../src/report-workflow";
import { insertReport, longerThan, reportView, type ReportView } from "../src/reports";
import { placementOf, tenantData, type TenantContext } from "../src/tenant";
import { callTool, getDefaultToken, rpcAs, TASKS_CLIENT, textOf } from "./mcp";
import { peekClaims } from "./oauth-flow";
import { loadTinyCompany, orgOf } from "./pg";

/**
 * Step 14: the sales report as an MCP task. The client here declares the Tasks extension and
 * elicitation forms on every request, as Claude does; the last block is a client without them.
 */

interface Task {
  resultType: string;
  taskId: string;
  status: "working" | "input_required" | "completed" | "cancelled" | "failed";
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs: number;
  inputRequests?: Record<string, { method: string; params: { mode: string; message: string; requestedSchema: { required: string[] } } }>;
  result?: { content: { text: string }[]; structuredContent: ReportView; isError: boolean };
  error?: { code: number; message: string };
}

const YEAR = { from: "2026-01-01", to: "2026-12-31" };
const LARGE = { from: "2025-07-01", to: "2026-12-31" };

let ctx: TenantContext;
beforeEach(async () => {
  const token = getDefaultToken()!;
  ctx = { orgId: orgOf({ accessToken: token }), userId: String(peekClaims(token).sub), role: "admin", tier: "shared", requestId: "test-request" };
  await loadTinyCompany(ctx.orgId);
});

async function start(window: { from: string; to: string }, capabilities: Record<string, unknown> = TASKS_CLIENT): Promise<Task> {
  const reply = await rpcAs<Task>(capabilities, "tools/call", { name: "generate_sales_report", arguments: window });
  expect(reply.error).toBeUndefined();
  return reply.result!;
}
async function get(taskId: string): Promise<Task> {
  const reply = await rpcAs<Task>(TASKS_CLIENT, "tasks/get", { taskId });
  expect(reply.error).toBeUndefined();
  return reply.result!;
}
const answer = (taskId: string, response: unknown, key = "confirm-size") => rpcAs(TASKS_CLIENT, "tasks/update", { taskId, inputResponses: { [key]: response } });
const YES = { action: "accept", content: { confirm: true } };

/** Polls tasks/get until the task reaches a status, as a client does. */
const reaches = (taskId: string, status: Task["status"]) =>
  vi.waitUntil(
    async () => {
      const task = await get(taskId);
      if (task.status === status) return task;
      if (task.status === "failed" || task.status === "cancelled") throw new Error(`ended as ${task.status}: ${task.statusMessage}`);
      return null;
    },
    { timeout: 60_000, interval: 500 },
  );

const data = async () => tenantData(env, ctx, await placementOf(env, ctx.orgId));
const rowOf = async (reportId: string) => (await data()).run("test", "read", (query) => reportView(query, ctx, reportId));
const removeMember = () => env.AUTH_DB.prepare('DELETE FROM "member" WHERE "organizationId" = ?1 AND "userId" = ?2').bind(ctx.orgId, ctx.userId).run();
/** The engine's own status of a run. */
const engine = async (id: string) => (await (await env.SALES_REPORT.get(id)).status()).status;

describe("a report as a task", () => {
  it("returns a handle at once, then the finished report as the task's result", async () => {
    const handle = await start(YEAR);
    expect(handle).toMatchObject({ resultType: "task", status: "working", ttlMs: null, pollIntervalMs: expect.any(Number) });
    // A handle only: no report, and nothing a client could mistake for one.
    expect(handle.result).toBeUndefined();
    expect(Number.isNaN(Date.parse(handle.createdAt))).toBe(false);

    const done = await reaches(handle.taskId, "completed");
    expect(done).toMatchObject({ resultType: "complete", taskId: handle.taskId });
    expect(done.result).toMatchObject({ isError: false, structuredContent: { reportId: handle.taskId, ordersRead: 3, summary: { totals: { orders: 3, units: 7, revenue: 5100 } } } });
    expect(done.result!.content[0]!.text).toMatch(/3 orders, 7 units/);
    // The task is done, but publishing still needs an admin.
    expect(done.result!.structuredContent.status).toBe("waiting_approval");
  }, 120_000);

  it("reports a run that failed as a failed task with a reason", async () => {
    const taskId = crypto.randomUUID();
    await (await data()).run("test", "write", (query) => insertReport(query, ctx, taskId, YEAR));
    await using run = await introspectWorkflowInstance(env.SALES_REPORT, taskId);
    await run.modify(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "read orders page 1" }, new Error("connection lost"));
    });
    await env.SALES_REPORT.create({ id: taskId, params: { tenant: { orgId: ctx.orgId, userId: ctx.userId, requestId: "r" }, ...YEAR } });
    await run.waitForStatus("errored");
    expect(await get(taskId)).toMatchObject({ status: "failed", error: { code: -32603, message: expect.stringMatching(/after several tries/) } });
  }, 90_000);

  it("refuses a client that did not declare the extension, and an unknown task", async () => {
    const { taskId } = await start(YEAR);
    for (const [method, extra] of [["tasks/get", {}], ["tasks/update", { inputResponses: {} }], ["tasks/cancel", {}]] as const) {
      const plain = await rpcAs({}, method, { taskId, ...extra });
      expect(plain.error, method).toMatchObject({ code: -32021, data: { requiredCapabilities: { extensions: { "io.modelcontextprotocol/tasks": {} } } } });
      for (const made of [crypto.randomUUID(), "not-a-task"]) {
        const unknown = await rpcAs(TASKS_CLIENT, method, { taskId: made, ...extra });
        expect(unknown.error, `${method} ${made}`).toMatchObject({ code: -32602, message: expect.stringMatching(/Unknown task/) });
      }
    }
    await reaches(taskId, "completed");
  }, 120_000);
});

describe("a report over more than a year asks first", () => {
  it("knows what more than a year is", () => {
    expect(longerThan({ from: "2026-01-01", to: "2026-12-31" }, 1)).toBe(false);
    expect(longerThan({ from: "2026-01-01", to: "2027-01-01" }, 1)).toBe(true);
    expect(longerThan({ from: "2026-03-15", to: "2027-03-14" }, 1)).toBe(false);
    // From a leap day, a year runs to the next 1 March.
    expect(longerThan({ from: "2024-02-29", to: "2025-02-28" }, 1)).toBe(false);
  });

  it("waits in input_required with the size, reads nothing, and goes on after a yes", async () => {
    const { taskId } = await start(LARGE);
    const asking = await reaches(taskId, "input_required");
    const request = asking.inputRequests!["confirm-size"]!;
    expect(request).toMatchObject({ method: "elicitation/create", params: { mode: "form", requestedSchema: { required: ["confirm"] } } });
    expect(request.params.message).toMatch(/2025-07-01 to 2026-12-31, 3 orders/);
    expect((await rowOf(taskId))?.ordersRead).toBe(0);

    // An answer to a question nobody asked is ignored; a malformed one is an error. Both leave it waiting.
    expect((await answer(taskId, YES, "another-key")).error).toBeUndefined();
    expect((await answer(taskId, { action: "accept", content: { confirm: "yes" } })).error?.code).toBe(-32602);
    expect((await get(taskId)).status).toBe("input_required");

    expect((await answer(taskId, YES)).result).toMatchObject({ resultType: "complete" });
    const done = await reaches(taskId, "completed");
    expect(done.result!.structuredContent).toMatchObject({ expectedOrders: 3, summary: { totals: { orders: 3 } } });
    // Answering again is acknowledged and changes nothing.
    expect((await answer(taskId, { action: "decline" })).error).toBeUndefined();
    expect((await get(taskId)).status).toBe("completed");
  }, 120_000);

  it.each([
    ["declines", { action: "decline" }],
    ["unticks the box", { action: "accept", content: { confirm: false } }],
  ])("is cancelled with a reason when the person %s", async (_what, response) => {
    const { taskId } = await start(LARGE);
    await reaches(taskId, "input_required");
    await answer(taskId, response);
    const ended = await vi.waitUntil(async () => ((await get(taskId)).status === "cancelled" ? get(taskId) : null), { timeout: 60_000, interval: 500 });
    expect(ended.statusMessage).toMatch(/You chose not to run/);
    expect(await rowOf(taskId)).toMatchObject({ status: "cancelled", ordersRead: 0, summary: null });
  }, 120_000);

  it("is cancelled when nobody answers in time", async () => {
    const taskId = crypto.randomUUID();
    await (await data()).run("test", "write", (query) => insertReport(query, ctx, taskId, LARGE));
    await using run = await introspectWorkflowInstance(env.SALES_REPORT, taskId);
    await run.modify((m) => m.forceEventTimeout({ name: "wait for confirmation" }));
    await env.SALES_REPORT.create({ id: taskId, params: { tenant: { orgId: ctx.orgId, userId: ctx.userId, requestId: "r" }, ...LARGE, confirmSize: true } });
    await run.waitForStatus("complete");
    expect(await get(taskId)).toMatchObject({ status: "cancelled", statusMessage: expect.stringMatching(/Nobody confirmed/) });
  }, 90_000);

  it("authority at run time: a user removed while the task waits cannot answer, and an answer already on its way cancels the task", async () => {
    const { taskId } = await start(LARGE);
    await using run = await introspectWorkflowInstance(env.SALES_REPORT, taskId);
    await reaches(taskId, "input_required");
    await removeMember();

    // A new answer stops at the door: this person has no company any more.
    const late = await answer(taskId, YES);
    expect(late.result).toBeUndefined();
    expect((await rowOf(taskId))?.status).toBe("waiting_confirmation");

    // An answer given just before the removal reaches the run after it. The run checks again.
    await (await env.SALES_REPORT.get(taskId)).sendEvent({ type: SIZE_ANSWER_EVENT, payload: { userId: ctx.userId, proceed: true } });
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toMatchObject({ status: "cancelled", reason: expect.stringMatching(/no longer a member/) });
    expect(await rowOf(taskId)).toMatchObject({ status: "cancelled", error: expect.stringMatching(/no longer a member/), ordersRead: 0, summary: null });
  }, 120_000);
});

describe("tasks/cancel", () => {
  it("terminates the Workflow run and leaves the task cancelled", async () => {
    const { taskId } = await start(LARGE);
    await reaches(taskId, "input_required");
    // "waiting" on Cloudflare; the local engine says "running" while a run waits for an event.
    expect(["waiting", "running"]).toContain(await engine(taskId));

    expect((await rpcAs(TASKS_CLIENT, "tasks/cancel", { taskId })).result).toMatchObject({ resultType: "complete" });
    expect(await engine(taskId)).toBe("terminated");
    expect(await get(taskId)).toMatchObject({ status: "cancelled", statusMessage: "Cancelled by the person who started it." });

    // A yes after the cancel starts nothing, and cancelling twice is fine.
    expect((await answer(taskId, YES)).error).toBeUndefined();
    expect((await rpcAs(TASKS_CLIENT, "tasks/cancel", { taskId })).error).toBeUndefined();
    expect(await rowOf(taskId)).toMatchObject({ status: "cancelled", ordersRead: 0, summary: null });
  }, 120_000);

  it("leaves a finished report alone", async () => {
    const { taskId } = await start(YEAR);
    await reaches(taskId, "completed");
    expect((await rpcAs(TASKS_CLIENT, "tasks/cancel", { taskId })).error).toBeUndefined();
    expect((await get(taskId)).status).toBe("completed");
    expect((await rowOf(taskId))?.status).toBe("waiting_approval");
  }, 120_000);
});

describe("the fallback for clients without Tasks", () => {
  it("gets an ordinary result that get_report_status follows", async () => {
    const reply = await callTool(1, "generate_sales_report", YEAR);
    expect((reply.result as { resultType?: string }).resultType ?? "complete").toBe("complete");
    expect(textOf(reply)).toMatch(/call get_report_status/);
    const { reportId } = reply.result!.structuredContent as unknown as ReportView;
    await vi.waitUntil(async () => (await rowOf(reportId))?.status === "waiting_approval", { timeout: 60_000, interval: 500 });
  }, 120_000);

  it("asks the model to confirm a large report with the user, and starts it only on the second call", async () => {
    const ask = await callTool(1, "generate_sales_report", LARGE);
    expect(ask.result?.isError).toBeFalsy();
    expect(textOf(ask)).toMatch(/Nothing has started yet.*3 orders/);
    expect((await callTool(1, "get_report_status", {})).result?.isError).toBe(true);

    const go = await callTool(1, "generate_sales_report", { ...LARGE, confirmed: true });
    expect((go.result!.structuredContent as unknown as ReportView).reportId).toMatch(/^[0-9a-f-]{36}$/);
  }, 120_000);

  it("a model cannot confirm for the person where the app can show the form", async () => {
    const { taskId } = await start({ ...LARGE, confirmed: true } as typeof LARGE);
    expect((await reaches(taskId, "input_required")).status).toBe("input_required");
  }, 120_000);

  it.each([
    [{ from: "2026-12-31", to: "2026-01-01" }, /from must not be after to/],
    [{ from: "2020-01-01", to: "2026-12-31" }, /at most 5 years/],
  ])("refuses the window %j", async (window, message) => {
    const reply = await callTool(1, "generate_sales_report", window);
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toMatch(message);
  });
});
