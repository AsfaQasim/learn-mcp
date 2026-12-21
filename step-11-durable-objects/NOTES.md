Live URL: https://learn-mcp-step-11.asfaqasim-mcp2.workers.dev/mcp

# Step 11 notes: per-user state with Durable Objects

Status (21 December 2026): redeployed with migration 0015, version `a62f44ea-0015-4291-8903-21d244fdb5bf`. Live smoke test: 33 of 33 checks pass; the demo-data and invited-member checks were not run this time (invitations need the email service, which is not set up yet). Client checks and the learner sections are pending.

## What this step adds

- **`UserState`, one Durable Object per signed-in user per company** (`src/user-state.ts`), named `org:<orgId>:user:<userId>` with the step 07 `tenantObjectName` helper, through `userStateOf(env.USER_STATE, ctx)`. It holds two things that must be strongly consistent for one user: a **draft order** and a **rate-limit log** of recent write calls. It uses its own SQLite storage (`exports.durableObject({ storage: "sqlite" })`, the only kind on Workers Free).
- **Four draft tools.** `add_to_draft` (adds products, sets the customer; quantities of the same SKU add up), `view_draft` (read-only), `clear_draft` (destructive, idempotent) and `submit_draft`, which records the order with the same `createOrder` transaction as `create_order` and clears the draft only after the order is committed.
- **A per-user rate limit**: at most 20 write-tool calls per user in any rolling minute, checked at the start of every write tool (`create_order`, `update_company_settings`, `invite_member`, `remove_member`, `add_policy_document`, `update_company_playbook`, `add_to_draft`, `clear_draft`, `submit_draft`). Over the limit, the tool returns a recoverable error that says how many seconds to wait. Reading tools are never limited.
- **A cleanup alarm**: each draft change sets the object's one alarm for 24 hours later; the alarm clears a draft left untouched that long and then sets no further alarm.

## How to run it

```bash
cd step-11-durable-objects
npm install
# .dev.vars (from .dev.vars.example) and .env.neon (from .env.neon.example), both git-ignored
npm run neon:migrate -- dev        # migrations on the development branch
npm run neon:connector -- dev      # a password for the role the Worker uses
npm run typecheck
npm test                           # makes its own database on the development branch and drops it
npm run eval:retrieval             # the retrieval question set with the test embedder
npm run db:migrate:local           # the local sign-in database
npm run dev                        # the Worker on this computer, at /mcp
```

Production, only with approval: `npm run neon:migrate -- prod --confirm-production` first, then `npm run deploy`, then `npm run smoke -- <url>`.

## Design decisions

- **The /mcp handler stays stateless.** `createMcpHandler` still builds a server per request. The Durable Object is not an MCP session (the old `McpAgent` pattern kept one object per session); it is per user, outlives any session or device, and is called over RPC only by the tools that need it.
- **Exact under concurrency.** Every `UserState` method uses the synchronous SQLite API and never awaits in the middle, so two calls for the same user cannot interleave. The rate-limit test fires 25 RPCs at once and gets exactly 20 allowed.
- **Rolling window, not a per-minute counter**, so a burst at second 59 cannot double up with one at second 61.
- **Fail closed.** If the object cannot be reached, write tools refuse ("nothing was changed") instead of skipping the limit.
- **The draft holds only checked data.** `add_to_draft` reads the customer and SKUs from Neon (as the connector, under RLS) before storing them, so an unknown or another company's ID is refused with the same "not found" message as `create_order`.
- **Submitting is safe to retry.** The draft is cleared only if it is still the one that was saved (`clearSavedDraft`, by draft ID and version), and each draft becomes at most one order (see the fix below). If saving fails, the draft is kept.
- **Cost.** An idle object is evicted from memory and costs nothing; its storage stays. There is at most one alarm per object, and only while a draft exists (the write log holds at most 20 rows and is pruned on every check), so the free plan's request allowance is not spent on timers.

## Tenant isolation

- The object name comes only from the verified company and user IDs; no tool takes an ID, and `tenantObjectName` refuses an ID containing `:`.
- Tested (`test/tenancy/user-state-isolation.spec.ts`): the same user ID in two companies gets two objects with separate drafts and separate rate limits; one real user who belongs to two companies has a separate draft in each; another company's admin never sees it; clearing or submitting in one company never touches the other, and the submitted order lands only in the caller's company.
- `add_to_draft` and `submit_draft` are in the RLS data matrix catalog; `view_draft` and `clear_draft` touch only the Durable Object.

## Resources (all dedicated to step 11)

