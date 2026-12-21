import { createExecutionContext, introspectWorkflowInstance } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { readUpgradeLink, upgradeLink } from "../src/billing";
import { importNotCovered, monthsIn, unitsFor, type Plan } from "../src/plans";
import { handleQueue } from "../src/queue";
import type { ReportView } from "../src/reports";
import { signatureIsValid, stripeClient } from "../src/stripe";
import { companyUsageOf } from "../src/usage";
import { newCaller, type Caller } from "./callers";
import { asCaller, BASE, callOnce, callTool, rpcAs, textOf, tokenOf, type Fetcher, type RpcReply } from "./mcp";
import { peekClaims } from "./oauth-flow";
import { givePlan, loadTinyCompany, orgOf, withTestDb } from "./pg";

/**
 * Step 20: the billing cannot be tricked. Stripe is a fake one that only answers: what this
 * server believes comes from signed events, sent here the way Stripe sends them.
 */

// ------------------------------------------------------------------ a fake Stripe

let sent: { path: string; form: URLSearchParams }[] = [];
let pages = 0;
const stripeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  sent.push({ path: url.pathname, form: new URLSearchParams(String(init?.body ?? url.search)) });
  if (url.pathname === "/v1/prices") return Response.json({ data: [{ id: `price_${url.searchParams.get("lookup_keys[]")}` }] });
  pages += 1;
  if (url.pathname === "/v1/billing_portal/sessions") return Response.json({ id: `bps_${pages}`, url: "https://billing.stripe.com/p/session" });
  const id = `cs_test_${crypto.randomUUID()}`;
  return Response.json({ id, url: `https://checkout.stripe.com/c/pay/${id}` });
}) as typeof fetch;

const app = createApp(env, { stripeFetch });
const viaApp = (token: string): Fetcher => (request) => {
  const authed = new Request(request);
  authed.headers.set("Authorization", `Bearer ${token}`);
  return app.fetch(authed, createExecutionContext());
};

const sign = (body: string, at = Math.floor(Date.now() / 1000), secret = env.STRIPE_WEBHOOK_SECRET) => `t=${at},v1=${createHmac("sha256", secret).update(`${at}.${body}`).digest("hex")}`;
async function webhook(event: object, header?: string): Promise<{ status: number; text: string }> {
  const body = JSON.stringify(event);
  const response = await app.fetch(new Request(`${BASE}/stripe/webhook`, { method: "POST", headers: { "stripe-signature": header ?? sign(body) }, body }), createExecutionContext());
  return { status: response.status, text: (await response.text()).trim() };
}

const T0 = Math.floor(Date.now() / 1000) - 1000;
const eventOf = (type: string, created: number, object: object, extra: object = {}) => ({ id: `evt_${crypto.randomUUID()}`, created, livemode: false, type, data: { object }, ...extra });
const completed = (session: string, subscription: string, created = T0, more: object = {}) =>
  eventOf("checkout.session.completed", created, { id: session, subscription, customer: "cus_1", payment_status: "paid", ...more });
const subscriptionEvent = (kind: "updated" | "deleted", subscription: string, created: number, plan = "pro", status = "active") =>
  eventOf(`customer.subscription.${kind}`, created, { id: subscription, status, items: { data: [{ price: { lookup_key: `stockroom_${plan}_monthly` } }] } });

const planOf = async (who: Caller) => ((await callTool(1, "get_my_plan", {}, viaApp(who.accessToken))).result?.structuredContent as { plan: string; unitsUsed: number; upgradeUrl: string | null });
const usageOf = (who: Caller) => companyUsageOf(env.COMPANY_USAGE, { orgId: orgOf(who) });
const userOf = (who: Caller) => String(peekClaims(who.accessToken).sub);
const setRole = (who: Caller, role: string) => env.AUTH_DB.prepare('UPDATE "member" SET "role" = ?1 WHERE "userId" = ?2 AND "organizationId" = ?3').bind(role, userOf(who), orgOf(who)).run();

