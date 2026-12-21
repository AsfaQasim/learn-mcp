Live URL: PENDING (not deployed yet).

# Step 20 notes: billing and distribution

Status (21 December 2026): built, **not deployed**. The typecheck and the architecture check pass. In CI on commit c3f276a every test file passed except one check in `security.spec.ts`, which mistook Stripe's own API key header for the user's token; that check and two slow tests were corrected afterwards, and the next CI run on GitHub tests them. No Stripe account is connected yet, so no test purchase has been made.

## What this step adds

- **Three plans** in Neon (`db/migrations/0016_billing.sql`). A company without a row in `company_plans` is on Free.
- **A check on every tool call** (`src/guard.ts`): read the company's plan, work out what the call costs, take the units, then run the tool.
- **Usage counted per company** in a Durable Object (`src/usage.ts`), named `org:<orgId>` from the verified token.
- **Payment at Stripe, outside the chat**: `upgrade_plan` opens the page with a URL-mode elicitation, or gives a link to apps that cannot do that.
- **A webhook** (`/stripe/webhook`) that checks Stripe's signature and is the only code that changes a plan.
- **`get_my_plan`** with a plan card, and [DISTRIBUTION.md](DISTRIBUTION.md).

## How to run it

```bash
cd step-20-billing-and-distribution
npm install
# .dev.vars (from .dev.vars.example) and .env.neon (from .env.neon.example), both git-ignored
npm run neon:migrate -- dev        # migrations on the development branch
npm run neon:connector -- dev      # a password for the role the Worker uses
npm run typecheck
npm test                           # makes its own database on the development branch and drops it
npm run check:architecture         # the boundaries in ARCHITECTURE.md
npm run eval:retrieval             # the retrieval question set with the test embedder
npm run db:migrate:local           # the local sign-in database
npm run dev                        # the Worker on this computer, at /mcp
```

Production and staging, only with approval: `npm run neon:migrate -- prod --confirm-production` first, then `npm run deploy:staging`, the checks in [RELEASE.md](RELEASE.md), and `npm run deploy:production`.

## Plans

| | Free | Pro | Team |
| --- | --- | --- | --- |
| Price for a month | $0 | $19 | $79 |
| Units in a month | 300 | 5,000 | 25,000 |
| Longest report | 12 months | 24 months | 60 months |
| Orders in one import | 50 | 200 | 500 |

**What a unit is.** Most calls cost 1 unit. A sales report costs 5 for each month it covers, and an import 1 for every 10 orders. A plan that counted calls would charge the same for reading one page and for a report over five years.

**Why these limits.** The limits are on what costs money: work in Neon and in Workflows and Queues. Reading is cheap, so Free is enough for one person to see whether the product helps. The paid plans are sized for a team that uses it daily: 5,000 units is about 10 people with 20 questions on each working day, plus reports. The fixed cost of running the product for paying customers is Cloudflare's paid plan (from $5 a month) plus Neon's usage, so the first Pro customer roughly pays for the platform. These are estimates from the price pages and not measurements; check them against the two bills after the first month.

**The costs behind the limits** (both price pages read on 2026-12-16):

- **Cloudflare Workers Paid:** $5 a month for the account. It includes 10 million requests, 1 million Durable Object requests, 1 million queue operations and 500,000 Workflow steps. All 25,000 units of a Team plan together are far below each of these, so a company adds almost nothing.
- **Neon Launch:** no monthly minimum, $0.106 for each CU-hour and $0.35 for each GB of storage a month. Neon sleeps after 5 minutes without a query, so what counts is how long the database is awake. At the smallest size (0.25 CU), one hour awake costs $0.0265.

| Plan | Units | Hours awake that one company causes (estimate) | Neon compute | Price |
| --- | --- | --- | --- | --- |
| Free | 300 | at most 25, if every unit wakes the database for its 5 minutes | at most $0.66 | $0 |
| Pro | 5,000 | about 220, ten office hours on 22 days | about $5.83 | $19 |
| Team | 25,000 | at most 730, awake all month | at most $19.35 | $79 |