- Worker `learn-mcp-step-11`, Durable Object class `UserState` (binding `USER_STATE`, declared under `exports` in `cloudflare.config.ts`).
- **A second free Cloudflare account, from this step on.** Workers Free allows 10 Hyperdrive configs per account ([Hyperdrive limits](https://developers.cloudflare.com/hyperdrive/platform/limits/)), and steps 06 to 10 use 9 of them. Step 11 needs its own two, so, following [Costs and cleanup](../docs/costs-and-cleanup.md#the-d1-database-limit) (a second free account, with a second `cf` sign-in profile bound to this folder), step 11 deploys on a second free account. Steps 01 to 10 stay live on the first account, no configuration was deleted, and nothing is shared with step 10.
- D1 `learn-mcp-step-11-auth` and KV `learn-mcp-step-11-cache`, both on the second account, with both auth migrations applied. (A first D1 and KV were made on the first account before the limit was found; they are unused and are to be deleted by hand in the dashboard.)
- Fresh `.dev.vars` with a newly generated `BETTER_AUTH_SECRET`.
- Neon: branch `step-11` in `learn-mcp-2`, made from `step-10`. Step 11 adds no Neon migration: 0001 to 0009 were verified on the branch.
- Hyperdrive `learn-mcp-step-11-db` and `learn-mcp-step-11-enterprise-db` on the second account, query caching off.

## Fixed after the first deploy (2026-12-15)

A later review found a bug.

**One draft, one order.** Two `submit_draft` calls at the same moment, or a retry after the database saved the order but its answer was lost, could record the same draft as two orders.

- Each draft now has an ID made by the server. The order and a receipt (`draft_submissions`, migration 0015) are saved in one transaction, under the company's order lock. A repeated submit finds the receipt, names the order that already exists and saves nothing.
- The user's Durable Object lets one call at a time submit a draft, and blocks edits meanwhile. If that call never finishes, a retry can take over after 30 seconds. An older call that wakes up later finds that it lost its turn, and stops.
- When nobody can know whether an order was saved, the tool says so. It never says "nothing was saved" unless the database showed that.
- The migration number skips ahead because steps 12 to 16 already use the numbers in between.

Tests: TESTS_LINE

## Tests added or changed

- `test/user-state.spec.ts` (new): the rate limit under 25 simultaneous calls and its rolling window; all-or-nothing adds and quantity merging; version-checked clearing; the alarm keeping a fresh draft and clearing a 24-hour-old one; object naming; the draft tools end to end against real Postgres (order SO-4 with today's prices, draft cleared, second submit refused); unknown customer and SKU refusals; the 21st write call in a minute refused while reads still work.
- `test/tenancy/user-state-isolation.spec.ts` (new): see Tenant isolation.
- `test/discovery.spec.ts`: the four new tools and their annotations.
- `test/catalog.ts`: the draft tools' reads in the RLS data matrix.

Results (2026-12-12, on `shared-dev` in learn-mcp-2, `--no-file-parallelism`, with the cf and Vite setup being deployed): 13 files, **171/173 passed** in 42 minutes. Neither failure was an assertion about the code:

- `rls.spec.ts`, PLANTED BUG 2: timed out at 300 s. The matrix opens about 50 connections one after the other, and Neon was slow to reach that day (the other matrix tests took 219 s and 259 s). Its timeout is now 600 s, assertions unchanged.
- `skills.spec.ts`, "the shared skill holds no company's data": Neon dropped the connection (`Connection terminated unexpectedly`).

Rerun of those two tests alone: 2/2 passed. So every one of the 173 tests has passed with the code being deployed.

Live smoke test (`node scripts/smoke-test.ts https://learn-mcp-step-11.asfaqasim-mcp2.workers.dev --seed prod --confirm-production`), 2026-12-12: **60/60 PASS**. It covers OAuth discovery and sign-in, the 21 tools, the 3 widgets, both skills, real bge-m3 search, the seeded sales answers, cross-company refusals and role changes. New for this step: a draft built over two calls (SKU-003 x 3, SKU-001 x 1), submitted as order SO-10363 and cleared; a second submit records nothing; a user of another company, and a second user in the same company, each see their own empty draft.

## Prompts for the client checks (after deploy)

1. "Start a draft order for customer 3: 10 of SKU-001." Then in a new message: "Add 5 of SKU-004 and 2 more of SKU-001." Then: "What's in my draft?" Expect `add_to_draft` twice and `view_draft` showing SKU-001 x 12 and SKU-004 x 5.
2. "Submit my draft." Expect a confirmation, then `submit_draft` with a new order number, and `view_draft` afterwards showing no draft.
3. Rate limit: "Call clear_draft 25 times in a row, one call per step, and tell me what happens on each." Expect the 21st call (or so, if the client paces its calls) to return "Rate limit reached ... Try clear_draft again in N seconds".

## From Wrangler to the Cloudflare CLI

Step 11 is the first step here on `cf` 1.1 and Cloudflare's Vite plugin. `cloudflare.config.ts` replaced `wrangler.jsonc`, types come from `cf workers types` into `.cloudflare/types`, and Wrangler is no longer a dependency. `cf` needs Node.js 24.22 or later. The config pins the account ID, so a command run with the wrong sign-in fails instead of deploying to the first account. `BETTER_AUTH_SECRET` was uploaded with the first version (`cf deploy --secrets-file`), so no request ever ran without it (the problem step 10 had).

## Product search on the live server (2026-12-13 audit)

The audit found that `npm run embed` had never been run on this step's production database. No product had an embedding, so the live `find_products` answered "nothing found" to everything, and the smoke test did not notice. It was then run for two companies, the demo company (`standard` policies) and a smoke-test company (`strict` policies): 3 documents and 25 product descriptions each. `npm run neon:seed-company` copies the product embeddings along with the demo data, so companies seeded from now on have them. To add the sample policies to your own company as well, run `npm run embed` for it.

The smoke test now has a check for this. It has not been run again on this step: the code is the same as in step 08, where the check passed live.

## Pending (learner)

Client checks in Claude and ChatGPT with the prompts above, the screenshots (`claude.png`, `chatgpt.png`), practice answers, the three-line Reflection, and the tag `step-11-done`.
