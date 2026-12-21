**Live MCP URL:** https://learn-mcp-step-08.asfaqasim145.workers.dev/mcp (Worker `learn-mcp-step-08`, version `72bc0555-f4bf-43b4-92b4-adf9c15349c1`, deployed 2026-12-21)

Live smoke test, 2026-12-21: 23 of 23 checks pass. The demo-data, member, role-change and removal checks were not run this time. Invitations need a verified email, and no email provider is set up yet, so new members can't join a company on the live server (PENDING). Older results below were recorded on earlier versions.

# Step 08 notes: search by meaning with pgvector

Status: deployed and verified live on 2026-12-11 (smoke test 45/45, real bge-m3). Learner evidence below is still PENDING.

## What this step adds

- Migration `0008_semantic_search.sql`: the pgvector extension, `policy_documents` and `policy_passages` (company in every key, forced row-level security, TRUNCATE revoked), a description for each sample product and a `description_embedding` column, and HNSW cosine indexes.
- Sales policies for two companies in `db/policies/`: `standard` (salesperson discount limit 10 percent) and `strict` (5 percent), with discounts, returns and credit terms as five numbered rules each.
- Tools: `search_sales_policy` (up to three rules with document, line and similarity, or `abstained: true`), `find_products` (products by meaning) and `add_policy_document` (admins only, one transaction).
- `src/embed.ts`: bge-m3 through the `AI` binding, which fails unless every vector has 1,024 numbers, plus a deterministic test embedder chosen by `EMBEDDINGS_MODE`.
- `npm run embed`, `npm run eval:retrieval`, `npm run neon:explain`, and the CI workflow `.github/workflows/step-08-retrieval.yml`.

## Resources (all dedicated to step 08)

| Resource | Name | State |
| --- | --- | --- |
| Worker | learn-mcp-step-08 | deployed 2026-12-11, version `6d1ce269`, `EMBEDDINGS_MODE=real` |
| D1 (sign-in) | learn-mcp-step-08-auth | created; remote migrations 0001 and 0002 applied 2026-12-10 |
| KV (tenant cache) | learn-mcp-step-08-cache | created |
| Neon production | branch `step-08` (parent `step-07`, reset from parent), databases `stockroom` and `stockroom_enterprise` | migrations 0001 to 0008 in both; connector `stockroom_app` (NOBYPASSRLS) with its own password |
| Neon development | the shared `step-07-dev` branch (no step-08-dev, to stay within 10 branches) | tests create and drop their own `step08_test_*` databases |
| Hyperdrive | `learn-mcp-step-08-db` (`fc228460390b4649b7760d03f4e94455`) and `learn-mcp-step-08-enterprise-db` (`6afe730089f0465d8afac664297235c0`) | connector role, query caching off |
| Workers AI token | in git-ignored `.env.ai` | created by the learner; verified 2026-12-11 (bge-m3 returns 1,024 dimensions) |

## Retrieval results

| Embedder | Threshold | Found in top three | Correct abstentions | Evidence |
| --- | --- | --- | --- | --- |
| test (word hashing, CI) | 0.20 | 7/10 | 2/2 | `npm run eval:retrieval`, run locally on 2026-12-08 |
| bge-m3 (real) | 0.50 | 10/10 | 2/2 | `npm run eval:retrieval -- --real --sweep`, run on 2026-12-11 and again on 2026-12-16 with the same result; recorded in `evals/baseline.json` with `--update-baseline` |

The test embedder matches shared words, not meaning. Its three misses are paraphrases with no word in common with the rule ("send back a sealed carton" against "return unopened products"). That is the gap a real embeddings model should close. CI uses the test embedder only as a regression bar for the pipeline. The threshold for bge-m3 was chosen from the `--sweep` table; the reason is recorded below.

Threshold chosen for bge-m3: **0.50** (unchanged in `src/embed.ts`). The sweep found every expected rule from 0.10 to 0.60 and abstained on both off-topic questions from 0.50 to 0.80, so 0.50 to 0.60 is the safe band. The weakest correct match scored 0.621 and the highest-scoring off-topic question 0.453, so 0.50 leaves a margin on both sides. At 0.65 one rule is missed (9/10), at 0.75 all of them are.

bge-m3 closes the test embedder's gap: the paraphrase "send back a sealed carton" now finds `returns:1` at 0.621.