/** An admin asks for a payment page, as an app that cannot open one. Returns Stripe's session ID. */
async function checkout(who: Caller, plan = "pro"): Promise<string> {
  const reply = await callOnce(1, "upgrade_plan", { plan }, viaApp(who.accessToken));
  expect(reply.result?.isError, textOf(reply)).toBeFalsy();
  return String(reply.result?.structuredContent?.paymentUrl).split("/").at(-1)!;
}

let A: Caller;
beforeEach(async () => {
  sent = [];
  A = await newCaller("bill-a", "Test User", "free");
});

// ------------------------------------------------------------------------ buying

describe("buying a plan", () => {
  it("creates the checkout for the company of the token, writes it down, and changes nothing yet", async () => {
    const session = await checkout(A);
    const page = sent.find((s) => s.path === "/v1/checkout/sessions")!;
    expect(Object.fromEntries(page.form)).toMatchObject({ mode: "subscription", "line_items[0][price]": "price_stockroom_pro_monthly" });
    const rows = await withTestDb(async (c) => (await c.query("SELECT org_id, plan_id FROM checkout_sessions WHERE session_id = $1", [session])).rows);
    expect(rows).toEqual([{ org_id: orgOf(A), plan_id: "pro" }]);
    expect((await planOf(A)).plan).toBe("Free");
  });

  it("the plan changes when the signed event arrives, and only then", async () => {
    const session = await checkout(A);
    expect(await webhook(completed(session, "sub_first"))).toEqual({ status: 200, text: "applied" });
    expect((await planOf(A)).plan).toBe("Pro");
  });

  it("a member who is not an owner or admin cannot upgrade: not by the tool, not by an admin's old link", async () => {
    const link = upgradeLink(env.CONFIRMATION_KEY, BASE, { orgId: orgOf(A), userId: userOf(A) }, "pro");
    await setRole(A, "member");
    const reply = await callOnce(1, "upgrade_plan", { plan: "pro" }, viaApp(A.accessToken));
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toMatch(/admin/i);
    expect((await app.fetch(new Request(link), createExecutionContext())).status).toBe(403);
    expect((await planOf(A)).upgradeUrl).toBeNull();
    expect(sent).toEqual([]);
  });

  it("the upgrade link leads an admin to Stripe, works for an hour, and cannot be changed", async () => {
    const who = { orgId: orgOf(A), userId: userOf(A) };
    const link = upgradeLink(env.CONFIRMATION_KEY, BASE, who, "pro");
    const opened = await app.fetch(new Request(link, { redirect: "manual" }), createExecutionContext());
    expect(opened.status).toBe(303);
    expect(opened.headers.get("location")).toMatch(/^https:\/\/checkout\.stripe\.com\//);

    const token = new URL(link).searchParams.get("t")!;
    const forged = `${Buffer.from(JSON.stringify({ ...who, orgId: "another", plan: "team", expires: Date.now() + 1e6 })).toString("base64url")}.${token.split(".")[1]}`;
    expect(readUpgradeLink(env.CONFIRMATION_KEY, token)).toMatchObject(who);
    expect(readUpgradeLink(env.CONFIRMATION_KEY, forged)).toBeNull();
    expect(readUpgradeLink(env.CONFIRMATION_KEY, token, Date.now() + 61 * 60 * 1000)).toBeNull();
    expect(readUpgradeLink(env.CONFIRMATION_KEY, "nonsense")).toBeNull();
  });

  it("an app that can open pages gets a URL to open, never a form, and the answer does not change the plan", async () => {
    const can = { elicitation: { url: {} } };
    const args = { name: "upgrade_plan", arguments: { plan: "pro" } };
    const asked = await rpcAs<{ resultType?: string; requestState?: string; inputRequests?: Record<string, { params: { mode: string; url: string } }> }>(can, "tools/call", args, viaApp(A.accessToken));
    expect(asked.result?.resultType).toBe("input_required");
    const params = asked.result?.inputRequests?.payment?.params;
    expect(params?.mode).toBe("url");
    expect(params?.url).toMatch(/^https:\/\/checkout\.stripe\.com\//);

    const back = await rpcAs<RpcReply["result"]>(can, "tools/call", { ...args, requestState: asked.result?.requestState, inputResponses: { payment: { action: "accept" } } }, viaApp(A.accessToken));
    expect(back.result?.content?.[0]?.text).toContain("NOT changed yet");
    expect((await planOf(A)).plan).toBe("Free");
    // Another company's admin cannot answer with A's note.
    const B = await newCaller("bill-b", "Test User", "free");
    const stolen = await rpcAs<RpcReply["result"]>(can, "tools/call", { ...args, requestState: asked.result?.requestState, inputResponses: { payment: { action: "accept" } } }, viaApp(B.accessToken));
    expect(stolen.error ?? stolen.result?.isError).toBeTruthy();
  });

  it("a company that already pays goes to Stripe's own page instead of buying a second subscription", async () => {
    await webhook(completed(await checkout(A), "sub_pays"));
    sent = [];
    const reply = await callOnce(1, "upgrade_plan", { plan: "team" }, viaApp(A.accessToken));
    expect(reply.result?.structuredContent?.paymentUrl).toContain("https://billing.stripe.com/");
    expect(sent.map((s) => s.path)).toEqual(["/v1/billing_portal/sessions"]);
  });

  it("works with a test key only", async () => {
    const calls = vi.fn();
    await expect(stripeClient("sk_live_x", calls as unknown as typeof fetch).portal("cus_1", BASE)).rejects.toThrow(/test key/);
    expect(calls).not.toHaveBeenCalled();
  });
});

// ------------------------------------------------------------------- the webhook

describe("what Stripe says", () => {
  it("refuses an event that Stripe did not sign, signed long ago, or sent from live mode", async () => {
    const session = await checkout(A);
    const event = completed(session, "sub_forged");
    const body = JSON.stringify(event);
    expect((await webhook(event, "t=1,v1=00")).status).toBe(400);
    expect((await webhook(event, sign(body, Math.floor(Date.now() / 1000) - 600))).status).toBe(400);
    expect((await webhook(event, sign(body, undefined, "whsec_other"))).status).toBe(400);
    expect((await webhook(event, sign(`${body} `))).status).toBe(400);
    expect((await webhook({ ...event, livemode: true })).status).toBe(400);
    expect((await planOf(A)).plan).toBe("Free");
    expect(signatureIsValid(env.STRIPE_WEBHOOK_SECRET, null, body)).toBe(false);
  });

  it("a session recorded for company A changes A's plan only, even when its metadata names B", async () => {
    const B = await newCaller("bill-b2", "Test User", "free");
    const session = await checkout(A, "team");
    const named = completed(session, "sub_meta", T0, { metadata: { org_id: orgOf(B), company: orgOf(B) }, client_reference_id: orgOf(B) });
    expect((await webhook(named)).text).toBe("applied");
    expect((await planOf(A)).plan).toBe("Team");
    expect((await planOf(B)).plan).toBe("Free");
  });

  it("the same event twice, also at the same moment, changes the plan once", async () => {
    const event = completed(await checkout(A), "sub_twice");
    const outcomes = (await Promise.all([webhook(event), webhook(event)])).map((r) => r.text).sort();
    expect(outcomes).toEqual(["applied", "duplicate"]);
    expect((await webhook(event)).text).toBe("duplicate");
    const receipts = await withTestDb(async (c) => (await c.query("SELECT event_id FROM billing_events WHERE org_id = $1", [orgOf(A)])).rows);
    expect(receipts).toEqual([{ event_id: event.id }]);
  });

  it("an older event that arrives late does not undo a newer one", async () => {
    await webhook(completed(await checkout(A), "sub_order"));
    expect((await webhook(subscriptionEvent("deleted", "sub_order", T0 + 200))).text).toBe("applied");
    expect((await planOf(A)).plan).toBe("Free");
    expect((await webhook(subscriptionEvent("updated", "sub_order", T0 + 100, "team"))).text).toBe("older");
    expect((await planOf(A)).plan).toBe("Free");
  });

  it("follows a change of plan and a failed payment, and ignores the end of an older subscription", async () => {
    await webhook(completed(await checkout(A), "sub_now"));
    await webhook(subscriptionEvent("updated", "sub_now", T0 + 10, "team"));
    expect((await planOf(A)).plan).toBe("Team");
    // The card is tried again for some days: the plan stays.
    await webhook(subscriptionEvent("updated", "sub_now", T0 + 20, "team", "past_due"));
    expect((await planOf(A)).plan).toBe("Team");
    await webhook(subscriptionEvent("updated", "sub_now", T0 + 30, "team", "unpaid"));
    expect((await planOf(A)).plan).toBe("Free");

    const second = await checkout(A, "pro");
    await webhook(completed(second, "sub_next", T0 + 40));
    expect((await webhook(subscriptionEvent("deleted", "sub_now", T0 + 50))).text).toBe("other_subscription");
    expect((await planOf(A)).plan).toBe("Pro");
  });

  it("asks Stripe to send an event again when it comes before its checkout, and ignores what is not ours", async () => {
    expect((await webhook(subscriptionEvent("deleted", `sub_${crypto.randomUUID()}`, T0))).status).toBe(409);
    expect((await webhook(completed("cs_test_of_another_product", "sub_x"))).status).toBe(200);
    expect((await webhook(eventOf("invoice.paid", T0, {}))).status).toBe(200);
    // An unpaid checkout gives nothing.
    expect((await webhook(completed(await checkout(A), "sub_unpaid", T0, { payment_status: "unpaid" }))).text).toBe("not_paid");
    expect((await planOf(A)).plan).toBe("Free");
  });

  it("the lookup without a company answers one question and lists nothing", async () => {
    const session = await checkout(A);
    const found = await withTestDb(async (c) => ({
      known: (await c.query("SELECT billing.company_of($1) AS org", [session])).rows[0].org,
      unknown: (await c.query("SELECT billing.company_of('%') AS org")).rows[0].org,
      functions: (await c.query("SELECT p.proname, p.prosecdef FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'billing'")).rows,
      open: (await c.query("SELECT has_function_privilege('public', 'billing.company_of(text)', 'EXECUTE') AS open")).rows[0].open,
    }));
    expect(found).toEqual({ known: orgOf(A), unknown: null, functions: [{ proname: "company_of", prosecdef: true }], open: false });
  });
});

// ------------------------------------------------------------ units on every call

describe("the plan is checked on every tool call", () => {
  it("counts per company, and never for get_my_plan", async () => {
    const B = await newCaller("bill-b3", "Test User", "free");
    await callTool(1, "get_company_settings", {}, viaApp(A.accessToken));
    await callTool(1, "list_orders", {}, viaApp(A.accessToken));
    expect((await planOf(A)).unitsUsed).toBe(2);
    expect((await planOf(A)).unitsUsed).toBe(2);
    expect((await planOf(B)).unitsUsed).toBe(0);
  });

  it("at the limit every tool stops with a way out, except the one that shows the plan", async () => {
    await usageOf(A).take(300, 300);
    const reply = await callTool(1, "list_orders", {}, viaApp(A.accessToken));
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("used 300 of the 300 units");
    const link = /http\S+\/upgrade\?t=\S+/.exec(textOf(reply))?.[0];
    expect((await app.fetch(new Request(link!, { redirect: "manual" }), createExecutionContext())).headers.get("location")).toContain("checkout.stripe.com");
    expect(await planOf(A)).toMatchObject({ plan: "Free", unitsUsed: 300 });

    // After the payment the same call works, with nothing to reconnect.
    await webhook(completed(await checkout(A), "sub_more"));
    expect((await callTool(1, "list_orders", {}, viaApp(A.accessToken))).result?.isError).toBeFalsy();
  });

  it("twenty calls at once for the last five units: five get through", async () => {
    await usageOf(A).take(295, 300);
    const replies = await Promise.all(Array.from({ length: 20 }, (_, i) => callTool(i + 1, "get_company_settings", {}, viaApp(A.accessToken))));
    expect(replies.filter((r) => !r.result?.isError)).toHaveLength(5);
    expect(replies.filter((r) => textOf(r).includes("used 300 of the 300 units"))).toHaveLength(15);
    expect((await usageOf(A).read()).used).toBe(300);
  }, 120_000);

  it("a year-long report on the free plan states its share and asks first; a small one does not", async () => {
    await loadTinyCompany(orgOf(A));
    const first = await callOnce(1, "start_sales_report", { year: 2026 }, viaApp(A.accessToken));
    expect(textOf(first)).toMatch(/^NOT DONE YET.*uses 60 of your company's 300 units for this month \(20%\), and 300 are left/);
    expect((await usageOf(A).read()).used).toBe(0);
    const second = await callOnce(2, "start_sales_report", { year: 2026, confirmation_token: tokenOf(first) }, viaApp(A.accessToken));
    expect(second.result?.isError, textOf(second)).toBeFalsy();
    expect((await usageOf(A).read()).used).toBe(60);
    const month = await callOnce(3, "generate_sales_report", { from: "2026-06-01", to: "2026-06-30" }, viaApp(A.accessToken));
    expect(tokenOf(month)).toBeUndefined();
    expect((await usageOf(A).read()).used).toBe(65);
  });

  it("the form with the cost is used where the app can show one", async () => {
    const asked = await rpcAs<{ inputRequests?: Record<string, { params: { mode?: string; message: string } }> }>(
      { elicitation: { form: {} } },
      "tools/call",
      { name: "start_sales_report", arguments: { year: 2026 } },
      viaApp(A.accessToken),
    );
    expect(Object.values(asked.result?.inputRequests ?? {})[0]?.params.message).toContain("60 of your company's 300 units");
  });

  it("refuses what the plan does not cover, before anything is counted or asked", async () => {
    const long = await callOnce(1, "generate_sales_report", { from: "2025-01-01", to: "2026-12-31" }, viaApp(A.accessToken));
    expect(textOf(long)).toContain("The Free plan covers reports of up to 12 months, and this one covers 24.");
    expect((await usageOf(A).read()).used).toBe(0);
  });

  it("a refused call costs one unit, whatever the work would have cost", async () => {
    await givePlan(orgOf(A), "pro");
    await setRole(A, "member");
    const csv = ["order_date,customer_id,sku,quantity,unit_price", ...Array.from({ length: 100 }, () => "2026-01-01,1,SKU-001,1,1")].join("\n");
    expect((await callOnce(1, "bulk_import_orders", { csv }, viaApp(A.accessToken))).result?.isError).toBe(true);
    expect((await usageOf(A).read()).used).toBe(1);
  });

  it("with UPGRADE_LINKS off the limits stay, and nothing in the chat sells", async () => {
    const quiet = createApp({ ...env, UPGRADE_LINKS: "off" } as unknown as Env, { stripeFetch });
    const as: Fetcher = (request) => {
      const authed = new Request(request);
      authed.headers.set("Authorization", `Bearer ${A.accessToken}`);
      return quiet.fetch(authed, createExecutionContext());
    };
    await usageOf(A).take(300, 300);
    const reply = await callTool(1, "list_orders", {}, as);
    expect(textOf(reply)).toContain("used 300 of the 300 units");
    expect(textOf(reply)).not.toMatch(/https?:|raise|upgrade/i);
    expect((await callTool(1, "get_my_plan", {}, as)).result?.structuredContent?.upgradeUrl).toBeNull();
    expect((await callTool(1, "upgrade_plan", { plan: "pro" }, as)).error ?? "missing").toBeTruthy();
    const link = upgradeLink(env.CONFIRMATION_KEY, BASE, { orgId: orgOf(A), userId: userOf(A) }, "pro");
    expect((await quiet.fetch(new Request(link), createExecutionContext())).status).toBe(404);
  });
});

// ------------------------------------------------- a cancellation while work waits

describe("a plan that is cancelled while work is queued", () => {
  it("stops a report before it is published", async () => {
    await loadTinyCompany(orgOf(A));
    await webhook(completed(await checkout(A), "sub_report"));
    const id = crypto.randomUUID();
    await withTestDb(async (c) => {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [orgOf(A)]);
      await c.query("INSERT INTO sales_reports (org_id, report_id, created_by, from_date, to_date) VALUES ($1, $2, $3, '2025-01-01', '2026-12-31')", [orgOf(A), id, userOf(A)]);
      await c.query("COMMIT");
    });
    await using run = await introspectWorkflowInstance(env.SALES_REPORT, id);
    await env.SALES_REPORT.create({ id, params: { tenant: { orgId: orgOf(A), userId: userOf(A), requestId: "test" }, from: "2025-01-01", to: "2026-12-31" } });
    const view = async () => (await callTool(1, "get_report_status", { report_id: id }, asCaller(A.accessToken))).result?.structuredContent as unknown as ReportView;
    await vi.waitUntil(async () => (await view()).status === "waiting_approval", { timeout: 60_000, interval: 500 });

    // 24 months need a paid plan, and the company just lost it.
    expect((await webhook(subscriptionEvent("deleted", "sub_report", T0 + 100))).text).toBe("applied");
    expect((await callTool(1, "approve_report", { report_id: id }, asCaller(A.accessToken))).result?.isError).toBeFalsy();
    await run.waitForStatus("complete");
    const ended = await view();
    expect(ended.status).toBe("refused");
    expect(ended.error).toContain("The plan changed after the report was started");
  }, 120_000);

  it("stops the rest of an import", async () => {
    await loadTinyCompany(orgOf(A));
    await givePlan(orgOf(A), "pro");
    const importId = crypto.randomUUID();
    await withTestDb(async (c) => {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [orgOf(A)]);
      await c.query("INSERT INTO order_imports (org_id, import_id, created_by, total_rows) VALUES ($1, $2, $3, 100)", [orgOf(A), importId, userOf(A)]);
      await c.query("COMMIT");
    });
    const orders = () => withTestDb(async (c) => (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgOf(A)])).rows[0]!.n);
    const deliver = async (rowNo: number) => {
      const ack = vi.fn();
      const body = { tenant: { orgId: orgOf(A), userId: userOf(A), requestId: "test" }, importId, rows: [{ rowNo, cells: ["2026-01-01", "1", "SKU-001", "1", "400"] }] };
      const message = { id: String(rowNo), timestamp: new Date(), attempts: 1, body, ack, retry: vi.fn() };
      await handleQueue({ queue: "learn-mcp-step-20-order-imports", messages: [message], ackAll() {}, retryAll() {}, metadata: {} } as unknown as MessageBatch, env);
      expect(ack).toHaveBeenCalled();
    };
    const before = await orders();
    await deliver(1);
    expect(await orders()).toBe(before + 1);

    await givePlan(orgOf(A), "free");
    await deliver(2);
    expect(await orders()).toBe(before + 1);
    const status = (await callTool(1, "get_import_status", { import_id: importId }, asCaller(A.accessToken))).result?.structuredContent;
    expect(status).toMatchObject({ status: "refused", refusedReason: expect.stringContaining("The plan changed while the import was waiting") });
  });
});

