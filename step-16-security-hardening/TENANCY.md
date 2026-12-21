# Tenancy decision record (Step 07)

Stockroom serves many small distributors on a shared plan and one large retailer that insists on its own database. This record compares the three ways to keep their data apart, states the choice, and lists every place the server touches company data and how each one gets the tenant context.

## The three isolation models

| | Shared schema + row-level security ("pool") | Schema per tenant ("bridge") | Database (or Neon project) per tenant ("silo") |
| --- | --- | --- | --- |
| **Isolation** | Logical: every row carries `org_id`; forced RLS policies hide other companies' rows, even from a query that forgets its filter | Namespaced: each company has its own tables; one wrong `search_path` reaches another company's tables | Physical: another company's rows are not in the database at all |
| **Cost** | Lowest: one database, one Hyperdrive config, one compute | Low: one database, but catalog size grows with every tenant | Highest: a database (or project) and a Hyperdrive config per tenant; on Neon Free, 10 Hyperdrive configs and 10 branches limit the count |
| **Migrations** | Once | Once per schema, kept in step by a loop | Once per database, kept in step by `npm run neon:migrate` (it migrates every tenant database) |
| **Noisy neighbours** | All tenants share one compute and its connection limit | Same as pool | A dedicated database can get its own compute (its own Neon project) |
| **Backups and restore** | One backup; restoring one company means extracting its rows | One backup; a schema can be dumped alone | Per tenant: restore one company without touching the others |
| **Compliance** | Hard to promise "your data is separate" | Somewhat easier | Easiest: data residency, deletion and audit per tenant |
| **Onboarding** | Instant: a company exists as soon as it has rows | A schema to create | A database, its migrations and a Hyperdrive config to create |

## Decision

- **Shared tier (default):** shared schema with forced row-level security in the `stockroom` database, as built in step 06. It is cheap and instant for hundreds of small distributors.
- **Dedicated tier (enterprise):** the retailer gets its own database, `stockroom_enterprise`, on the step's Neon branch, reached through its own Hyperdrive config (`HYPERDRIVE_ENTERPRISE`). It has the same migrations, and so the same forced row-level security, so it is protected by two walls: a separate database, and policies inside it.
- A schema per tenant is not used: it adds migration work without the compliance answer the retailer wants.
- **Limit of this build:** the dedicated database shares the branch's compute with the shared database (Neon Free). A paying enterprise customer would get its own Neon project for its own compute and backups. The router does not change: only the Hyperdrive config behind the binding would point elsewhere.

## How the tenant context flows

1. `requireMcpAuth` verifies the access token (signature, issuer, audience, expiry).
2. `resolveIdentity` (src/identity.ts) reads the company from the token's `org_id` claim, and the user's **current** membership and role from D1 on **every** request. A removed member is refused (403), and a demoted admin loses admin tools on the next call.
3. `resolveTenant` (src/tenant.ts) adds the tier. It reads the shared database's `tenants` directory as the connector role, inside a transaction for that company only, so row-level security shows it its own row and nothing else. The result is cached in KV under `org:<orgId>:tenant` for 5 minutes. A dedicated row naming a binding outside a fixed list fails closed with 503: it never falls back to the shared database.
4. `tenantData` binds the data layer to the company's database. Every tool calls `data.run(...)`, which runs `forTenant` (one transaction, `set_config('app.tenant_id', $1, true)`), so **no tool knows which tier it is on**.
5. The context `{ orgId, userId, role, tier, requestId }` is the only source of the company for every tool. No tool, resource or prompt takes a company or user ID as input (a test checks every input schema).

## Every place the server touches company data

