Live URL: https://learn-mcp-step-15.asfaqasim-mcp2.workers.dev/mcp

# Step 15 notes: business events

Status (21 December 2026): redeployed with migration 0015, version `dc585e7c-d0cd-498a-b348-629467f8e62f`. Live smoke test: 33 of 33 checks pass; the demo-data and invited-member checks were not run this time (invitations need the email service, which is not set up yet). Client checks and the learner sections are pending.

## What this step adds

- **Two events.** `order.created` (order number, date, customer name, total) and `sales.threshold_reached` (month, total, threshold). Small on purpose: no email, no city, no product lines. The reader looks up the rest with the order number.
- **The MCP Events extension** (`src/event-methods.ts`): `events/list`, `events/poll`, `events/subscribe` and `events/unsubscribe`. The server announces `io.modelcontextprotocol/events` in `server/discover`.
- **`list_recent_events`**: the same events as an ordinary tool, for apps without the extension.
- **A monthly threshold** per company: `update_company_settings` with `monthly_sales_threshold` (0 turns it off).
- **A transactional outbox** (migration `0013_events_outbox.sql`) and a queue that publishes from it (`src/event-delivery.ts`).
- **A small receiver Worker** (`receiver/`) that plays the part of a customer's server, so live webhook delivery can be checked.

## How to run it

