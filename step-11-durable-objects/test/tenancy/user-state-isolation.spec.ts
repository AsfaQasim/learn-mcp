import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { userStateOf } from "../../src/user-state";
import { flowFetch, type Caller, newCaller, reconnect, verifyEmail } from "../callers";
import { asCaller, BASE, callTool, textOf, type RpcReply } from "../mcp";
import { loadTinyCompany, orgOf } from "../pg";

/**
 * Step 11 cross-tenant checks for the UserState Durable Object. Its name comes only from
 * the verified company and user (org:<orgId>:user:<userId>), never from tool input, so:
 *   - the same user ID in two companies gets two objects,
 *   - one real user who belongs to two companies has a separate draft (and rate limit) in each,
 *   - and no other user, in the same company or another, ever sees it.
 */

type DraftView = { exists: boolean; lines: { sku: string; quantity: number }[] };

async function tool(caller: { accessToken: string }, name: string, args: Record<string, unknown> = {}): Promise<RpcReply> {
  return callTool(1, name, args, asCaller(caller.accessToken));
}

const draftOf = async (caller: { accessToken: string }) => {
  const reply = await tool(caller, "view_draft");
  expect(reply.result?.isError, textOf(reply)).toBeFalsy();
  return reply.result?.structuredContent as DraftView;
};

describe("UserState names never cross a company", () => {
  it("the same user ID in two companies gets two different objects with separate state", async () => {
    const inA = userStateOf(env.USER_STATE, { orgId: "isoOrgA", userId: "sameUser" });
    const inB = userStateOf(env.USER_STATE, { orgId: "isoOrgB", userId: "sameUser" });
    expect(inA.id.equals(inB.id)).toBe(false);

    await inA.addToDraft({ customer: null, lines: [{ sku: "SKU-001", product: "A only", quantity: 1, listPrice: 1 }], maxLines: 20, maxQuantity: 1000 });
    expect(await inB.getDraft()).toBeNull();
    // The rate limit is per company too: A's calls use none of B's allowance.
    for (let i = 0; i < 20; i += 1) await inA.checkWrite();
    expect((await inA.checkWrite()).allowed).toBe(false);
    expect((await inB.checkWrite()).allowed).toBe(true);
  });
});

describe("through the Worker: drafts belong to one user in one company", () => {
  let A: Caller;
  let B: Caller;
  let aInB: { accessToken: string };

  beforeAll(async () => {
    A = await newCaller("draft-a");
    B = await newCaller("draft-b");
    await loadTinyCompany(orgOf(A));
    await loadTinyCompany(orgOf(B));
    // A also joins B's company (invited by B's admin), so one user is in two companies.
    const invite = (await tool(B, "invite_member", { email: A.email })).result?.structuredContent as { acceptUrl: string };
    const invitationId = new URL(invite.acceptUrl).searchParams.get("id") ?? "";
    await verifyEmail(A); // invitations need a verified email (S07-22)
    const accepted = await flowFetch(`${BASE}/api/auth/organization/accept-invitation`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE, cookie: A.cookie },
      body: JSON.stringify({ invitationId }),
    });
    expect(accepted.status).toBe(200);
    aInB = await reconnect(A.email, { companyId: orgOf(B) });
    expect(orgOf(aInB)).toBe(orgOf(B));
  }, 180_000);

  it("A's draft in A's company is invisible to A in B's company and to B's admin", async () => {
    const added = await tool(A, "add_to_draft", { customer_id: 1, items: [{ sku: "SKU-001", quantity: 2 }] });
    expect(added.result?.isError, textOf(added)).toBeFalsy();

    expect((await draftOf(A)).lines).toEqual([expect.objectContaining({ sku: "SKU-001", quantity: 2 })]);
    expect((await draftOf(aInB)).exists).toBe(false);
    expect((await draftOf(B)).exists).toBe(false);

    // A, acting in B's company, builds a different draft; A's own draft is untouched.
    await tool(aInB, "add_to_draft", { items: [{ sku: "SKU-003", quantity: 5 }] });
    expect((await draftOf(aInB)).lines).toEqual([expect.objectContaining({ sku: "SKU-003", quantity: 5 })]);
    expect((await draftOf(A)).lines).toEqual([expect.objectContaining({ sku: "SKU-001", quantity: 2 })]);
    expect((await draftOf(B)).exists).toBe(false);
  });

  it("clearing or submitting in one company never touches the draft in the other", async () => {
    const cleared = await tool(aInB, "clear_draft");
    expect(cleared.result?.structuredContent).toEqual({ cleared: true });
    expect((await draftOf(A)).exists).toBe(true);

    const submitted = await tool(A, "submit_draft");
    expect(submitted.result?.isError, textOf(submitted)).toBeFalsy();
    // The order went to A's own company: B (dedicated or shared) has no such order.
    const bOrders = (await tool(B, "list_orders", { limit: 50 })).result?.structuredContent as { matching: { orders: number } };
    expect(bOrders.matching.orders).toBe(3);
    const aOrders = (await tool(A, "list_orders", { limit: 50 })).result?.structuredContent as { matching: { orders: number } };
    expect(aOrders.matching.orders).toBe(4);
  });
});