| Place | Gets the company from | Guard |
| --- | --- | --- |
| Sales tools (`answer_business_question`, `compare_designs`, `describe_schema`) | `data.run` (tenant context) | `org_id = $1` in every query, plus RLS |
| Order tools (`list_orders`, `get_sales_summary`, `create_order`) | `data.run` | Same; `create_order` inserts in one transaction |
| `get_company_settings`, `update_company_settings` | `data.run` and the KV key `tenantKey(ctx, "settings")` | RLS on `company_settings`; admin role re-read per request; cache cleared on update |
| `list_my_companies` | `ctx.userId` | D1 query by user ID; returns no company IDs |
| `list_company_members`, `invite_member`, `remove_member` | `ctx.orgId` | Admin role re-read per request; every D1 write names `ctx.orgId` |
| Search tools (`search_sales_policy`, `find_products`), step 08 | `data.run`, in the company's own database | `org_id = $1` in the search query, plus forced RLS on `policy_passages` and `products`. The question is embedded before the transaction, never stored or logged |
| `add_policy_document`, step 08 | `data.run` (write) | Admin role re-read per request; the upsert, delete and insert all name the company; RLS `WITH CHECK` refuses another company's rows |
| Skills (`skills/list`, `skills/get`, `resources/read` on `skill://`), step 10 | The request's tenant context, captured when the server is built (never a URI or client input) | Shared skill: same files for everyone, no company data. `company-playbook`: read with `data.run` (`org_id = $1` plus forced RLS on `company_playbooks`), rendered as quoted data. Every result `cacheScope: "private"`, `ttlMs: 0` |
| `update_company_playbook`, step 10 | `data.run` (write) | Admin role re-read per request; the upsert names the company; RLS `WITH CHECK` refuses another company's row; values are single lines of plain text with tight limits |
| Tenant directory (`tenants`) | `ctx.orgId` | RLS: a company sees only its own row; only the owner's provisioning script writes it |
| KV (`TENANT_CACHE`) | `tenantKey(ctx, ...)` | Every key starts `org:<orgId>:`; key parts containing `:` are refused |
| Logs | IDs only: `requestId`, and the company's and user's IDs on tool calls and background work | No names, emails, amounts or rows in logs |
| `UserState` Durable Object (draft order, write rate limit), step 11: `add_to_draft`, `view_draft`, `clear_draft`, `submit_draft`, and the rate check in every write tool | `userStateOf(env.USER_STATE, ctx)` = `idFromName(tenantObjectName(ctx))`, i.e. `org:<orgId>:user:<userId>` from the verified token | No tool takes an ID; `tenantObjectName` refuses any ID with `:` so a prefix cannot be forged. The same user in two companies gets two objects (separate drafts and rate limits). `add_to_draft` checks the customer and SKUs with `data.run` (RLS) before storing; `submit_draft` writes through the same `createOrder` transaction as `create_order`. The object stores no business records, only the user's own draft and recent write times |
| `bulk_import_orders`, step 12 | `data.run` (write) for the import row; `envelopeOf(ctx)` in every queue message | Admin role re-read per request. The message carries only verified IDs and the CSV rows; no tool takes a company or user ID |
| The queue consumer (`src/queue.ts`), step 12. It runs with no request and no token | The message's `TenantEnvelope` | Right before each batch is written, the starter's **current** membership and role are read from D1: removed or demoted, and the import is refused with a reason. Writes go through `placementOf` and `tenantData`, so the company's own database and forced RLS apply; the import must match the envelope's company **and** user, or the message is dropped |
| The dead-letter consumer, step 12 | Same envelope | Writes only "failed" outcomes for that message's rows, never an order |
| `get_import_status`, step 12 | `data.run`, plus `created_by = ctx.userId` | Only the user's own imports; another user's or company's import gets the same answer as one that never existed. Failure reasons never repeat file text |
| `start_sales_report`, step 13 | `data.run` (write) for the report row; `envelopeOf(ctx)` as the run's params | The report ID is also the run's ID. No tool takes a company or user ID |
| The `generate_sales_report` Workflow (`src/report-workflow.ts`), step 13. It runs with no request and no token | The run's `TenantEnvelope` | Every database step goes through `placementOf` and `tenantData` (the company's own database, forced RLS) and names the report by company and ID. Saving and publishing lock the row and also match the starter. Before saving, the starter's current membership is read from D1; before publishing, the approver's current role and the starter's membership. If a right is gone, the run ends as refused with a reason |
| `get_report_status`, `approve_report`, step 13 | `data.run`, as the caller | A run's ID alone would reach any company's run through the binding, so the report is first looked up in the caller's company. Members see their own and published reports; only admins approve |
| `generate_sales_report`, step 14 | `data.run` (write) for the report row; `envelopeOf(ctx)` as the run's params | The task ID is the report ID and the run's ID. No tool takes a company or user ID |
| `tasks/get`, `tasks/update`, `tasks/cancel` (`src/tasks.ts`), step 14 | `data.run`, as the caller | The report is looked up in the caller's company **and** must have been started by the caller, before the run is touched. Another company's task, a colleague's task (even for an admin) and an ID that never existed all get the same `-32602 Unknown task` |
| The size confirmation inside the Workflow, step 14 | The run's `TenantEnvelope` | The answer carries the user from the verified token. When it reaches the run, the run checks that it is the starter and reads their **current** membership from D1: removed, and the task is cancelled with a reason before any order is read |
| The outbox (`events_outbox`), written by `create_order` and `submit_draft`, step 15 | `data.run` (write), in the order's own transaction | Forced RLS with `WITH CHECK`; the connector may add events and mark them published, never change or delete one. Event numbers are per company, so they say nothing about another company |
| Draft receipts (`draft_submissions`), written by `submit_draft` (a fix to step 11, migration 0015) | `data.run` (write), in the order's own transaction | Says which order a draft became, so a repeated `submit_draft` finds it and saves nothing twice. The draft ID is made by the server, and the company is part of the key. Forced RLS with `WITH CHECK`; the connector may add and read receipts, never change or delete one |
| `list_recent_events`, `events/poll`, step 15 | `data.run`, as the caller | `org_id = $1` plus forced RLS. A cursor is only a position in the caller's own company: a cursor from another company opens nothing |
| `events/subscribe`, `events/unsubscribe` (`src/event-methods.ts`), step 15 | The caller's own `UserState` object, `org:<orgId>:user:<userId>` | A subscription belongs to one person in one company. Its ID is a hash that includes both, so the same address used by two people is two subscriptions, and neither can end or renew the other's |
| The events queue, `publish` (`src/event-delivery.ts`), step 15. No request and no token | The message's `TenantEnvelope` | Reads that company's outbox through `tenantData`, then asks the objects of that company's **current** members (D1). The daily sweep runs under its own name, `service-outbox-sweep`, and can only ask for publishing. When it did publish something, the company's audit log says so under that name |
| The events queue, `deliver`, step 15 | The **subscriber's** envelope | Before every attempt the subscriber's membership is read again from D1: removed, and their subscriptions are deleted and nothing is sent. A demotion changes nothing: the role is not checked, because every member, whatever their role, may read orders, so a demoted subscriber still gets the event (`test/tenancy/events-isolation.spec.ts`, "a person demoted while the event was on its way") |
| Webhook requests (`src/webhook.ts`), step 15 | The stored subscription | The body carries the event only: no company ID, user ID or email. https, a public address checked before every request, no redirects, signed with the subscriber's own secret |
| Confirmations (`src/confirm.ts`), step 16 | The company and user of **each** request, from the verified token | Sealed into the note with an HMAC. A note brought by a colleague, by another company, or by the same person signed in to their other company is refused. Used notes are remembered in the caller's own `UserState` object |
| The audit log (`audit_log`, `src/audit.ts`), step 16 | `data.run`, as the caller | Written to the company's own database. `org_id = $1` plus forced RLS. The connector may add and read rows, never change or delete one. `list_audit_log` is for admins |
| The limit for all calls (`CALL_LIMIT`), step 16 | `tenantObjectName(ctx)` | The key is `org:<orgId>:user:<userId>`, so one person's calls never use up another's |


