**Live MCP URL:** https://learn-mcp-step-06.asfaqasim145.workers.dev/mcp (Worker `learn-mcp-step-06`, version `a3199fcd-83ed-4c72-8af2-d00a3e4c14cd`, deployed 2026-12-21)

Live smoke test, 2026-12-21: 26 of 26 checks pass; the demo-data checks were not run this time. Older results below were recorded on earlier versions.

# Step 06 notes: Production data access with Hyperdrive, row-level security and transactions

**Done when:** _PENDING (learner): one sentence, in my own words._

## What this step adds

The step 5 server now reaches Neon only through **Cloudflare Hyperdrive**, as a least-privilege **connector role**, with **row-level security forced** on every business table. Three tools are new: `list_orders` (filters and cursor paging), `get_sales_summary` (totals by month, product or customer) and `create_order` (a validated, transactional write).

| Piece | Where |
| --- | --- |
| The only way to the database: `forTenant` sets the company once per transaction (`set_config('app.tenant_id', $1, true)`) | `src/db.ts` |
| `list_orders`, `get_sales_summary`, `create_order` | `src/orders.ts`, registered in `src/server.ts` |
| Connector role `stockroom_app` (NOBYPASSRLS, NOINHERIT, no CREATEROLE or CREATEDB) | `db/migrations/0005_connector_role.sql` |
| Forced row-level security, one policy per table (`USING` and `WITH CHECK` on `app.tenant_id`), TRUNCATE revoked | `db/migrations/0006_row_level_security.sql` |
| Connector password (random, written only to the git-ignored `.env.neon`) | `scripts/set-connector-password.ts` |
| Hyperdrive create and update (query caching off) | `scripts/hyperdrive.ts` |
| Data matrix, three planted bugs, query check | `test/rls.spec.ts` |

### Resources, kept separate from earlier steps

| Resource | Step 06 | Notes |
| --- | --- | --- |
| Worker | `learn-mcp-step-06` | steps 01 to 05 untouched |
| D1 (auth only) | `learn-mcp-step-06-auth` (`e27b6974-2fcb-4795-beab-bd62a1162655`) | migrations applied remotely |
| Neon production | database `stockroom` on branch `step-06` | created empty and migrated from scratch, 0001 to 0006 (see "Branches" below) |
| Neon development | `neondb` on branch `step-06-dev` | migrations 0001 to 0006 applied on 2026-12-08 |
| Hyperdrive | `learn-mcp-step-06-db` (`7511327e3f4f4b6aa6a1c7bfeaf17409`): origin step-06 / `stockroom` as `stockroom_app`, `caching.disabled: true` | binding `HYPERDRIVE` |
| Test databases | `step06_test_<id>`, created and dropped by every `npm test` run | never kept |
| Secrets | `BETTER_AUTH_SECRET` only | the Worker holds **no** connection string; Hyperdrive holds the connector's |

## How to run it

```bash
cd step-06-neon-production
npm install
# .env.neon (git-ignored): owner strings for step-06 (prod) and step-06-dev (dev)
npm run neon:migrate -- dev           # migrations on step-06-dev
npm run neon:connector -- dev         # stockroom_app can log in; NEON_DEV_APP_URL written
npm test                              # its own database on step-06-dev, dropped at the end
npm run typecheck
npm run db:migrate:local && npm run dev   # Hyperdrive binding -> step-06-dev as stockroom_app
```

Production (only with approval): `npm run neon:migrate -- prod --confirm-production`, `npm run neon:connector -- prod --confirm-production`, `npm run hyperdrive:create -- --confirm-production`, then put the ID in `wrangler.jsonc` and run `npm run deploy`.

## Why these choices

- **Hyperdrive**: a Worker opens a new TCP and TLS connection on every request. Hyperdrive keeps a warm pool near Neon, so each call is one short hop instead of a full handshake to us-east-1.
- **Query caching off**: a cache keys on the SQL text and parameters. It cannot see `app.tenant_id`, which is set inside the transaction, so a cached read could hand one company another company's rows (book lesson 19.9).
- **Two roles**: `neondb_owner` runs migrations. On Neon it is a member of `neon_superuser` and has **BYPASSRLS**, so the Worker never uses it. `stockroom_app` was created **in SQL** (a role made in the console would join `neon_superuser` and get BYPASSRLS) and can only read and write business rows.
- **FORCE ROW LEVEL SECURITY**: the policy applies even to the table owner. With no company set, `current_setting('app.tenant_id', true)` is NULL, `org_id = NULL` is never true, and the query sees nothing (fails closed).

