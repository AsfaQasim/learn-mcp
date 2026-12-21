Live URL: https://learn-mcp-step-12.asfaqasim-mcp2.workers.dev/mcp

# Step 12 notes: background work with Queues

Status (21 December 2026): redeployed with migration 0015, version `3109ef7c-ca9c-44a1-ad5b-7ff39b770b45`. Live smoke test: 33 of 33 checks pass; the demo-data and invited-member checks were not run this time (invitations need the email service, which is not set up yet). Client checks and the learner sections are pending.

## What this step adds

- **`bulk_import_orders`** (admins only): takes CSV text, checks the header and the size, records an import in Neon, sends the rows to a queue in batches of 50 and returns the import ID at once.
- **`get_import_status`**: rows done, failed and waiting, whether the import is finished, and the failures grouped by reason (ten groups at most, with the first ten row numbers of each). Only for the user who started the import.
- **A queue consumer** in the same Worker (`src/queue.ts`), and **a consumer for the dead-letter queue**.
- Migration `0010_order_imports.sql`: `order_imports` (one row per import) and `order_import_rows` (one row per CSV row dealt with), both under forced row-level security.

CSV format: `order_date,customer_id,sku,quantity,unit_price`. One row is one order with one product. Limits: 500 rows and 40,000 characters, because the text travels through the model's context. `samples/orders-with-errors.csv` has 24 rows, 4 of them bad on purpose. Larger files need another way in (see the next section).

## How to run it