## Known limits

- **Invitations need a verified email (since 2026-12-19).** `invite_member` returns an accept link that the admin shares; the server does not email invitations. Better Auth accepts, declines or opens an invitation only for a signed-in user whose **verified** email equals the invited address (`requireEmailVerificationOnInvitation: true` in `src/auth.ts`). An address becomes verified only when its owner opens Better Auth's signed, one-hour link, which the accept page asks the server to email (`src/email.ts`). Nothing marks an address verified any other way, and signing in or connecting an AI app still works without it.
- **The no-email limit.** Sending needs an email service, chosen by `EMAIL_PROVIDER`: `cloudflare` (Cloudflare Email Sending; on the free plan only to destination addresses verified in the dashboard, and the sender must be on a domain onboarded to Email Sending) or `brevo` (Brevo's API with a verified sender; reaches any address). Until one is set up (`none`, the default), the link can't be sent, so **no invitation can be accepted**: the server refuses rather than skip the check. The tests use a localhost-only outbox (`test`), which a deployed server refuses to use.
- **Shared connector role.** One connector role (`stockroom_app`) serves both databases on a branch. A per-database role would add one more wall against a misrouted connection.
- **Tier changes take up to 5 minutes** to reach every request, because of the KV cache.

## Cross-tenant test results

See the "Results" line in `NOTES.md`. The suites are `test/tenancy/` and `test/rls.spec.ts`.
