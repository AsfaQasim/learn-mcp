Live URL: PENDING (not deployed yet).

# Step 17 notes: testing and observability

Status (20 December 2026): the code is written and every test passes on it: the typecheck and all 27 test files in the Workers runtime, including the cross-tenant suite, row-level security and every isolation file. `npm run build` passes. It is **not deployed yet**: it needs its own Neon branch, D1, KV and Hyperdrive configs, and the second Cloudflare account has no Hyperdrive room left. CI on GitHub passes (commit `20b494b`, 21 December 2026). The eval pass (`evals/RESULTS.md`) and the live telemetry check need the deploy.

## What this step adds

- **Tests in CI** (`.github/workflows/step-17-tests.yml` at the repo root). Every push that touches this folder runs the architecture check, the typecheck, the whole test suite (the cross-tenant tests included) and the retrieval question set. The workflow holds no secret: Postgres with pgvector runs beside the tests, and a deterministic test embedder replaces Workers AI.
- **Evals** (`evals/`): 30 requests as a user would type them, each with the tool, the arguments and the widget that are right. [evals/RESULTS.md](evals/RESULTS.md) holds the results for each client.
- **Logs and traces.** One log line and one span for every tool call, spans for database transactions, embeddings and queue messages, and one request ID that links them with the audit log. [OBSERVABILITY.md](OBSERVABILITY.md) says where to look when something breaks.
- **An architecture check.** [ARCHITECTURE.md](ARCHITECTURE.md) lists the boundaries, and `scripts/check-architecture.sh` fails a change that crosses one.

## How to run it

```bash
cd step-17-testing-and-observability
npm install
# .dev.vars (from .dev.vars.example) and .env.neon (from .env.neon.example), both git-ignored
npm run neon:migrate -- dev        # migrations on the development branch
npm run neon:connector -- dev      # a password for the role the Worker uses
npm run typecheck
npm test                           # makes its own database on the development branch and drops it
npm run check:architecture         # the boundaries in ARCHITECTURE.md
npm run eval:retrieval             # the retrieval question set with the test embedder
npm run db:migrate:local           # the local sign-in database
npm run dev                        # the Worker on this computer, at /mcp
```

Production, only with approval: `npm run neon:migrate -- prod --confirm-production` first, then `npm run deploy`, then `npm run smoke -- <url>`.

## Outages and refusals are now different in the logs

Until step 16, a tool that could not reach the database was logged as `refused`, the same as a rule that said no. Only one of the two should wake somebody up. Such a call is now logged as `error`, with `errorType` naming what was down (`database`, `user_state`, `embedding`). The user sees the same message as before.

## The deliberate driver import

Planted in a scratch copy of the code, as the first line of `src/orders.ts`:

```ts
import { Client } from "pg";
```

`npm run check:architecture` then failed (exit code 1) with:

```text
CROSSED  1. Only src/db.ts uses the database driver
         src/orders.ts:1:import { Client } from "pg";
```

Without the planted line, all ten scripted rules hold. The check was also wrong twice while it was being written: it flagged comments that mention a rule, and methods that are only named `fetch`. Both are fixed in the script, and the rules did not change.

## The automated eval run

`npm run evals` (`scripts/evals.ts`) sends the prompts to Claude through the Claude API, in two ways: choosing a tool only, and with the API's MCP connector against a live server.

It has not been run, because it needs paid Claude API credits and this work is done without new spending. As the checklist allows, the complete manual pass in both clients replaces it.

## Tests

- `test/observability.spec.ts` (new): the outcome of each kind of failure, and that a log line holds the IDs and nothing personal.
- The rest of the suite comes from the earlier steps.

Results: every test file passes, on this PC and in CI on GitHub (commit `20b494b`, 21 December 2026). The levels of verification are in [VERIFICATION.md](VERIFICATION.md): 1 and 2 have run, 3 (browser) and 4 (business oracle) are PENDING.

## Resources (all dedicated to step 17)

Still to be created: a Neon branch `step-17` from `step-16`, a D1 database, a KV namespace, three queues, two Hyperdrive configurations (caching off) and the Worker. The IDs in `cloudflare.config.ts` are placeholders until then.

## To do by the learner

1. Decide each rule in `ARCHITECTURE.md` (keep, change or drop, with a reason).
2. Run the 30 prompts in Claude and in ChatGPT, and fill in `evals/RESULTS.md`.
3. After the first push, check that the `step-17 tests` workflow passes under **Actions** on your fork.
4. Save `claude.png` and `chatgpt.png`: passing CI, the eval results and a trace of one tool call.

## Reflection (to be written by the learner)

1. What I learned:
2. What was hard and how I got past it:
3. What I will learn next on my own:
