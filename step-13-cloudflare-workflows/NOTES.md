Live URL: https://learn-mcp-step-13.asfaqasim-mcp2.workers.dev/mcp

# Step 13 notes: durable jobs with Cloudflare Workflows

Status (21 December 2026): redeployed with migration 0015, version `3d91d23d-e342-4af1-909a-413b9df75109`. Live smoke test: 33 of 33 checks pass; the demo-data and invited-member checks were not run this time (invitations need the email service, which is not set up yet). Client checks and the learner sections are pending.

## What this step adds

- **The `generate_sales_report` Workflow** (`src/report-workflow.ts`, class `SalesReportWorkflow`): reads a year of orders in pages, adds up totals by month, product and customer, saves the report in Neon, waits for an admin's approval, then publishes it to the company.
- **`start_sales_report`**: records the report, starts a run and returns its ID at once.
- **`get_report_status`**: the current step, orders read, any error and a short summary (months, top five products and customers).
- **`approve_report`** (admins only): sends the approval event to the run.
- Migration `0011_sales_reports.sql`: one row per report, under forced row-level security.

## How to run it

```bash
cd step-13-cloudflare-workflows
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

## The steps, and why each one is safe to repeat

Cloudflare saves each step's result, so a restart continues from the last saved step. A step can still run twice (it worked, but the Worker stopped before the result was saved).

| Step | Why repeating it is harmless |
| --- | --- |
| `read orders page N` (500 orders each) | It only reads. Pages are cut by order ID, so page N always covers the same range. The progress figure it writes never goes down |
| `compute totals` | Pure arithmetic over the saved pages, in whole paisa |
| `save report` | It locks the report row and looks at the status first. Already saved: it does nothing |
| `wait for approval` | Not a write. Nothing runs and nothing is billed while the run waits, up to 3 days |
| `publish` | Same check under a lock. Already published: it does nothing |

Database steps get four retries, 5 to 40 seconds apart. A run that still fails marks its report failed with a reason the user can read, and ends as `errored` so it shows up in `cf workflows instances list`.

## Design decisions

- **The engine knows where a run is; Neon holds what people read.** The report row carries the status and the content, so reading it is an ordinary query under row-level security.
- **A step saves subtotals, not orders**, so a run's saved state stays small (a step's result is limited to 1 MiB).
- **The approval names its approver**, so the publish step can check that person again.
- **An admin may approve their own report.** A company with one admin would otherwise never publish one.
- **Queue or Workflow?** Step 12's rows are independent of each other, which suits a queue. A report is one job with ordered steps, a long wait and a status, which suits a Workflow.

## Tenant isolation and authority at run time

The run carries the step 07 tenant envelope. Right before it saves, it reads the starter's current membership from D1. Right before it publishes, it reads the approver's current role and the starter's membership. If either right is gone, the run ends as refused with a clear reason. `TENANCY.md` lists every place.

## Resources (all dedicated to step 13, on the second free Cloudflare account)

- Worker `learn-mcp-step-13`, D1 `learn-mcp-step-13-auth`, KV `learn-mcp-step-13-cache`, queues `learn-mcp-step-13-order-imports` and `learn-mcp-step-13-order-imports-dlq`, Workflow `learn-mcp-step-13-generate-sales-report`.
- Neon branch `step-13` (from `step-12`) and two Hyperdrive configs, caching off: `learn-mcp-step-13-db` and `learn-mcp-step-13-enterprise-db`.

## Fixed after the first deploy (2026-12-15)

A later review found two bugs.

**One draft, one order.** Two `submit_draft` calls at the same moment, or a retry after the database saved the order but its answer was lost, could record the same draft as two orders.

- Each draft now has an ID made by the server. The order and a receipt (`draft_submissions`, migration 0015) are saved in one transaction, under the company's order lock. A repeated submit finds the receipt, names the order that already exists and saves nothing.
- The user's Durable Object lets one call at a time submit a draft, and blocks edits meanwhile. If that call never finishes, a retry can take over after 30 seconds. An older call that wakes up later finds that it lost its turn, and stops.
- When nobody can know whether an order was saved, the tool says so. It never says "nothing was saved" unless the database showed that.
- The migration number skips ahead because steps 12 to 16 already use the numbers in between.

**No pointless retries, and no wrong "refused".** The Workflow threw `NonRetryableError` inside the database transaction helper, which wrapped it, so a hopeless step was tried again. It is now thrown outside. The roles are checked inside the transaction, with the report's row locked, and only while the report still waits: a publish step that runs again after its work was saved finds the report published, even if the approver lost the admin role since.

Tests: TESTS_LINE

## Tests added or changed

- `test/reports.spec.ts` (new): the totals worked out by hand, identical for pages of 1, 2 and 500 orders; start, approve and publish through the tools; a step that fails twice and is retried; a step that runs out of tries; an approval that never comes; the approver **demoted**, and **removed**, between approval and publish; the starter removed while the report is built.
- `test/tenancy/reports-isolation.spec.ts` (new): another company's admin can neither read nor approve a report; a member sees a colleague's report only once it is published; a run with a crossed envelope finds nothing.
- The row-level security matrix, the tool list and the migration checks cover the new table and tools.

Results (2026-12-13, on `shared-dev`, one file at a time): the 8 new, changed and tenancy files, **82 tests, all passed**: reports, reports isolation, imports, imports isolation, tool list, migrations, row-level security and cross-tenant. One search test first failed because the network dropped its database connection ("Connection terminated unexpectedly"), and passed when its group was run again. The other test files cover code this step does not change. They passed in step 12 and were not run again here.

Live (`scripts/smoke-test.ts`, real sign-in, real Workflow): 71 of 71. The report of 332 orders had the same totals as `get_sales_summary`, another company's admin could not approve it, and it was published after the approval.

## How to watch a run, and how retries are tested

`npx cf workflows instances list --workflow-name learn-mcp-step-13-generate-sales-report` shows the runs, and `npx cf workflows instances get` with the same `--workflow-name` shows one run step by step, with each attempt. A retry cannot be forced on the live server without breaking its database, so the tests do it: `mockStepError` makes `read orders page 1` and `save report` fail twice, and the run must still publish the right totals.

## Prompts for the client checks (after deploy)

1. "Build our 2026 sales report." Expect `start_sales_report` and a report ID.
2. "Is the report ready?" Expect `get_report_status`: waiting for approval, with the totals.
3. As an admin: "It looks right. Approve it." Expect `approve_report`; asking again shows it as published.

## Product search on the live server (2026-12-13 audit)

The audit found that `npm run embed` had never been run on this step's production database. No product had an embedding, so the live `find_products` answered "nothing found" to everything, and the smoke test did not notice. It was then run for two companies, the demo company (`standard` policies) and a smoke-test company (`strict` policies): 3 documents and 25 product descriptions each. `npm run neon:seed-company` copies the product embeddings along with the demo data, so companies seeded from now on have them. To add the sample policies to your own company as well, run `npm run embed` for it.

The smoke test now has a check for this. It has not been run again on this step: the code is the same as in step 08, where the check passed live.

## Pending (learner)

Client checks in Claude and ChatGPT, the screenshots (`claude.png`, `chatgpt.png`), practice answers, the three-line Reflection, and the tag `step-13-done`.
