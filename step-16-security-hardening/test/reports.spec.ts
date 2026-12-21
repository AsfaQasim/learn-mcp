import { introspectWorkflowInstance } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { APPROVAL_EVENT } from "../src/report-workflow";
import { combinePages, insertReport, readPage, reportView, type ReportView } from "../src/reports";
import { placementOf, tenantData, type TenantContext } from "../src/tenant";
import { callTool, getDefaultToken, textOf } from "./mcp";
import { peekClaims } from "./oauth-flow";
import { loadTinyCompany, orgOf } from "./pg";

/**
 * Step 13: the generate_sales_report Workflow. First end to end through the tools, then one
 * run at a time with the engine under the test's control: forced step failures, a forced
 * timeout, and people losing their rights while the run waits.
 */

let ctx: TenantContext;

beforeEach(async () => {
  const token = getDefaultToken()!;
  ctx = { orgId: orgOf({ accessToken: token }), userId: String(peekClaims(token).sub), role: "admin", tier: "shared", requestId: "test-request" };
  await loadTinyCompany(ctx.orgId);
});

const data = async () => tenantData(env, ctx, await placementOf(env, ctx.orgId));
const setRole = (role: string) => env.AUTH_DB.prepare('UPDATE "member" SET "role" = ?1 WHERE "organizationId" = ?2 AND "userId" = ?3').bind(role, ctx.orgId, ctx.userId).run();
const removeMember = () => env.AUTH_DB.prepare('DELETE FROM "member" WHERE "organizationId" = ?1 AND "userId" = ?2').bind(ctx.orgId, ctx.userId).run();

async function ok<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const reply = await callTool(1, name, args);
  expect(reply.result?.isError, `${name}: ${textOf(reply)}`).toBeFalsy();
  return reply.result?.structuredContent as T;
}

/** Waits until the report reaches a status, read the way a user reads it. */
const reaches = (reportId: string, status: ReportView["status"]) =>
  vi.waitUntil(
    async () => {
      const view = await ok<ReportView>("get_report_status", { report_id: reportId });
      if (view.status === status) return view;
      if (view.status === "failed" || view.status === "refused") throw new Error(`ended as ${view.status}: ${view.error}`);
      return null;
    },
    { timeout: 60_000, interval: 500 },
  );

/** The report as the Worker itself reads it, for when the user can no longer ask. */
const rowOf = async (reportId: string) => (await data()).run("test", "read", (query) => reportView(query, ctx, reportId));

/** The report row and the run's parameters, as start_sales_report makes them. */
async function prepared(userId = ctx.userId) {
  const reportId = crypto.randomUUID();
  const window = { from: "2026-01-01", to: "2026-12-31" };
  await (await data()).run("test", "write", (query) => insertReport(query, { orgId: ctx.orgId, userId }, reportId, window));
  const params = { tenant: { orgId: ctx.orgId, userId, requestId: ctx.requestId }, ...window };
  return { reportId, params };
}

// Worked out by hand from loadTinyCompany: SO-1 = 2 x 350 + 1 x 1000, SO-2 = 3 x 1000, SO-3 = 1 x 400.
const EXPECTED = {
  totals: { orders: 3, units: 7, revenue: 5100 },
  months: [
    { key: "2026-01", label: "2026-01", orders: 2, units: 6, revenue: 4700 },
    { key: "2026-02", label: "2026-02", orders: 1, units: 1, revenue: 400 },
  ],
  topProducts: [
    { key: "SKU-002", label: "Basmati", orders: 2, units: 4, revenue: 4000 },
    { key: "SKU-001", label: "Green Tea", orders: 2, units: 3, revenue: 1100 },
  ],
  topCustomers: [
    { key: "2", label: "Beta Mart (Karachi)", orders: 1, units: 3, revenue: 3000 },
    { key: "1", label: "Alpha Store (Lahore)", orders: 2, units: 4, revenue: 2100 },
  ],
};

describe("the report's numbers", () => {
  it("are the same however the year is cut into pages, and match the totals worked out by hand", async () => {
    const run = await data();
    for (const pageSize of [1, 2, 500]) {
      const pages = [];
      for (let after: number | null = 0; after !== null; after = pages.at(-1)!.nextAfter) {
        const start: number = after;
        pages.push(await run.run("test", "read", (query) => readPage(query, ctx.orgId, { from: "2026-01-01", to: "2026-12-31" }, start, pageSize)));
      }
      expect(pages.length, `page size ${pageSize}`).toBe({ 1: 4, 2: 2, 500: 1 }[pageSize]);
      expect(combinePages(pages), `page size ${pageSize}`).toEqual(EXPECTED);
    }
  });
});