## Branches

- `step-06` (production) and `step-06-dev` (development) have separate endpoints, and neither is a Step 05 endpoint. The learner confirmed that automatic expiration is off on both.
- What went wrong: `step-06` was created from the wrong parent. It held only Step 05's mixed `neondb` copy (722 orders, 2 companies) and no `stockroom` database, so it was not made from `step-05-prod`. A restore from `step-05-prod` was attempted in the console, but it did not land: the branch's timeline and databases were unchanged.
- The fix, deleting nothing: an empty `stockroom` database was created on `step-06` and every migration was applied from scratch (`Applied 6, already applied 0`). These are the same 0001 to 0004 files that built `step-05-prod`'s `stockroom`, so the demo data is identical: `demo-stockroom`, 361 orders. Step 05's database and Worker were not touched. In Neon, `step-06`'s recorded parent is therefore not `step-05-prod`.

## Testing evidence

### Fixes found by the first real runs (2026-12-08)

1. `0005_connector_role.sql`: Postgres 18 refused `ALTER ROLE ... NOSUPERUSER` from `neondb_owner` (only a superuser may name that attribute). Now a DO block **fails closed** if `stockroom_app` is a superuser, and `ALTER ROLE` resets the other attributes. 0005 had never been applied anywhere, so no applied migration was edited.
2. `vitest.config.ts`: the Cloudflare Vitest plugin reads the Hyperdrive local string only from `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`, which is now set in memory.
3. `test/global-setup.ts`: dropping a leftover test database with `WITH (FORCE)` is refused while a Neon system session is connected. Cleanup is now best effort and never fails a run.
4. `test/rls.spec.ts`: `roles::text[]` cast (pg returned `{public}` as text); a 300 s timeout on the four matrix tests (each opens about 50 connections to us-east-1); and a **stricter** static query check. It used to accept any SQL that mentioned `org_id`, so planted bug 3 (`org_id` only in its JOIN) slipped through. Now every statement whose main table is a business table must compare `org_id = $N`.
5. `scripts/smoke-test.ts`: three `split("\n")` calls had a real line break inside the quotes.

### Development branch (step-06-dev, 2026-12-08)

- Migrations: 0005 and 0006 applied (`Applied 2, already applied 4`).
- `stockroom_app`: `rolbypassrls false`, `rolsuper false`, `rolcreaterole false`, `rolcreatedb false`, `rolinherit false`, `rolcanlogin true`.

### Automated tests (`npm test`, real Postgres)

Run on 2026-12-08 against real Postgres (a fresh `step06_test_*` database on step-06-dev, migrations 0001 to 0006, the Worker reaching it through the Hyperdrive binding as `stockroom_app`):

| Run | Files | Tests |
| --- | --- | --- |
| Full suite, `npm test` (19.6 min) | 5 passed, 1 failed (6) | **105 passed, 4 failed, 0 skipped (109)** |
| Rerun of the failing file, `npx vitest run test/database.spec.ts` | 1 passed | **16 passed (16)** |

The 4 failures were all in the `beforeEach` sign-up, not in any assertion: Better Auth's password hash logged `Scrypt failed` four times within 0.6 s, while this machine had about 1.2 GB of RAM free. The same file passed 16/16 when rerun on its own, with no code change.