describe("what a call costs", () => {
  it("grows with the work", () => {
    expect(unitsFor("list_orders", {})).toBe(1);
    expect(unitsFor("get_my_plan", {})).toBe(0);
    expect(unitsFor("start_sales_report", { year: 2026 })).toBe(60);
    expect(unitsFor("generate_sales_report", { from: "2026-01-01", to: "2026-03-31" })).toBe(15);
    expect(unitsFor("bulk_import_orders", { csv: "header\nrow" })).toBe(1);
    expect(unitsFor("bulk_import_orders", { csv: `header\n${"row\n".repeat(95)}` })).toBe(10);
    expect(monthsIn("2024-02-29", "2025-02-28")).toBe(12);
    expect(monthsIn("2026-05-05", "2026-05-05")).toBe(1);
    expect(importNotCovered({ name: "Free", importRowsMax: 50 } as Plan, 50)).toBeNull();
  });

  it("starts again with a new month, and never goes below zero", async () => {
    const december = Date.UTC(2026, 11, 31, 23, 59);
    expect(await usageOf(A).take(10, 10, december)).toEqual({ allowed: true, used: 10, resetsOn: "2027-01-01" });
    expect((await usageOf(A).take(1, 10, december)).allowed).toBe(false);
    expect((await usageOf(A).take(1, 10, december + 120_000)).used).toBe(1);
    await usageOf(A).giveBack(50, december + 120_000);
    expect((await usageOf(A).read(december + 120_000)).used).toBe(0);
  });
});
