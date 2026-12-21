Live URL: https://learn-mcp-step-14.asfaqasim-mcp2.workers.dev/mcp

# Step 14 notes: long-running work with MCP Tasks

Status (21 December 2026): redeployed with migration 0015, version `7e76ab49-2f62-4944-ba32-0b11e9a5299b`. Live smoke test: 33 of 33 checks pass; the demo-data and invited-member checks were not run this time (invitations need the email service, which is not set up yet). Client checks and the learner sections are pending.

## What this step adds

- **`generate_sales_report`** (from, to): the step 13 Workflow as an MCP task. A client that declares the `io.modelcontextprotocol/tasks` extension gets a task handle at once. Any window up to 5 years.
- **`tasks/get`, `tasks/update`, `tasks/cancel`** (`src/tasks.ts`): the extension's three methods. The server announces the extension in `server/discover`.
- **A question before a large report.** Over more than a year, the task moves to `input_required` with an elicitation form that states the number of orders. The Workflow waits (`step.waitForEvent`, up to a day) and reads nothing until the answer arrives.
- **The `TaskStatus` widget** (`ui://stockroom/task-status.html`): real progress, then the report.
- Migration `0012_report_tasks.sql`: the statuses `waiting_confirmation` and `cancelled`, and the expected size.

## How to run it

```bash
cd step-14-tasks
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

## One ID for three things

The task ID is the report's ID and the Workflow instance's ID. No copy of the Worker keeps a list of tasks: `tasks/get` reads the report's row in Neon, so every copy gives the same answer.

| Report status | Task status |
| --- | --- |
| `running` | `working`, with the step and the orders read so far |
| `waiting_confirmation` | `input_required`, with the form |
| `waiting_approval`, `published`, `refused` | `completed`, with the report as the result |
| `failed` | `failed`, with a reason |
| `cancelled` | `cancelled`, with a reason |

The task was to **build** the report, so it is complete when the report is saved. Publishing it is a separate decision for an admin (`approve_report`), which may take days.

## Design decisions

- **The server sends a handle only to a client that asked for tasks on that request.** The spec requires it. Every other client gets an ordinary result, and `start_sales_report` and `get_report_status` work exactly as in step 13.
- **`generate_sales_report` has no output schema.** It returns a task handle to some clients and a tool result to others, so a declared shape would be wrong for one of them.
- **A model cannot confirm for the person.** Where the app can show the form, the `confirmed` argument is ignored and the form is used. Only an app without tasks or forms falls back to two calls: the first one starts nothing and states the size.
- **Cancel writes the row first, then terminates the run.** If the run is between two steps, its save step sees the status and stops as well.
- **A failed run is a `failed` task.** The spec keeps `failed` for protocol errors, so the task carries a JSON-RPC error with a reason the model can pass on.

## Tenant isolation and authority at run time

- Every `tasks/*` call looks the report up in the caller's company and checks that the caller started it. Another company's task, a colleague's task and a made-up ID get the same `-32602 Unknown task`.
- When the answer to the form reaches the run, the run checks that it came from the starter and reads their current membership from D1. A person removed while the task waited gets a cancelled task with a reason, and no order is read. `TENANCY.md` lists every place.

## Client support

This step's README (November 2026) says Tasks is generally available in Claude and Claude Code for Pro, Max and Ultra plans, and still rolling out to Team and Enterprise. Check the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) on the day you test and write here what each app did. In an app without Tasks, use the fallback prompts below.

## Resources (all dedicated to step 14, on the second free Cloudflare account)

- Worker `learn-mcp-step-14`, D1 `learn-mcp-step-14-auth`, KV `learn-mcp-step-14-tenant-cache`, queues `learn-mcp-step-14-order-imports` and `learn-mcp-step-14-order-imports-dlq`, Workflow `learn-mcp-step-14-generate-sales-report`.
- Neon branch `step-14` (from `step-13`) and two Hyperdrive configs, caching off: `learn-mcp-step-14-db` and `learn-mcp-step-14-enterprise-db`.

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

- `test/tasks.spec.ts` (new): handle then result; a failed run; a client without the extension; the size question with a yes, a no, an unticked box and no answer; **the user removed while the task waits**; cancel terminates the run; a finished report cannot be cancelled; the fallback for other clients.
- `test/tenancy/tasks-isolation.spec.ts` (new): `tasks/get`, `tasks/update` and `tasks/cancel` refuse another company's task and a colleague's task, and leave their runs untouched.
- The tool list, widget, migration and row-level security checks cover the new tool, widget and query.

Results (2026-12-13, on `shared-dev`, one file at a time): the 9 new, changed and tenancy files, **102 tests, all passed** in the end. The first run had 9 failures:

- **One real bug, found by the new tests.** `tasks/update` refused every answer, because the SDK takes `inputResponses` out of the request's params and hands it over in the request context. The server now reads it there.
- Two expectations were wrong for the local test engine, which reports a waiting run as `running` (Cloudflare says `waiting`), and one counted 11 migrations instead of 12.
- One test lost its database connection and passed when it was run again.

The other test files cover code this step does not change. They passed in step 12 and were not run again here.

Live (`scripts/smoke-test.ts`, real sign-in, real Workflow): 77 of 78 in the full run. The last one expected three widgets and the server has four. With the count corrected, that check passed in a second, shorter run.

## Test plan for Claude and ChatGPT (after deploy)

1. **Start:** "Build a sales report for 2026." In an app with tasks: progress, then the report.
2. **Confirm:** "Build a sales report from June 2025 to December 2026." Expect a question that names the number of orders. Say yes.
3. **Cancel:** ask for the same report, then cancel the task before you answer the question.
4. **Fallback (an app without tasks):** "Start the 2026 sales report", then "Is my report ready?"

## Product search on the live server (2026-12-13 audit)

The audit found that `npm run embed` had never been run on this step's production database. No product had an embedding, so the live `find_products` answered "nothing found" to everything, and the smoke test did not notice. It was then run for two companies, the demo company (`standard` policies) and a smoke-test company (`strict` policies): 3 documents and 25 product descriptions each. `npm run neon:seed-company` copies the product embeddings along with the demo data, so companies seeded from now on have them. To add the sample policies to your own company as well, run `npm run embed` for it.

The live smoke test now checks this, and passed 79/79 on 2026-12-13.

## Reflection (to be written by the learner)

1. What I learned:
2. What was hard and how I got past it:
3. What I will learn next on my own:
