import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { flowFetch, type Caller, newCaller, reconnect, verifyEmail } from "../callers";
import { asCaller, BASE, callTool, rpcAs, TASKS_CLIENT } from "../mcp";
import { loadTinyCompany, orgOf } from "../pg";

/**
 * Step 14 cross-tenant checks. A task's ID is a Workflow run's ID, and the binding reaches any
 * company's run, so every tasks method must find the report in the caller's company, started by
 * the caller, before it touches the run.
 */

const METHODS = [
  ["tasks/get", {}],
  ["tasks/update", { inputResponses: { "confirm-size": { action: "accept", content: { confirm: true } } } }],
  ["tasks/cancel", {}],
] as const;

let A: Caller;
let B: Caller;
let aInB: { accessToken: string };
let taskOfB: string;
let taskOfAInB: string;

const as = (caller: { accessToken: string }, method: string, params: Record<string, unknown>) =>
  rpcAs<{ taskId: string; status: string }>(TASKS_CLIENT, method, params, asCaller(caller.accessToken));

/** Starts a report that waits for its confirmation, so there is a live task to attack. */
async function waitingTask(caller: { accessToken: string }): Promise<string> {
  const started = await as(caller, "tools/call", { name: "generate_sales_report", arguments: { from: "2025-07-01", to: "2026-12-31" } });
  const { taskId } = started.result!;
  await vi.waitUntil(async () => (await as(caller, "tasks/get", { taskId })).result?.status === "input_required", { timeout: 60_000, interval: 500 });
  return taskId;
}

beforeAll(async () => {
  A = await newCaller("task-a");
  B = await newCaller("task-b");
  await loadTinyCompany(orgOf(A));
  await loadTinyCompany(orgOf(B));
  // A also joins B's company as a member, so A's tasks there have a colleague: B, its admin.
  const invite = (await callTool(1, "invite_member", { email: A.email }, asCaller(B.accessToken))).result?.structuredContent as { acceptUrl: string };
  await verifyEmail(A); // invitations need a verified email (S07-22)
  const accepted = await flowFetch(`${BASE}/api/auth/organization/accept-invitation`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE, cookie: A.cookie },
    body: JSON.stringify({ invitationId: new URL(invite.acceptUrl).searchParams.get("id") ?? "" }),
  });
  expect(accepted.status).toBe(200);
  aInB = await reconnect(A.email, { companyId: orgOf(B) });
  taskOfB = await waitingTask(B);
  taskOfAInB = await waitingTask(aInB);
}, 240_000);

describe("a task belongs to the person who started it, in one company", () => {
  it.each(METHODS)("%s refuses another company's task exactly like one that never existed", async (method, params) => {
    const foreign = await as(A, method, { taskId: taskOfB, ...params });
    const missing = await as(A, method, { taskId: crypto.randomUUID(), ...params });
    expect(foreign.error).toEqual(missing.error);
    expect(foreign.error).toMatchObject({ code: -32602 });
    // The same person's task in another company is out of reach too.
    expect((await as(A, method, { taskId: taskOfAInB, ...params })).error).toEqual(missing.error);
  });

  it.each(METHODS)("%s refuses a colleague's task, even for the company's admin", async (method, params) => {
    expect((await as(aInB, method, { taskId: taskOfB, ...params })).error).toMatchObject({ code: -32602 });
    expect((await as(B, method, { taskId: taskOfAInB, ...params })).error).toMatchObject({ code: -32602 });
  });

  it("none of those calls touched the runs: both still wait for their own starter", async () => {
    for (const [owner, taskId] of [[B, taskOfB], [aInB, taskOfAInB]] as const) {
      expect((await as(owner, "tasks/get", { taskId })).result?.status).toBe("input_required");
      // "waiting" on Cloudflare; the local engine says "running" while a run waits for an event.
      expect(["waiting", "running"]).toContain((await (await env.SALES_REPORT.get(taskId)).status()).status);
    }
  });

  it("the owner can still cancel, and only that task stops", async () => {
    expect((await as(B, "tasks/cancel", { taskId: taskOfB })).error).toBeUndefined();
    expect((await (await env.SALES_REPORT.get(taskOfB)).status()).status).toBe("terminated");
    expect((await as(aInB, "tasks/get", { taskId: taskOfAInB })).result?.status).toBe("input_required");
  });
});
