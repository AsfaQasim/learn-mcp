# Step 07 notes: Multi-tenant architecture

**Live MCP URL:** https://learn-mcp-step-07.asfaqasim145.workers.dev/mcp (Worker `learn-mcp-step-07`, version `f6ad86f2-052a-493c-b6cc-612947840a2d`, deployed 2026-12-10)

**Done when:** _PENDING (learner): one sentence, in my own words._

## What this step adds

The Step 06 server becomes multi-tenant. The company, user, role and tier are resolved once per request by the tenant module (`src/tenant.ts`), from the verified token only. Shared-tier companies use the shared `stockroom` database under forced row-level security; an enterprise company can get a dedicated database (`stockroom_enterprise`) behind the tenant router, through its own Hyperdrive config. No tool takes a company or user ID. Details and the isolation-model comparison are in [TENANCY.md](TENANCY.md).

### Resources, kept separate from earlier steps

| Resource | Step 07 | Notes |
| --- | --- | --- |
| Worker | `learn-mcp-step-07` | steps 01 to 06 untouched |
| D1 (auth only) | `learn-mcp-step-07-auth` (`5c7267e1-2e29-4284-bb32-19f12e219299`) | remote migrations 0001 and 0002 applied |
| KV (tenant cache) | `learn-mcp-step-07-settings` (`ad6b52d730f04de9b71355d02023b44a`) | keys start with `org:<orgId>:` |
| Neon production | branch `step-07` (from `step-06`), databases `stockroom` and `stockroom_enterprise` | migrations 0001 to 0007 in both |
| Neon development | branch `step-07-dev`, same two databases | migrations 0001 to 0007 in both; shared with step 08 as its dev branch |
| Hyperdrive | `learn-mcp-step-07-db` (`5cad421117324581911b49b0f4a8531c`) and `learn-mcp-step-07-enterprise-db` (`d77df938711b4e1f8490153e9d05d94d`) | connector role `stockroom_app`, query caching off |
| Test databases | `step07_test_<id>` and `<id>_ent`, created and dropped by every test run | never kept |

Migrations 0005 and 0006 keep their Step 06 header comments on purpose: the runner stores a checksum for each applied file, and `step-07` inherited them from `step-06`, so the files must stay byte-for-byte the same.

## Test results (real Postgres on `step-07-dev`, `--no-file-parallelism`)

| Run | Date | Result | Notes |
| --- | --- | --- | --- |
| Full suite, 8 files | 2026-12-10 | 101/130 passed | 28 failures were `proxy request failed, cannot connect to the specified address` (the local Hyperdrive proxy lost Neon; 503 in the tool tests). 1 real failure: the rls query check timed out at 60 s. Fixed by giving it the same 300 s `MATRIX_TIMEOUT` as the other matrix tests; assertions unchanged. `orders`, `sales`, `tenancy/cross-tenant` (14) and `tenancy/helpers` passed in full |
| Rerun of the 4 failed files | 2026-12-10 | 63/65 passed | `discovery`, `database`, `auth` all passed; the fixed query check passed. 2 rls matrix tests failed on `Connection terminated unexpectedly` (network), and they had passed in the full run |
| `rls.spec.ts` alone | 2026-12-10 | interrupted | the machine ran low on memory (`Scrypt failed` in a sign-up); not counted |

Every one of the 130 tests has passed on real Postgres in at least one run. **Outstanding:** one clean run of `test/rls.spec.ts` with no network failure.

## Live smoke test

`node scripts/smoke-test.ts https://learn-mcp-step-07.asfaqasim145.workers.dev --seed prod --confirm-production` on 2026-12-10: **41/41 PASS**. It covers anonymous 401 with the protected-resource challenge, OAuth discovery (PKCE S256, CIMD, DCR), sign-up through OAuth for two synthetic users, the 12 tools, a new company seeing no data, demo data in Alice's company only, cursor paging, totals, `create_order` refusing another company's customer the same way as a missing one, invitation and company choice, and promotion, demotion and removal taking effect on the same token's next request.

## Learner sections (to write in your own words)

- Client testing (Claude, ChatGPT): PENDING. Screenshots `claude.png` and `chatgpt.png`: two users in different companies each seeing only their own data, and a cross-company request refused.
- Practice questions: PENDING
- Reflection (three lines: what I learned, what was hard and how I got past it, what I will learn next on my own): PENDING
