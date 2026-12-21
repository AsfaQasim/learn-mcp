import { introspectWorkflowInstance } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { ReportView } from "../../src/reports";
import { flowFetch, type Caller, newCaller, reconnect, verifyEmail } from "../callers";
import { asCaller, BASE, callTool, textOf, type RpcReply } from "../mcp";
import { loadTinyCompany, orgOf } from "../pg";
import { peekClaims } from "../oauth-flow";

/**
 * Step 13 cross-tenant checks for Workflow runs. A run's ID alone reaches any run through
 * the binding, so the tools must look the report up in the caller's company first.
 */

async function tool(caller: { accessToken: string }, name: string, args: Record<string, unknown> = {}): Promise<RpcReply> {
  return callTool(1, name, args, asCaller(caller.accessToken));
}
const viewOf = async (caller: { accessToken: string }, reportId: string) => (await tool(caller, "get_report_status", { report_id: reportId })).result?.structuredContent as ReportView | undefined;

let A: Caller;
let B: Caller;
let aInB: { accessToken: string };
let reportOfB: string;

beforeAll(async () => {
  A = await newCaller("report-a");
  B = await newCaller("report-b");
  await loadTinyCompany(orgOf(A));
  await loadTinyCompany(orgOf(B));
  // A also joins B's company as a member: one user, two companies.
  const invite = (await tool(B, "invite_member", { email: A.email })).result?.structuredContent as { acceptUrl: string };
  await verifyEmail(A); // invitations need a verified email (S07-22)
  const accepted = await flowFetch(`${BASE}/api/auth/organization/accept-invitation`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE, cookie: A.cookie },
    body: JSON.stringify({ invitationId: new URL(invite.acceptUrl).searchParams.get("id") ?? "" }),
  });
  expect(accepted.status).toBe(200);
  aInB = await reconnect(A.email, { companyId: orgOf(B) });

  const started = await tool(B, "start_sales_report", { year: 2026 });
  reportOfB = (started.result?.structuredContent as { reportId: string }).reportId;
  await vi.waitUntil(async () => (await viewOf(B, reportOfB))?.status === "waiting_approval", { timeout: 60_000, interval: 500 });
}, 180_000);

describe("a report belongs to one company", () => {
  it("another company's admin can neither read nor approve it", async () => {
    for (const name of ["get_report_status", "approve_report"]) {
      const reply = await tool(A, name, { report_id: reportOfB });
      expect(reply.result?.isError, name).toBe(true);
      expect(textOf(reply), name).toBe("You have no report with that ID.");
    }
    expect((await viewOf(B, reportOfB))?.status).toBe("waiting_approval");
  });

  it("a member sees a colleague's report only once it is published, and cannot approve it", async () => {
    expect(await viewOf(aInB, reportOfB)).toBeUndefined();
    const refused = await tool(aInB, "approve_report", { report_id: reportOfB });
    expect(textOf(refused)).toMatch(/only company admins/);

    expect((await tool(B, "approve_report", { report_id: reportOfB })).result?.isError).toBeFalsy();
    await vi.waitUntil(async () => (await viewOf(B, reportOfB))?.status === "published", { timeout: 60_000, interval: 500 });
    expect(await viewOf(aInB, reportOfB)).toMatchObject({ status: "published", startedByMe: false });
    // The same person, acting in their own company, still has no such report.
    expect(await viewOf(A, reportOfB)).toBeUndefined();
  });

  it("a run whose envelope names another company finds no report there and publishes nothing", async () => {
    const id = crypto.randomUUID();
    await using run = await introspectWorkflowInstance(env.SALES_REPORT, id);
    await run.modify((m) => m.disableRetryDelays());
    // A's user with B's company: a real member there, but the report row does not exist.
    await env.SALES_REPORT.create({
      id,
      params: { tenant: { orgId: orgOf(B), userId: String(peekClaims(A.accessToken).sub), requestId: "forged" }, from: "2026-01-01", to: "2026-12-31" },
    });
    await run.waitForStatus("errored");
    expect(await viewOf(B, id)).toBeUndefined();
    expect(await viewOf(A, id)).toBeUndefined();
  }, 90_000);
});
