import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Query } from "./db";
import { currentRole } from "./identity";
import { readCompanyPlan } from "./plans";
import { readEvent, signatureIsValid, StripeError, type BillingEvent, type StripeClient } from "./stripe";
import { billingData, companyOfPayment, type TenantContext, type TenantEnv } from "./tenant";

/**
 * Buying a plan, and hearing that it was paid (step 20).
 *
 *   1. paymentPage()    an admin asks. The server creates the Checkout session for the company of
 *                       the verified token, and writes down which company the session is for.
 *   2. the customer pays on Stripe's page. Nothing changes here yet, whatever the browser,
 *      the chat or the model says.
 *   3. handleWebhook()  Stripe says so, signed. The company comes from the record of step 1, and
 *                       only now does the plan change.
 */

export interface BillingEnv extends TenantEnv {
  AUTH_DB: D1Database;
}
type Who = Pick<TenantContext, "orgId" | "userId">;

/** A refusal with words for the user. */
export class NotAllowed extends Error {}

const RECORD_SESSION_SQL = "INSERT INTO checkout_sessions (org_id, session_id, plan_id, created_by) VALUES ($1, $2, $3, $4)";

/** A page on stripe.com where this company can buy the plan or, when it pays already, change it. */
export async function paymentPage(env: BillingEnv, stripe: StripeClient, who: Who, planId: string, baseUrl: string): Promise<string> {
  // Asked again here, because a link from the chat can be opened long after it was made.
  if ((await currentRole(env.AUTH_DB, who.orgId, who.userId)) !== "admin") throw new NotAllowed("Only an owner or admin of the company can change its plan.");
  const data = billingData(env, who);
  const { current, lookupKey } = await data.run("checkout_start", "read", async (query) => ({
    current: await readCompanyPlan(query, who.orgId),
    lookupKey: (await query<{ key: string | null }>("SELECT stripe_lookup_key AS key FROM plans WHERE plan_id = $1", [planId]))[0]?.key,
  }));
  if (!lookupKey) throw new NotAllowed("There is no such paid plan.");
  // A second checkout would mean a second subscription, and paying twice.
  if (current.subscriptionId && current.customerId) return (await stripe.portal(current.customerId, `${baseUrl}/billing/done`)).url;

  const page = await stripe.checkout(lookupKey, { success: `${baseUrl}/billing/done`, cancel: `${baseUrl}/billing/cancelled` });
  // Before anybody sees the address: a payment without this record could not be matched.
  await data.run("checkout_record", "write", (query) => query(RECORD_SESSION_SQL, [who.orgId, page.id, planId, who.userId]));
  return page.url;
}

// ------------------------------------------------------------ the upgrade link

const LINK_TTL_MS = 60 * 60 * 1000;
const LinkSchema = z.object({ orgId: z.string(), userId: z.string(), plan: z.string(), expires: z.number() });

const seal = (key: string, text: string) => createHmac("sha256", key).update(`upgrade-link:${text}`).digest();

/**
 * The link in "you reached your limit". It is sealed, names the admin it was made for, and works
 * for an hour. Making it costs nothing: Stripe is asked only when somebody opens it.
 */
export function upgradeLink(key: string, baseUrl: string, who: Who, plan: string, now: number = Date.now()): string {
  const text = Buffer.from(JSON.stringify({ orgId: who.orgId, userId: who.userId, plan, expires: now + LINK_TTL_MS })).toString("base64url");
  return `${baseUrl}/upgrade?t=${text}.${seal(key, text).toString("base64url")}`;
}

export function readUpgradeLink(key: string, token: string, now: number = Date.now()): z.infer<typeof LinkSchema> | null {
  const [text = "", mac = ""] = token.split(".");
  const given = Buffer.from(mac, "base64url");
  const expected = seal(key, text);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const link = LinkSchema.safeParse(JSON.parse(Buffer.from(text, "base64url").toString("utf8")));
  return link.success && link.data.expires > now ? link.data : null;
}

// ---------------------------------------------------------------- the webhook

/** Statuses in which the company keeps its plan. past_due: Stripe is still trying the card. */
const PAID = ["active", "trialing", "past_due"];

export type Applied = "applied" | "duplicate" | "older" | "not_paid" | "other_subscription" | "not_started";