## CI

The first run of the workflow on GitHub (2026-12-11) failed at `npm ci`, before the question set ran. `package-lock.json` had been written on Windows without the packages that other systems need (esbuild for Linux and others), so the install worked here and not there. The lock file was completed on 2026-12-13, with no change to any version. An install as Linux sees it, and `npm run eval:retrieval`, both pass locally (7/10 found, 2/2 abstentions, the recorded bar). The next push shows whether it passes on GitHub.

## Product search on the live server (2026-12-13 audit)

The audit found that `npm run embed` had never been run on this step's production database. No product had an embedding, so the live `find_products` answered "nothing found" to everything, and the smoke test did not notice. It was then run for two companies, the demo company (`standard` policies) and a smoke-test company (`strict` policies): 3 documents and 25 product descriptions each. `npm run neon:seed-company` copies the product embeddings along with the demo data, so companies seeded from now on have them. To add the sample policies to your own company as well, run `npm run embed` for it.

The live smoke test now checks this, and passed 46/46 on 2026-12-13.

## Search by words beside search by meaning

`npm run compare:search -- prod --org demo-stockroom --confirm-production` on 2026-12-13, with real bge-m3 and Postgres full-text search:

| Question | By words, first hit | By meaning, first hit |
| --- | --- | --- |
| What is SKU-007? | SKU-007, right | Shampoo at 0.276, below the threshold: abstains |
| How much does SKU-012 cost? | SKU-012, right | Shampoo at 0.330: abstains |
| Do we still sell SKU-020? | SKU-020, right | Shampoo at 0.316: abstains |
| something to clean greasy pans | Dish Soap Bar; misses the dishwashing liquid | Dish Soap Bar 0.651, then Dishwashing Liquid 0.596 |
| a drink for after meals | Green Tea | Green Tea 0.612 |

Rerun on 2026-12-18 with the same results; the full output is in `evals/compare-search-prod.txt`.

What it shows:

- **A code has no meaning to embed.** Search by words found all three codes, and search by meaning found none. The threshold kept it from suggesting a wrong product.
- **The policy question set gains nothing from words.** It has no code in it, and search by meaning already finds 10 of 10. So there is no hybrid search for policies.
- **Open: looking up a product by its code.** No tool does this today: `find_products` abstains, and its description tells the model to use it for needs, not codes. Matching an exact SKU would be enough, without full hybrid search. It is not built.

## How to run it

```bash
cd step-08-semantic-search-pgvector
npm install
# .env.neon (git-ignored): owner strings for this step's production branch and the development branch (see .env.neon.example)
npm run neon:migrate -- dev           # migrations, shared and enterprise databases on the development branch
npm run neon:connector -- dev         # stockroom_app can log in
npm run embed -- dev                  # product and policy embeddings (real bge-m3 needs .env.ai)
npm run eval:retrieval                # the question set with the test embedder, as CI runs it
npm test                              # its own databases on the development branch, dropped at the end
npm run typecheck
npm run db:migrate:local && npm run dev   # the Worker locally, at /mcp
```

Production (only with approval): `npm run neon:migrate -- prod --confirm-production`, `npm run neon:connector -- prod --confirm-production`, `npm run hyperdrive:create -- --confirm-production`, the new IDs in `cloudflare.config.ts`, then `npm run deploy` and `npm run smoke -- <url> --seed prod --confirm-production`.

## Test results (real Postgres on the shared `step-07-dev`, `--no-file-parallelism`)

| Run | Date | Result | Notes |
| --- | --- | --- | --- |
| Full suite, 9 files | 2026-12-11 | 145/146 passed, 33 min | 1 failure: cross-tenant "no read tool returns the other company's marked names" timed out at 60 s (about 30 tool calls in a row). Timeout raised to 180 s, as in steps 09 and 10; assertions unchanged |
| `test/tenancy/cross-tenant.spec.ts` rerun | 2026-12-11 | 18/19 passed | the fixed test passed; 1 different test failed on `Connection terminated unexpectedly` (network), and it had passed in the full run |

Every one of the 146 tests has passed on real Postgres in at least one run. **Outstanding:** one clean run of `test/tenancy/cross-tenant.spec.ts` with no network failure.

## Live smoke test