What the passing files prove:
- `rls.spec.ts`: `stockroom_app` has no BYPASSRLS, SUPERUSER, CREATEROLE or CREATEDB, inherits no role and is not in `neon_superuser`. RLS is enabled **and forced** on all 10 business tables, each with one policy (`USING` and `WITH CHECK` on `app.tenant_id`). No TRUNCATE, no SECURITY DEFINER function. The data matrix finds no leak. **Planted bug 1** (WITH CHECK true) and **planted bug 2** (a query outside `forTenant`) are caught by the matrix. **Planted bug 3** (no `org_id` filter) is missed by the matrix but caught by the query check, both at run time and by the source scan.
- `orders.spec.ts`: cursor paging visits every order exactly once; filters; forged cursors refused; `get_sales_summary` matches the step 5 answers; `create_order` uses today's list price (old orders keep their price), rolls the whole order back when a line fails, and gives concurrent orders different numbers; another company's customer or product gets the same "not found" as one that does not exist.
- `sales.spec.ts`: tenant isolation (an empty company sees nothing, two loaded companies never see each other's rows, a company or user named in the arguments, headers or URL is ignored).
- `auth.spec.ts` and `discovery.spec.ts`: OAuth, roles and the tool list with annotations (only `create_order` writes).

### Production

On 2026-12-08, on `step-06` / `stockroom`:

- Migrations: `Applied 6, already applied 0`.
- `stockroom_app`: `rolcanlogin true`, `rolsuper false`, `rolbypassrls false`, `rolcreaterole false`, `rolcreatedb false`, `rolinherit false`.
- Row-level security: 10 of 10 tables with `org_id` enabled **and forced**, 10 policies. As `stockroom_app`: **0** orders with no company set, 361 with `demo-stockroom` set.
- Hyperdrive `learn-mcp-step-06-db` created with caching disabled. Deployed version `d8add352`; the only secret is `BETTER_AUTH_SECRET` (type `secret_text`, new for this step). The Worker holds no connection string.
- OAuth discovery (the same shape as Step 05): `POST /mcp` without a token returns **401** with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`. The protected-resource metadata names `/mcp` and the issuer `.../api/auth`, and `/.well-known/oauth-authorization-server/api/auth` lists the authorize, token and DCR registration endpoints, CIMD supported and PKCE S256.
- **Live smoke test** (`node --env-file=.env.neon scripts/smoke-test.ts https://learn-mcp-step-06.asfaqasim145.workers.dev --seed prod --confirm-production`): **38/38 PASS**. It covered discovery and the 401 challenge, sign-up through OAuth, the 7 tools, describe_schema, an empty company getting empty answers, SQL refused, seeding (2,207 rows), all ten questions, `list_orders` (50 of 361 with a cursor, page 2 with no overlap), `get_sales_summary` (3,546,895 PKR), `create_order` (SO-10362), another company's customer giving the same "not found" as a missing one, a member reading the chosen company's sales, admin-only member list, promotion and demotion on the same token, refused self-promotion, and removal with 403. The two synthetic smoke-test companies stay in production D1 and Neon.
- Requests go through Hyperdrive: right after the smoke test, `pg_stat_activity` on `stockroom` showed 5 connections from `stockroom_app` with `application_name = 'Cloudflare Hyperdrive'`.
- Steps 01 to 05 still answer: 01 to 03 return `tools/list` 200, and 04 and 05 return 401 without a token.

Seeding your own company: sign in once through Claude or ChatGPT, find your company ID with `npx wrangler d1 execute learn-mcp-step-06-auth --remote --command "SELECT o.id, o.name FROM organization o JOIN member m ON m.organizationId = o.id JOIN user u ON u.id = m.userId WHERE u.email = '<your email>'"`, then run `npm run neon:seed-company -- prod --org <id> --confirm-production`.

## Client testing (learner)

_PENDING (learner): connector "Stockroom Sales — Step 06", the prompts I typed and what Claude and ChatGPT did, with `claude.png` and `chatgpt.png` (cropped) in this folder, showing paging through orders and creating an order._

**Known issue: ChatGPT connector (open, 2026-12-08).**
- First attempt: ChatGPT showed "Couldn't discover OAuth settings". At that point the Worker `learn-mcp-step-06` had not been deployed yet (Cloudflare `code 10007`, every path returned 404). After the deploy, the 401 challenge, the protected-resource metadata and the authorization-server metadata all answer, the same as on Step 05, and the live smoke test signs up through the same OAuth flow (38/38).
- Second attempt: ChatGPT registered itself as an OAuth client (DCR, 16:41 UTC), but no account sign-up or sign-in followed. The step-06 auth database holds only the two synthetic smoke-test accounts. So no company of mine has been seeded yet, and ChatGPT has not reached the tools.
- Still to do: complete sign-up in the connector ("New here? Create an account", then Allow), seed my company (`npm run neon:seed-company -- prod --org <id> --confirm-production`), and test in Claude and ChatGPT.

## Practice questions

_PENDING (learner, without AI): `Practice: 1 ?, 2 ?, 3 ?, 4 ?, 5 ?, 6 ?, 7 ?, 8 ?, 9 ?, 10 ?`_

## Reflection

_PENDING (learner), three lines in my own words:_

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