const LOCK_PLAN_SQL = "SELECT subscription_id, last_event_at FROM company_plans WHERE org_id = $1 FOR UPDATE";
const RECEIPT_SQL = "INSERT INTO billing_events (org_id, event_id, type, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING event_id";
const LINK_SUBSCRIPTION_SQL = "UPDATE checkout_sessions SET subscription_id = $3 WHERE org_id = $1 AND session_id = $2 RETURNING plan_id";
const CHANGE_PLAN_SQL = `
  UPDATE company_plans SET plan_id = $2, subscription_id = $3, customer_id = coalesce($4, customer_id), last_event_at = $5, updated_at = now()
  WHERE org_id = $1`;

/** Applies one verified event to one company, in one transaction: all of it, or nothing. */
export async function applyEvent(query: Query, orgId: string, event: Exclude<BillingEvent, { kind: "other" }>): Promise<Applied> {
  const at = event.at.toISOString();
  await query("INSERT INTO company_plans (org_id) VALUES ($1) ON CONFLICT DO NOTHING", [orgId]);
  // Two events of one company take turns from here on.
  const [current] = await query<{ subscription_id: string | null; last_event_at: Date | null }>(LOCK_PLAN_SQL, [orgId]);
  if ((await query(RECEIPT_SQL, [orgId, event.id, event.type, at])).length === 0) return "duplicate";
  const older = !!current?.last_event_at && event.at.getTime() < new Date(current.last_event_at).getTime();

  if (event.kind === "checkout") {
    if (!event.paid || !event.subscriptionId) return "not_paid";
    // Written down even for an older event: later events name only the subscription.
    const [session] = await query<{ plan_id: string }>(LINK_SUBSCRIPTION_SQL, [orgId, event.sessionId, event.subscriptionId]);
    if (!session) throw new Error("the checkout session is not recorded for this company");
    if (older) return "older";
    await query(CHANGE_PLAN_SQL, [orgId, session.plan_id, event.subscriptionId, event.customerId, at]);
    return "applied";
  }

  if (older) return "older";
  // An old subscription that ends must not take away the plan of a newer one.
  if (current?.subscription_id !== event.subscriptionId) return "other_subscription";
  if (event.status === "incomplete") return "not_started";
  const [plan] = PAID.includes(event.status) ? await query<{ plan_id: string }>("SELECT plan_id FROM plans WHERE stripe_lookup_key = $1", [event.lookupKey]) : [];
  await query(CHANGE_PLAN_SQL, [orgId, plan?.plan_id ?? "free", plan ? event.subscriptionId : null, null, at]);
  return "applied";
}

const answer = (status: number, text: string) => new Response(`${text}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

/**
 * POST /stripe/webhook. After any answer but 2xx, Stripe sends the event again later (for up to
 * three days). So 2xx means "done, or nothing to do", and whatever may pass on its own is an error.
 */
export async function handleWebhook(request: Request, env: BillingEnv, webhookSecret: string): Promise<Response> {
  const body = await request.text();
  if (!signatureIsValid(webhookSecret, request.headers.get("stripe-signature"), body)) {
    console.warn(JSON.stringify({ event: "billing_webhook_refused", reason: "signature" }));
    return answer(400, "Invalid signature");
  }
  let event: BillingEvent;
  try {
    event = readEvent(body);
  } catch (error) {
    console.error(JSON.stringify({ event: "billing_webhook_refused", reason: error instanceof StripeError ? error.message : "unexpected shape" }));
    return answer(400, "Not an event this server accepts");
  }
  if (event.kind === "other") return answer(200, "Ignored");
  const known = event;
  const log = (outcome: string, orgId?: string) => console.log(JSON.stringify({ event: "billing_event", eventId: known.id, type: known.type, outcome, ...(orgId ? { orgId } : {}) }));

  try {
    const orgId = await companyOfPayment(env, known.kind === "checkout" ? known.sessionId : known.subscriptionId);
    if (!orgId) {
      // Our price, but the checkout it came from is not processed yet: events arrive in any order.
      const ours = known.kind === "subscription" && (known.lookupKey?.startsWith("stockroom_") ?? false);
      log(ours ? "unknown_yet" : "not_ours");
      // Anything else belongs to another product on the same Stripe account.
      return ours ? answer(409, "This subscription is not known yet, send the event again") : answer(200, "Ignored");
    }
    const outcome = await billingData(env, { orgId }).run("billing_event", "write", (query) => applyEvent(query, orgId, known));
    log(outcome, orgId);
    return answer(200, outcome);
  } catch (error) {
    console.error(JSON.stringify({ event: "billing_event_failed", eventId: known.id, message: error instanceof Error ? error.name : "unknown" }));
    return answer(500, "Try again later");
  }
}
