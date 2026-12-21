/**
 * Creates the two paid plans in Stripe, in TEST MODE, and prints what exists (step 20):
 *
 *   npm run stripe:setup
 *
 * Safe to run again: a price that already exists (found by its lookup key) is left alone. The
 * key comes from the git-ignored .dev.vars and is never printed. The amounts must match the
 * `plans` table (db/migrations/0016_billing.sql).
 */
const key = process.env.STRIPE_SECRET_KEY ?? "";
if (!/^(sk|rk)_test_/.test(key)) {
  console.error("STRIPE_SECRET_KEY in .dev.vars must be a TEST key (it starts with sk_test_).");
  process.exit(2);
}
const PLANS = [
  { lookupKey: "stockroom_pro_monthly", name: "Stockroom Pro", cents: 1900 },
  { lookupKey: "stockroom_team_monthly", name: "Stockroom Team", cents: 7900 },
];

async function stripe(method: "GET" | "POST", path: string, params: Record<string, string>): Promise<Record<string, unknown>> {
  const form = new URLSearchParams(params).toString();
  const response = await fetch(`https://api.stripe.com/v1${path}${method === "GET" ? `?${form}` : ""}`, {
    method,
    headers: { authorization: `Bearer ${key}`, ...(method === "POST" ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
    ...(method === "POST" ? { body: form } : {}),
  });
  const reply = (await response.json()) as Record<string, unknown> & { error?: { code?: string; type?: string } };
  if (!response.ok) throw new Error(`Stripe answered ${response.status} (${reply.error?.code ?? reply.error?.type ?? "unknown"}) for ${path}`);
  return reply;
}

for (const plan of PLANS) {
  const found = (await stripe("GET", "/prices", { "lookup_keys[]": plan.lookupKey, active: "true" })) as { data?: { unit_amount?: number }[] };
  const price = found.data?.[0];
  if (price) {
    const same = price.unit_amount === plan.cents;
    console.log(`${same ? "ok     " : "WRONG  "} ${plan.lookupKey}: exists at ${(price.unit_amount ?? 0) / 100} USD${same ? "" : `, expected ${plan.cents / 100}`}`);
    if (!same) process.exitCode = 1;
    continue;
  }
  await stripe("POST", "/prices", {
    currency: "usd",
    unit_amount: String(plan.cents),
    "recurring[interval]": "month",
    lookup_key: plan.lookupKey,
    "product_data[name]": plan.name,
  });
  console.log(`created ${plan.lookupKey}: ${plan.cents / 100} USD a month`);
}

// A module, so it can await at the top level.
export {};