describe("the report tools, end to end", () => {
  it("start, build in the background, wait for an admin, then publish", async () => {
    const started = await ok<{ reportId: string; from: string; to: string }>("start_sales_report", { year: 2026 });
    expect(started).toMatchObject({ from: "2026-01-01", to: "2026-12-31" });
    const ready = await reaches(started.reportId, "waiting_approval");
    expect(ready).toMatchObject({ ordersRead: 3, error: null, startedByMe: true });
    expect(ready.summary).toEqual(EXPECTED);

    expect(await ok("approve_report", { report_id: started.reportId })).toEqual({ reportId: started.reportId, approvalSent: true });
    expect((await reaches(started.reportId, "published")).summary).toEqual(EXPECTED);

    // Approving again changes nothing and says why.
    const again = await callTool(1, "approve_report", { report_id: started.reportId });
    expect(again.result?.isError).toBe(true);
    expect(textOf(again)).toMatch(/approved and published/);
    // With no ID: the user's latest report.
    expect((await ok<ReportView>("get_report_status")).reportId).toBe(started.reportId);
  }, 120_000);

  it("refuses a member's approval and an unknown ID", async () => {
    const unknown = await callTool(1, "get_report_status", { report_id: crypto.randomUUID() });
    expect(textOf(unknown)).toBe("You have no report with that ID.");
    await setRole("member");
    const member = await callTool(1, "approve_report", { report_id: crypto.randomUUID() });
    expect(member.result?.isError).toBe(true);
    expect(textOf(member)).toMatch(/only company admins can approve reports/);
  });
});

describe("the Workflow under failure", () => {
  it("replays a publish whose COMMIT succeeded but whose step answer was lost", async () => {
    const { reportId, params } = await prepared();
    await using run = await introspectWorkflowInstance(env.SALES_REPORT, reportId);
    await run.modify(async (m) => {
      await m.disableRetryDelays();
      await m.mockEvent({ type: APPROVAL_EVENT, payload: { approverId: ctx.userId } });
    });
    const real = Client.prototype.query as unknown as (this: Client, ...args: unknown[]) => Promise<unknown>;
    let publishing: Client | null = null;
    let publishWrites = 0;
    let lost = false;
    const spy = vi.spyOn(Client.prototype, "query").mockImplementation(async function (this: Client, ...args: unknown[]) {
      const result = await real.apply(this, args);
      if (String(args[0]).includes("UPDATE sales_reports SET status = 'published'")) {
        publishing = this;
        publishWrites += 1;
      }
      if (!lost && args[0] === "COMMIT" && publishing === this) {
        lost = true;
        // Authority changed after the effect. A replay must recognize that it already published.
        await setRole("member");
        throw new Error("Connection terminated unexpectedly");
      }
      return result;
    } as never);
    try {
      await env.SALES_REPORT.create({ id: reportId, params });
      await run.waitForStatus("complete");
      expect(await run.getOutput()).toEqual({ status: "published", reason: null });
      expect((await rowOf(reportId))?.status).toBe("published");
      expect(publishWrites).toBe(1);
    } finally {
      spy.mockRestore();
    }
  }, 90_000);

  it("retries a failed step on its own and still finishes with the right numbers", async () => {
    const { reportId, params } = await prepared();
    await using run = await introspectWorkflowInstance(env.SALES_REPORT, reportId);
    await run.modify(async (m) => {
      await m.disableRetryDelays();
      // The first two tries of these steps fail as if Neon had dropped the connection.
      await m.mockStepError({ name: "read orders page 1" }, new Error("connection lost"), 2);
      await m.mockStepError({ name: "save report" }, new Error("connection lost"), 2);
      await m.mockEvent({ type: APPROVAL_EVENT, payload: { approverId: ctx.userId } });
    });
    await env.SALES_REPORT.create({ id: reportId, params });
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toEqual({ status: "published", reason: null });
    expect((await rowOf(reportId))?.summary).toEqual(EXPECTED);
  }, 90_000);

  it("records the failure for the user when a step runs out of tries", async () => {
    const { reportId, params } = await prepared();
    await using run = await introspectWorkflowInstance(env.SALES_REPORT, reportId);
    await run.modify(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "read orders page 1" }, new Error("connection lost"));
    });
    await env.SALES_REPORT.create({ id: reportId, params });
    await run.waitForStatus("errored");
    expect(await rowOf(reportId)).toMatchObject({ status: "failed", error: expect.stringMatching(/after several tries/), summary: null });
  }, 90_000);

  it("ends as refused when nobody approves in time", async () => {
    const { reportId, params } = await prepared();
    await using run = await introspectWorkflowInstance(env.SALES_REPORT, reportId);
    await run.modify((m) => m.forceEventTimeout({ name: "wait for approval" }));
    await env.SALES_REPORT.create({ id: reportId, params });
    await run.waitForStatus("complete");
    expect(await rowOf(reportId)).toMatchObject({ status: "refused", error: expect.stringMatching(/No admin approved/) });
  }, 90_000);
});