One Pro customer pays for its own use plus Cloudflare's $5 (about $11 of $19). If the database never slept, the platform would cost about $24.35 a month, which takes two Pro customers. All companies share the same awake hours, so each further company costs less. Storage comes on top: 1 GB holds far more than the 361 sample orders. A large report may need more than 0.25 CU for a few seconds.

## Choices

- **Units are taken before the work, and given back if the server failed.** Counting afterwards would let twenty calls at once pass the limit. A refused call costs at most 1 unit.
- **Plans in Neon, the counter in a Durable Object.** A plan changes a few times a year and belongs with the business records, under row-level security. A counter is written on every call and must be exact, which one object per company gives.
- **The plan is read on every call and never cached,** so a cancellation counts from the next call. It costs one more short query for each call.
- **Work that waits is checked again.** A report checks the plan when it starts, before it saves and before it publishes; an import checks it for each batch. A plan that was cancelled meanwhile stops them, with the reason recorded. Work that the Free plan covers too, such as a 12-month report, goes on: after a cancellation the company still has the Free plan, so it is not finishing on a plan it no longer has.
- **The company of a payment comes from our own record.** When the page is made, its session ID is saved with the company of the token. The webhook looks the company up there and never reads it from the event's metadata.
- **Old and repeated events.** Each event is recorded once, and an event older than the last one applied is ignored.
- **A large call asks first.** When one report would use 20 percent or more of the month, the confirmation says how many units it uses and how many are left.
- **No Stripe library.** The server needs three requests and one signature check, which are in `src/stripe.ts`. It refuses any key that is not a test key.

## Setting up Stripe (test mode, free)

1. Make a Stripe account and stay in test mode (a sandbox). No bank account is needed.
2. Copy the test secret key into `.dev.vars` as `STRIPE_SECRET_KEY`. Never into a chat.
3. `npm run stripe:setup` makes the two products and prices.
4. In Stripe's dashboard save the default settings of the **customer portal** once, with switching between the two plans allowed.
5. After the deploy, add a webhook endpoint `https://<worker>/stripe/webhook` with four events: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `customer.subscription.updated`, `customer.subscription.deleted`.
6. In your own terminal, set the secrets `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` on the Worker with `npx cf workers secrets update <NAME>`.
7. Buy a plan with the test card 4242 4242 4242 4242, any future date and any CVC.

## Commit order

The rules of the architecture check changed in this step (who may hold the Stripe key, and who may open a company's usage object). A rule and the code it governs must not change together, so `ARCHITECTURE.md` and `scripts/check-architecture.sh` are committed first, on their own.

## Tests

`test/billing.spec.ts` has the attacks: a person who is not an admin, a payment that names another company, a repeated, late or forged event, twenty calls at once at the limit, and a cancellation while a report or an import waits. It uses a fake Stripe, so it needs no key and no network.

Results: every test file passes in CI on GitHub (commit `20b494b`, 21 December 2026). On this PC one test in `security.spec.ts` failed each time because the connection to Neon dropped, a different test each time.

## Known limits

- If the server stops in the middle of a call, the units of that call stay taken.
- Every company's plan is kept in the shared database, also for a company with a database of its own, because Stripe's webhook arrives before the company is known. Migration 0016 still runs on every database, like all migrations, and its tables stay empty in the dedicated ones.
- Two admins who pay at the same moment can create two subscriptions. The later one counts, and the other must be cancelled in Stripe.

## To do by the learner

1. Set up Stripe as above, then deploy (see the one-time setup in [step 18's notes](../step-18-deploy-and-test/NOTES.md)).
2. In Claude and ChatGPT: reach a limit, upgrade in test mode, and look at `get_my_plan`. Save `claude.png` and `chatgpt.png` of the limit and of the plan afterwards.
3. Read the two drafts in DISTRIBUTION.md and change what you would not promise a customer.

## Reflection (to be written by the learner)

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
