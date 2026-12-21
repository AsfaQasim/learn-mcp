import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

/**
 * Everything this server says to Stripe and hears from it (step 20).
 *
 * Plain HTTPS calls, because only three are needed. TEST MODE ONLY, on purpose and in two places:
 * a key that is not a test key is refused before it is used, and so is an event from live mode.
 *
 * Card details never come near this server. The customer types them on Stripe's own page.
 */

const API = "https://api.stripe.com/v1";
const TIMEOUT_MS = 10_000;

/** Safe to log: Stripe's error code, never its message or our key. */
export class StripeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StripeError";
  }
}

export interface StripeClient {
  /** A Checkout page for one plan: Stripe's ID of it, and its address. */
  checkout(lookupKey: string, returnTo: { success: string; cancel: string }): Promise<{ id: string; url: string }>;
  /** Stripe's own page where a customer changes or cancels the subscription they have. */
  portal(customerId: string, returnUrl: string): Promise<{ id: string; url: string }>;
}

const Page = z.object({ id: z.string(), url: z.url({ protocol: /^https$/, hostname: /(^|\.)stripe\.com$/ }) });
const Prices = z.object({ data: z.array(z.object({ id: z.string() })) });
const Failure = z.object({ error: z.object({ code: z.string().max(60) }) });

export function stripeClient(secretKey: string, send: typeof fetch = (...args) => fetch(...args)): StripeClient {
  const call = async (method: "GET" | "POST", path: string, params: Record<string, string>): Promise<unknown> => {
    if (!/^(sk|rk)_test_/.test(secretKey)) throw new StripeError("this server only works with a Stripe test key");
    const form = new URLSearchParams(params).toString();
    const response = await send(method === "GET" ? `${API}${path}?${form}` : `${API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${secretKey}`,
        "stripe-version": "2025-03-31.basil",
        ...(method === "POST" ? { "content-type": "application/x-www-form-urlencoded" } : {}),
      },
      ...(method === "POST" ? { body: form } : {}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const reply: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const failure = Failure.safeParse(reply);
      throw new StripeError(`Stripe answered ${response.status}${failure.success ? ` (${failure.data.error.code})` : ""} for ${path}`);
    }
    return reply;
  };
  return {
    async checkout(lookupKey, { success, cancel }) {
      const prices = Prices.parse(await call("GET", "/prices", { "lookup_keys[]": lookupKey, active: "true", limit: "1" }));
      const price = prices.data[0];
      if (!price) throw new StripeError(`no active price with the lookup key ${lookupKey}: run npm run stripe:setup`);
      return Page.parse(
        await call("POST", "/checkout/sessions", {
          mode: "subscription",
          "line_items[0][price]": price.id,
          "line_items[0][quantity]": "1",
          success_url: success,
          cancel_url: cancel,
        }),
      );
    },
    async portal(customerId, returnUrl) {
      return Page.parse(await call("POST", "/billing_portal/sessions", { customer: customerId, return_url: returnUrl }));
    },
  };
}

// ---------------------------------------------------------------- the webhook

/** Stripe's own libraries accept a signature for five minutes; an older one may be a replay. */
const TOLERANCE_SECONDS = 300;

/**
 * Did Stripe send exactly these bytes, just now? The header looks like t=1700000000,v1=<hex>,
 * with several v1 while a secret is being replaced. Must run on the raw body, before parsing.
 */
export function signatureIsValid(secret: string, header: string | null, rawBody: string, nowMs: number = Date.now()): boolean {
  const parts = (header ?? "").split(",").map((p) => p.trim().split("="));
  const time = parts.find(([k]) => k === "t")?.[1] ?? "";
  if (!/^\d{1,12}$/.test(time) || Math.abs(nowMs / 1000 - Number(time)) > TOLERANCE_SECONDS) return false;
  const expected = createHmac("sha256", secret).update(`${time}.${rawBody}`).digest();
  return parts
    .filter(([k, v]) => k === "v1" && /^[0-9a-f]{64}$/.test(v ?? ""))
    .some(([, v]) => timingSafeEqual(Buffer.from(v!, "hex"), expected));
}

const Id = z.string().min(1).max(255);
const Envelope = z.object({ id: Id, created: z.number().int().positive(), livemode: z.boolean(), type: z.string().max(100), data: z.object({ object: z.unknown() }) });
const Session = z.object({ id: Id, subscription: Id.nullish(), customer: Id.nullish(), payment_status: z.string() });
const Subscription = z.object({
  id: Id,
  status: z.string(),
  items: z.object({ data: z.array(z.object({ price: z.object({ lookup_key: z.string().nullish() }) })).min(1) }),
});

/** The few facts this server uses. Metadata is not among them, so no code can come to trust it. */
export type BillingEvent = { id: string; type: string; at: Date } & (
  | { kind: "checkout"; sessionId: string; subscriptionId: string | null; customerId: string | null; paid: boolean }
  | { kind: "subscription"; subscriptionId: string; status: string; lookupKey: string | null }
  | { kind: "other" }
);

/** Reads a verified event, or throws when it is not one this server may act on. */
export function readEvent(rawBody: string): BillingEvent {
  const event = Envelope.parse(JSON.parse(rawBody));
  if (event.livemode) throw new StripeError("an event from live mode");
  const base = { id: event.id, type: event.type, at: new Date(event.created * 1000) };
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded": {
      const s = Session.parse(event.data.object);
      return { ...base, kind: "checkout", sessionId: s.id, subscriptionId: s.subscription ?? null, customerId: s.customer ?? null, paid: s.payment_status !== "unpaid" };
    }
    case "customer.subscription.updated":
    case "customer.subscription.deleted": {
      const s = Subscription.parse(event.data.object);
      const status = event.type === "customer.subscription.deleted" ? "canceled" : s.status;
      return { ...base, kind: "subscription", subscriptionId: s.id, status, lookupKey: s.items.data[0]!.price.lookup_key ?? null };
    }
    default:
      return { ...base, kind: "other" };
  }
}