describe("authority at run time", () => {
  it.each([
    ["the approver is demoted between approval and publish", () => setRole("member"), /no longer an admin/],
    ["the approver is removed between approval and publish", removeMember, /no longer an admin/],
  ])("does not publish when %s", async (_what, change, reason) => {
    const { reportId, params } = await prepared();
    await using run = await introspectWorkflowInstance(env.SALES_REPORT, reportId);
    await env.SALES_REPORT.create({ id: reportId, params });
    await vi.waitUntil(async () => (await rowOf(reportId))?.status === "waiting_approval", { timeout: 60_000, interval: 500 });

    // The approval was valid when it was given; the right is gone before the publish step runs.
    await change();
    await (await env.SALES_REPORT.get(reportId)).sendEvent({ type: APPROVAL_EVENT, payload: { approverId: ctx.userId } });
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toMatchObject({ status: "refused", reason: expect.stringMatching(reason) });
    expect(await rowOf(reportId)).toMatchObject({ status: "refused", error: expect.stringMatching(reason) });
  }, 90_000);

  it("does not publish when the person who started it is removed while it waits, even if a different admin approves", async () => {
    // A second member starts the report; the default user, still an admin, approves it.
    const starter = `starter-${crypto.randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare('INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?1, ?1, ?2, 1, ?3, ?3)').bind(starter, `${starter}@example.test`, now),
      env.AUTH_DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?1, \'member\', ?3)').bind(starter, ctx.orgId, now),
    ]);
    const { reportId, params } = await prepared(starter);
    await using run = await introspectWorkflowInstance(env.SALES_REPORT, reportId);
    await env.SALES_REPORT.create({ id: reportId, params });
    await vi.waitUntil(async () => (await rowOf(reportId))?.status === "waiting_approval", { timeout: 60_000, interval: 500 });

    await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "organizationId" = ?1 AND "userId" = ?2').bind(ctx.orgId, starter).run();
    await (await env.SALES_REPORT.get(reportId)).sendEvent({ type: APPROVAL_EVENT, payload: { approverId: ctx.userId } });
    await run.waitForStatus("complete");
    const reason = expect.stringMatching(/who started this report is no longer a member/);
    expect(await run.getOutput()).toMatchObject({ status: "refused", reason });
    expect(await rowOf(reportId)).toMatchObject({ status: "refused", error: reason });
  }, 90_000);

  it("ends at once, without retries, when the report's row is not there", async () => {
    const started = Date.now();
    const { params } = await prepared();
    const unknown = crypto.randomUUID();
    await using run = await introspectWorkflowInstance(env.SALES_REPORT, unknown);
    await env.SALES_REPORT.create({ id: unknown, params });
    await run.waitForStatus("errored");
    // Four retries would take 75 seconds of waiting alone.
    expect(Date.now() - started).toBeLessThan(60_000);
    expect(await rowOf(unknown)).toBeNull();
  }, 120_000);

  it("does not save a report for someone removed while it was being built", async () => {
    const { reportId, params } = await prepared();
    await removeMember();
    await using run = await introspectWorkflowInstance(env.SALES_REPORT, reportId);
    await env.SALES_REPORT.create({ id: reportId, params });
    await run.waitForStatus("complete");
    expect(await rowOf(reportId)).toMatchObject({ status: "refused", error: expect.stringMatching(/no longer a member/), summary: null });
  }, 90_000);
});