`node scripts/smoke-test.ts https://learn-mcp-step-08.asfaqasim145.workers.dev --seed prod --confirm-production` on 2026-12-11: **45/45 PASS**, including real bge-m3 through the Worker's AI binding: `add_policy_document` stored 2 rules, `search_sales_policy` cited `smoke-returns` line 1 for a paraphrased question, an off-topic question abstained (best similarity 0.449, below 0.50), and Bob's company never saw Alice's policy. OAuth discovery, the 15 tools, cross-company refusals and role changes on the same token all passed.

The first smoke run had 4 failures, all in the search tools: the `step-08` branch had been reset from its parent a second time after migration 0008 was applied, so `policy_passages` and the `vector` extension were gone. 0008 was re-applied and the second run passed 45/45.

## The dedicated tier in production (2026-12-18)

The production tenant directory was empty, so the dedicated tier had been proven only by the local cross-tenant suite. With the learner's approval, two new synthetic companies were signed up through the live OAuth flow: **E** on the dedicated tier (`npm run neon:provision -- prod --org <E> --tier dedicated --confirm-production`) and **S** on the shared tier. **25/25 checks passed** (full output: `.coordinator/evidence/step08-enterprise-prod-2026-12-18.txt`):

- `npm run embed -- prod --org <E> --policies strict --confirm-production` embedded 3 documents (15 passages) and 25 product descriptions with real bge-m3 **into `stockroom_enterprise`** (0 in the shared database). For S with the standard set, they went into `stockroom` (0 in the dedicated one). The script follows the tenant directory, as the Worker's router does.
- `search_sales_policy` through the live Worker cited 3 passages for each company, every one stored for that company in its own database.
- Which database answered the other tools: `create_order` by E added one order to `stockroom_enterprise` only, and S's to `stockroom` only. E's 50 listed orders were all E's dedicated customers, and neither company saw the other's names in six read tools.
- No token or a tampered token got 401, and E naming S's company in a tool was refused.
- No pre-existing company's rows changed (35 company-table counts compared).

## Index and EXPLAIN

`npm run neon:explain -- prod --org <smoke-test company> --confirm-production` on 2026-12-11, with 2 passages for that company: the planner used a **Bitmap Index Scan on `policy_passages_pkey`** (`org_id = ...`), then sorted by `embedding <=> query` in memory (quicksort, 25 kB), execution 0.207 ms. It did **not** use the HNSW index, even with sequential scans discouraged: at a few passages per company, filtering by company through the primary key and sorting is cheaper. HNSW starts to pay off at tens of thousands of rows per search.

Rerun on 2026-12-18 for the company with the most passages (17, in 4 documents): the same plan, **Bitmap Index Scan on `policy_passages_pkey`**, a top-N heapsort of the 17 rows, and no HNSW index, with or without sequential scans; 0.19 ms once cached. The full plans are in `evals/explain-prod.txt`.

When it starts to matter, and one catch: HNSW searches the nearest vectors across all companies first and applies the company filter after, so at scale a search for one company could get back too few of its own rows and abstain wrongly. Before relying on the index, turn on pgvector's iterative scan (`SET hnsw.iterative_scan = relaxed_order`) or partition by company.

## Cost estimate (to check against real sizes in Phase 3)

- **Storage.** A `vector(1024)` is 4 bytes × 1,024 + 8 = about 4.1 KB per row, and the HNSW index adds roughly as much again. That makes about 10 MB per 1,000 passages, against Neon Free's 1 GB per project. Check it with `pg_total_relation_size('policy_passages')`.
- **Workers AI.** bge-m3 costs 1,075 neurons per million input tokens ($0.012 per million on Workers Paid; Cloudflare pricing page, checked 2026-12-08). 1,000 passages of about 40 tokens each is about 40,000 tokens, or about 43 neurons. One search question is about 20 tokens. Workers Free includes 10,000 neurons a day, about 9 million tokens, so this step costs $0.

## Learner sections (to write in your own words)

- Done when: PENDING
- Client testing (Claude, ChatGPT): PENDING. Screenshots `claude.png` and `chatgpt.png` must show a cited answer and an abstention.
- Project defence video link (milestone step): PENDING
- Reflection (three lines: what I learned, what was hard and how I got past it, what I will learn next on my own): PENDING