```bash
cd step-15-events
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

## How an event travels

1. `create_order` (or `submit_draft`) writes the order **and** its event in one transaction. A rolled-back order leaves no event.
2. After the commit it queues one message: "this company has new events". If the queue is down the tool still succeeds, and the event waits in the outbox for the next order or the daily sweep (03:00 UTC).
3. The consumer reads the outbox, asks each current member's `UserState` object for subscriptions, and queues one message per event and subscriber.
4. Each of those messages is one signed request to one address. A slow address holds up neither `create_order` nor the other subscribers.

## Which ways of receiving are offered

| Way | Offered | Why |
| --- | --- | --- |
| Poll | Yes | Needs nothing stored on the server. The cursor is the client's place in its company's outbox |
| Webhook | Yes | Arrives within seconds, even while nobody has the chat open |
| Push (`events/stream`) | No | It holds one connection open per subscription for hours, and this server is stateless. The call gets a clear "unsupported" error (`-32026`), as the extension asks |

## Where the state lives, and the trade-off

- **Subscriptions: each user's `UserState` Durable Object** (step 11). A subscription belongs to a person, so one object per person keeps it private by construction, and its single thread answers "was this sent already?" exactly. The cost: a company-wide event must ask every member's object. For companies of a few dozen people that is a few dozen fast calls in the background. One object per company would need a single call, but it would hold every member's addresses and secrets, and every company event would queue behind one thread. For companies with thousands of members I would change to that design.
- **The last threshold sent: the outbox itself, not the Durable Object.** The step suggests `UserState`, but the threshold belongs to the company, and several users' objects could each believe the event was still to be sent. A unique key (`threshold:2026-12:500000`) in the order's own transaction decides it once, even when two orders cross the line together.

## Duplicates

Queues deliver at least once, so a copy can appear at four points, and each is stopped:

| Copy | What stops it |
| --- | --- |
| The same event written twice | `UNIQUE (org_id, dedupe_key)` in the outbox |
| The same queue message delivered twice | The subscriber's object marks the event as done after the first delivery |
| Two messages for one event at the same moment (someone subscribes while it is being published) | The first one claims the event in the subscriber's object. The other waits, then finds it done |
| The server stops between sending and marking | The receiver sees the same `webhook-id` and `eventId` and ignores it |

A failing address gets five attempts (after 10, 30, 90 and 270 seconds). Then the event is given up for that subscriber only. It is still in the outbox, and the cursor sent with each event never passes one that is still on its way, so a client can catch up with `events/poll`.

## Webhook safety

Somebody else chooses the address, so the server checks it itself (`src/webhook.ts`):

- https and the standard port only, a public host name (no IP address, `localhost`, `.internal` and so on), and not this server.
- Every address the name resolves to must be public. This is checked when the client subscribes **and** before every delivery, because a name can change later.
- Redirects are not followed, and a request may take five seconds.
- Before anything is sent, the address must repeat a random challenge, so nobody can point this server at a stranger.
- Requests are signed (HMAC-SHA256, Standard Webhooks) with the secret the subscriber chose. After a change of secret, both sign for ten minutes.
- The subscriber learns only a category such as `timeout` or `http_5xx`, never what the address answered.

## Tenant isolation and authority at run time

- The company and the user come from the verified token. Neither event takes any argument.
- Events go to the **current** members of the event's own company. The member list is read when the event is published, and the subscriber's membership again before every attempt. A person removed in between gets nothing, and their subscriptions are deleted.
- A person in two companies has two separate sets of subscriptions.
- The daily sweep has no signed-in user. It runs as `service-outbox-sweep` and can only ask for publishing.

`TENANCY.md` lists every place.

## From an event to a task or a widget

The event descriptions and the tool name the next step, so the model can offer it. An example:

1. An admin says: "Tell me when this month's sales pass 500,000." The model calls `update_company_settings` with `monthly_sales_threshold: 500000`.
2. A colleague records an order that crosses the line. `sales.threshold_reached` is sent with the month and the total.
3. The app tells the user, and the model offers the month's report. `generate_sales_report` starts a task (step 14), and the `TaskStatus` widget shows its progress.
4. Or the user asks to see it, and `get_sales_summary` shows the chart widget (step 09).

In an app without the extension, the same flow starts with "Anything new today?", which calls `list_recent_events`.

## Trigger each event and confirm that it arrived

| Event | Trigger it | Confirm it |
| --- | --- | --- |
| `order.created` | "Record an order for customer 3: 2 of SKU-001." | "What is new in our company?" shows the order number |
| `sales.threshold_reached` | As an admin: "Tell me when monthly sales reach 1." Then record an order | "Did we reach our monthly threshold?" |
| Either one by webhook | `npm run smoke -- <server URL> --seed prod --confirm-production`, with the receiver deployed | The line "the signed webhook arrived once, with the same event ID" |

## Client support

From the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix), read on 2026-12-13. Check it again on the day you test and write here what each app did.

| App | Events | What works here |
| --- | --- | --- |
| claude.ai, Claude Desktop | Not listed | Every tool, including `list_recent_events` |
| ChatGPT | Webhook only | Every tool, including `list_recent_events`. Its subscriptions may not connect to this server yet (below) |

[ChatGPT's guide](https://developers.openai.com/plugins/build/mcp-events) follows an earlier draft of the extension. It looks for a top-level `events` capability, expects `webhook-id` to equal `eventId`, and uses error code `-32015`. The published extension, which this server follows, announces `io.modelcontextprotocol/events` under `extensions`, forbids deriving `webhook-id` from `eventId`, and uses `-32027`. I kept to the published standard, so any app that supports it can subscribe. In the meantime, the fallback tool covers both apps and the receiver Worker proves live delivery.

## Known limits

- **DNS rebinding.** A Worker cannot pin a connection to the address it has just checked, so a name that changes within milliseconds would pass. The flag `global_fetch_strictly_public` sends these requests over the public internet only.
- **Bulk imports send no events.** They bring in past orders, and "created" would be misleading. They do not trigger the threshold by themselves, but the next order counts them.
- **The threshold counts the order's own month,** in the company's currency, over everything recorded.

## Resources (all dedicated to step 15, on the second free Cloudflare account)

- Worker `learn-mcp-step-15`, D1 `learn-mcp-step-15-auth`, KV `learn-mcp-step-15-tenant-cache`, queues `learn-mcp-step-15-events`, `learn-mcp-step-15-order-imports` and `learn-mcp-step-15-order-imports-dlq`, Workflow `learn-mcp-step-15-generate-sales-report`.
- Worker `learn-mcp-step-15-receiver`, for the webhook check only.
- Neon branch `step-15` (from `step-14`) and two Hyperdrive configs, caching off: `learn-mcp-step-15-db` and `learn-mcp-step-15-enterprise-db`.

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

- `test/events.spec.ts` (new): the order and its event together; **a rolled-back order sends nothing**; the threshold once per month; every refusal of the four methods; paging; a real delivery through the queue with its signature checked; **a message delivered twice is sent once**; a queue that is down loses nothing; retries and giving up; the address checked again before each delivery; which addresses are refused.
- `test/tenancy/events-isolation.spec.ts` (new): **one company never receives another company's events**, also for a person who is a member of both; nobody can end another person's subscription; a crossed envelope sends nothing; a person removed while an event is on its way gets nothing.
- The tool list, migration and row-level security checks cover the new tool, table and queries.

Results (2026-12-14, on `shared-dev`, one file at a time): the full suite, **22 files, 270 tests, all passed** in one run.

Two earlier partial runs had three failures. One was real: an event published while somebody subscribed was sent twice. A delivery now claims its event first, and a new test covers it. The other two were dropped database connections ("Connection terminated unexpectedly"), and both tests passed in the full run.

Live smoke test, 2026-12-13:

- **First run: failed.** Sign-in worked, but every tool that reads company data answered that the data could not be reached. Neon refused the login that Hyperdrive and `.env.neon` held for the branch `step-15`. The learner saved the string of the current `step-15` branch, then the migrations, the connector role and both Hyperdrive configurations were pointed at it.
- **Second run: 87 of 87.** It includes a signed webhook that reached the receiver once, with the event ID that `events/poll` shows; a webhook to an internal address refused; and another company that sees neither event.

Before the second run, `npm run embed` loaded the sample policies and product embeddings for the demo company (`standard`), and after it for a smoke-test company (`strict`). The smoke test now checks `find_products` on the live server too.

## Project defence

Link to the recording (to be added by the learner):

## Reflection (to be written by the learner)

1. What I learned:
2. What was hard and how I got past it:
3. What I will learn next on my own:
