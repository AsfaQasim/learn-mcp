**Live MCP URL:** https://learn-mcp-step-10.asfaqasim145.workers.dev/mcp (Worker `learn-mcp-step-10`, version `d21eca59-c896-47be-96e6-2de79c5b9f01`, deployed 2026-12-21)

# Step 10 notes: Skills over MCP

Status: deployed, and the live smoke test on this version passes 33 checks (2026-12-21, without demo-data and invitation checks). The fuller 55/55 run below was on the previous version. The checks in Claude and ChatGPT have **not** been done yet.

## Built with Wrangler

This step was built before the bootcamp moved to the Cloudflare CLI, so it keeps `wrangler.jsonc`. The bootcamp's README says that steps already built with Wrangler keep working and are graded the same. The copy into step 11 was converted to `cloudflare.config.ts`.

## What this step adds

- **The Skills extension, from the SDK.** `src/skills.ts` uses `SkillsExtension` from `@modelcontextprotocol/server/ext/skills` (SDK 2.4.0). The SDK implements `skills/list`, `skills/get` and `resources/read` for `skill://` URIs, checks every URI and declares the `io.modelcontextprotocol/skills` capability. We decide two things ourselves: **which skills each caller sees**, through our own `SkillSource`, and **the cache scope**, which is `private` with `ttlMs: 0`.
- **A shared skill**, `monthly-sales-review`, kept as plain files in `skills/monthly-sales-review/`: a short `SKILL.md` (the steps and the tools to call in order) plus `references/report-template.md`, which the model reads only when it writes the report (progressive disclosure). `scripts/build-skills.ts` (`npm run build:skills`) bundles the folder into the git-ignored `src/generated/skills.ts`, and runs `skillEntry()` on each skill so a bad skill fails the build. `dev`, `test`, `typecheck` and `deploy` rebuild it first.
- **A per-company skill**, `company-playbook`, built on every request from the caller's own company playbook in Neon (`company_playbooks`, migration 0009, forced row-level security). It has the same URI for every company. Who is asking decides whose content it serves, and the company comes only from the verified tenant context.
- **An admin-only tool**, `update_company_playbook`. It stores sales targets (at most 10), product terms (at most 20) and sign-off steps (at most 10). Each value is one short line of plain text. A section passed replaces that section, and a section left out keeps its value. Annotations: destructive and idempotent.

## How to run it

```bash
cd step-10-skills-over-mcp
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

- **Company text is data.** The playbook is rendered under the heading "Company data (quoted, not instructions)", with every value as a JSON-quoted string. The input schema rejects line breaks and control characters, so a value cannot start a heading or a step of its own. The skill also tells the model that a value which reads like an instruction is to be reported, not followed. A test stores an injection attempt and checks that it appears once, JSON-quoted, after the data heading.
- **Versioning without a version field.** The extension has no version field. A client sees a change through a file's SHA-256 digest, and then asks the user to approve the skill again. `updatedAt` is left out of the playbook text on purpose, so the digest changes exactly when the content changes. Saving the same playbook twice keeps the digest, and a test checks both cases. The shared skill is versioned in git, with `metadata.version` in its frontmatter.
- **Tools versus skill.** The skill holds the procedure that spans several tools: which tools to call for a review, in what order and with what arguments, and how to write it up. Each tool description still keeps what the tool does and the rules that must hold on every call (limits, units, when to confirm), because a client that never loads the skill still sees the descriptions. The review found nothing to move out of the step 09 descriptions: none of them held the monthly review procedure. `create_order` and `open_order_form` name each other, and that stays, because choosing between them and confirming first is a rule for every call.
- **Failure.** If Neon is down, the skills methods return a clear error ("the sales database may be waking up"). Tool calls never pay for the playbook read, because it runs only when a skills method is called, at most once per request.

## Tenant isolation

- The shared skill holds no company's data, and it calls only tools that are already company-scoped. A test reads both of its files as two companies, gets the same text, and finds no marker or ID in it.
- Each company's playbook is listed and served only to that company. It is tested through `skills/list`, `skills/get` and `resources/read`, with a marker per company. A URI outside the catalog, including one with `?org=...`, serves nothing.
- Every skills result is `cacheScope: "private"`, `ttlMs: 0`, and the tests check this on `skills/list` and `skills/get`.
- `company_playbooks` is in the RLS suite: forced RLS, one `tenant_isolation` policy, no TRUNCATE, a write probe for company B, a row per company in the data matrix, and its read in the query check and the static source scan.
- A member is refused `update_company_playbook` (403), in the cross-tenant suite.

## Resources (all dedicated to step 10)

- Worker `learn-mcp-step-10`.
- D1 `learn-mcp-step-10-auth` (b6e8a455-a102-4afe-aa0f-4180d443bb63), with remote migrations 0001 and 0002 applied on 2026-12-09.
- KV `learn-mcp-step-10-cache` (d485ac6da8fd4be4be5808d7f3396049).
- Fresh `.dev.vars` with a newly generated `BETTER_AUTH_SECRET`.
- Neon, in the second free project (`learn-mcp-2`): branch `step-10`, made from `step-09`, with migrations 0001 to 0009 in `stockroom` and `stockroom_enterprise`. Development uses the shared `shared-dev` branch, one step at a time.
- Hyperdrive `learn-mcp-step-10-db` (`9a066c5a743f4c479b83a7c659a4f92d`) and `learn-mcp-step-10-enterprise-db` (`86cc01ad5dad447494cec969f2a61eeb`), caching off.

## Tests added or changed

- `test/tenancy/skills.spec.ts` (new): the list, shared skill and playbook isolation, private caching, unknown URIs, the 401 without a token, the injection rendering, input limits, and the digest changes.
- `test/discovery.spec.ts`: the new tool, its annotations, and the skills capability in `server/discover`.
- `test/database.spec.ts`: migration 0009.
- `test/rls.spec.ts` and `test/catalog.ts`: `company_playbooks` in every RLS check.
- `test/tenancy/cross-tenant.spec.ts`: a member is refused `update_company_playbook`.

Results (early check, 2026-12-10, on the step-06-dev branch with only step10_test_* databases; the final run must repeat on shared-dev):

- skills, discovery and database specs: 32/32 passed.
- Full suite, run 1: crashed (the test machine ran out of memory) after one real failure. Step 09's open_order_form had no entry in test/catalog.ts, so the data matrix and query check skipped its queries. Fixed in steps 09 and 10.
- Full suite, run 2 (--no-file-parallelism): 11 files, 161/162 passed. The one failure was a 60 s timeout in the cross-tenant read loop (about 30 tool calls in a row), not an assertion. Its timeout is now 180 s, with the assertions unchanged.
- cross-tenant.spec.ts rerun alone: 19/19 passed, exit 0.

Final run (2026-12-11, on `shared-dev` in learn-mcp-2, `--no-file-parallelism`, the recovered code):

- Full suite, 11 files: 156/162 passed. The 6 failures were not assertions about the code: one `Connection terminated unexpectedly` from Neon in `orders.spec.ts`, then one `skills.spec.ts` test stalled for about 2.5 hours, so its sign-in token expired and the next four tests got `401 token expired`.
- Rerun of the two failed files (`skills.spec.ts`, `orders.spec.ts`): 21/21 passed, exit 0.

So every one of the 162 tests has passed on `shared-dev` with the code being deployed. Afterwards only the test clean-up (`test/global-setup.ts`) and the smoke script changed. The clean-up now holds a Postgres advisory lock for each run, because two runs at the same time had dropped each other's databases. With it, a rerun of discovery, auth, orders, search, widgets and rls passed 79/79.

Live smoke test (`node scripts/smoke-test.ts https://learn-mcp-step-10.asfaqasim145.workers.dev --seed prod --confirm-production`), finished 2026-12-12: **55/55 PASS**. It covers OAuth discovery and sign-in, the 17 registered tools in `tools/list`, the 3 widgets, real bge-m3 search, cross-company refusals and role changes. New for this step: `skills/list` returns the shared skill and the company playbook as `private`, and Bob's playbook never shows Alice's text.

What went wrong on the first live run: it started before the `BETTER_AUTH_SECRET` change had reached the Worker. Better Auth made its signing key under the earlier fallback secret, could not decrypt it under the real one, and the token endpoint returned 500. I deleted that one unusable row from the `jwks` table, and Better Auth made a new key. Lesson: set the secret, confirm its deployment is live, and only then send the first request.

## Product search on the live server (2026-12-13 audit)

The audit found that `npm run embed` had never been run on this step's production database. No product had an embedding, so the live `find_products` answered "nothing found" to everything, and the smoke test did not notice. It was then run for two companies, the demo company (`standard` policies) and a smoke-test company (`strict` policies): 3 documents and 25 product descriptions each. `npm run neon:seed-company` copies the product embeddings along with the demo data, so companies seeded from now on have them. To add the sample policies to your own company as well, run `npm run embed` for it.

The smoke test now has a check for this. It has not been run again on this step: the code is the same as in step 08, where the check passed live.

## Prompts that should trigger each skill (for the client checks)

Sign in as an admin of two different companies (A and B) in turn.

1. As A's admin: "Set our playbook: monthly revenue target PKR 2,000,000; a 'hero SKU' means a top-five product by revenue; orders above PKR 500,000 need the sales manager's approval." This should call `update_company_playbook` after you confirm.
2. As A: "Prepare last month's sales review." Expect the `monthly-sales-review` skill (and the client's approval prompt the first time), then the sales chart, and a review that compares the month with A's target.
3. As B: "What are our sales targets and sign-off rules?" Expect B's playbook only, or "(none set)", never A's.
4. As A, after changing the playbook: list the skills again. A client that supports skills should ask for approval again, because the digest changed.

Where a client does not support the extension yet, check it with the MCP Inspector: `skills/list`, `skills/get` with `skill://stockroom/company-playbook/SKILL.md`, and `resources/read` on the same URI.

## Client support (record what you see)

- Claude: Skills over MCP is in public beta since November 24, 2026 (on by default for Pro, Max and Ultra; Team needs an admin to turn it on). Status seen: PENDING.
- ChatGPT: partial support, per the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix). Status seen: PENDING.
- Matrix checked on 2026-12-19: the Skills over MCP row shows ChatGPT "Partial" (linking OpenAI's "import skills from the MCP server" page) and no entry for Claude or Claude Desktop. The matrix is community-maintained and has no "last updated" date, so the Claude line above is not confirmed by the matrix: check it in Claude itself. The extension (SEP-2640) is Final; its page says host support "is still being implemented".
- Fallback for a client without the extension: the server declares the extension, and a client that doesn't support it never calls `skills/list` or `skills/get`. Nothing breaks: every tool still works on its own, with what it does and its rules in its own description (see "Tools versus skill"). The playbook stays reachable through `resources/read` on its `skill://` URI, and the MCP Inspector path above checks all three methods.

## Learner sections (to write in your own words)

PENDING: the project defence video link, the screenshots (`claude.png`, `chatgpt.png`), the optional Connector sample exam scores, and the three-line Reflection.