```bash
cd step-12-queues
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

## How `bulk_import_orders` would change with file uploads

MCP's [File Uploads extension](https://github.com/modelcontextprotocol/experimental-ext-file-uploads) is an experimental draft (November 2026) and is not used here. Once clients support it:

1. The tool would return an upload target instead of taking `csv` text: a pre-signed URL that works once, for a few minutes, with a size limit.
2. The client would send the file straight to Cloudflare R2, under a key built by the tenant helper from the verified token (`org:<orgId>:import:<importId>`), so the bytes never pass through the model.
3. The queue consumer would read the object, check the header and the size again (an upload is untrusted input too), and split it into batches. Everything after that stays the same: the envelope, the membership check before each batch, the primary key that makes retries safe, and `get_import_status`.
4. The object would be deleted when the import ends, and a lifecycle rule would remove uploads that nobody used.

The text input and its limits would stay as the fallback for clients without uploads.

## Design decisions

- **At least once, so idempotent.** Queues may deliver a message twice. The primary key of `order_import_rows` is company, import ID and row number, and a batch's orders and row outcomes commit in one transaction, under a lock on the import. A repeated message finds its rows recorded and adds nothing.
- **What is retried.** Only what can pass on its own: the databases (10, 20, then 40 seconds apart). A malformed message, a bad row or a lost right is not retried, because the same input gives the same answer.
- **One message at a time.** Each message is acknowledged or retried by itself, so one failure never redelivers the other batches.
- **The dead-letter consumer lets every import finish.** After the last try, a message's rows are marked failed with a reason, and the import can still reach "finished".
- **The file's date and price are kept.** An import is history, so unlike `create_order` it does not use today's date and list price.
- **A failure reason never repeats a cell's text**, so nothing in a file can put instructions into a tool result.
- **Same file twice = orders twice.** Each call is a new import. The tool's description tells the model to confirm first.

Queue settings (`cloudflare.config.ts`): up to 5 messages per call or 2 seconds of waiting, 3 retries, at most 2 consumers at once, then the dead-letter queue. The step number is in the queue names, because a queue has one consumer and later steps copy this config.

## Tenant isolation and authority at run time

A queue message has no token. It carries the step 07 tenant envelope (`orgId`, `userId`, `requestId`), built only from the verified token, and the consumer checks everything again:

1. It reads the starter's **current** membership and role from D1 right before each batch is written. Removed or demoted: the import is marked refused with a reason, and nothing more is written. Batches saved earlier stay.
2. It writes through the tenant router, so a dedicated company's rows go to its own database and row-level security applies.
3. The import must belong to the envelope's company **and** user. Otherwise the message is dropped.

Every place is listed in `TENANCY.md`.

## Resources (all dedicated to step 12, on the second free Cloudflare account)

- Worker `learn-mcp-step-12`, D1 `learn-mcp-step-12-auth`, KV `learn-mcp-step-12-cache`.
- Queues `learn-mcp-step-12-order-imports` and `learn-mcp-step-12-order-imports-dlq`.
- Neon branch `step-12` (from `step-11`) and two Hyperdrive configs, caching off: `learn-mcp-step-12-db` and `learn-mcp-step-12-enterprise-db`.

## Fixed after the first deploy (2026-12-15)

A later review found a bug.

**One draft, one order.** Two `submit_draft` calls at the same moment, or a retry after the database saved the order but its answer was lost, could record the same draft as two orders.

- Each draft now has an ID made by the server. The order and a receipt (`draft_submissions`, migration 0015) are saved in one transaction, under the company's order lock. A repeated submit finds the receipt, names the order that already exists and saves nothing.
- The user's Durable Object lets one call at a time submit a draft, and blocks edits meanwhile. If that call never finishes, a retry can take over after 30 seconds. An older call that wakes up later finds that it lost its turn, and stops.
- When nobody can know whether an order was saved, the tool says so. It never says "nothing was saved" unless the database showed that.
- The migration number skips ahead because steps 12 to 16 already use the numbers in between.

Tests: TESTS_LINE

## Tests added or changed

- `test/csv.spec.ts` (new): the parser and every check on a row.
- `test/imports.spec.ts` (new): end to end through the real local queue with bad rows; a message delivered twice; the user **removed** and the user **demoted** between two batches; a database failure retried while a malformed message is dropped; the dead-letter consumer finishing an import.
- `test/tenancy/imports-isolation.spec.ts` (new): forged and crossed envelopes, each company's rows landing only in its own database, and one company's status hidden from another.
- The row-level security matrix, the tool list and the migration checks cover the new tables and tools. The matrix now runs four checks at a time, with the same assertions.

Results (2026-12-12 and 13, on `shared-dev`, one file at a time): 16 files, **196 tests, all passed**. They ran in groups, not in one run:

- New and changed files: 45 of 46 passed. The one failure was the test itself: it read the retry delay from a result that does not report it. It now tests the delay function directly, and passes.
- The other 11 files: 143 of 150 passed. The computer went to sleep during the run, so the seven failures were a hung connection, expired tokens and a lack of memory, not assertions about the code. All three affected files passed when they ran again.

Live (`npm run smoke`, two new test users, 2026-12-13): 65/65. A 60-order import was accepted at once, and 9 seconds later 58 orders were saved and the two bad rows (7 and 52) were reported. Another company's admin could not see the import, and a member could not start one.

## Prompts for the client checks (after deploy)

1. Paste `samples/orders-with-errors.csv` and say: "Import these past orders." Expect a confirmation, then `bulk_import_orders` and an import ID.
2. "Is my import done?" Expect `get_import_status`: 20 orders saved and 4 rows failed (5, 12, 17 and 22), each with its reason.
3. As a member who is not an admin: "Import these orders." Expect a refusal.

The backlog of both queues, from this folder: `npx cf queues list`, then `npx cf queues metrics get <queue-id>`.

## Product search on the live server (2026-12-13 audit)

The audit found that `npm run embed` had never been run on this step's production database. No product had an embedding, so the live `find_products` answered "nothing found" to everything, and the smoke test did not notice. It was then run for two companies, the demo company (`standard` policies) and a smoke-test company (`strict` policies): 3 documents and 25 product descriptions each. `npm run neon:seed-company` copies the product embeddings along with the demo data, so companies seeded from now on have them. To add the sample policies to your own company as well, run `npm run embed` for it.

The smoke test now has a check for this. It has not been run again on this step: the code is the same as in step 08, where the check passed live.

## Pending (learner)

Client checks in Claude and ChatGPT, the screenshots (`claude.png`, `chatgpt.png`), practice answers, the three-line Reflection, and the tag `step-12-done`.
