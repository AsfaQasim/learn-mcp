Live URL: PENDING (not deployed yet).

# Step 18 notes: deploy and test

Status (21 December 2026): built and tested, **not deployed**. The typecheck, the architecture check and every test file pass, on this PC and in CI on GitHub (commit c3f276a). The deploy jobs of the pipeline and the cross-client test plan have not run, because staging and production need Hyperdrive configs that the account has no room for.

## What this step adds

- **Three environments** in one file, [environments.ts](environments.ts): development, staging and production. `cloudflare.config.ts` reads the mode (`cf deploy --mode staging`), so a deploy can only pick a whole environment, never a mixture. Each has its own Worker, D1 database, KV namespace, Neon branch, Hyperdrive configurations, queues, Workflow and secrets.
- **A release pipeline**, `.github/workflows/step-18-release.yml` at the repo root: tests, then one build per environment, then staging, then the live isolation check and the evals against staging, then production after a person approves it.
- **[RELEASE.md](RELEASE.md)**: the release checklist, a gradual rollout, what to watch, and the rollback.
- **[TEST-PLAN.md](TEST-PLAN.md)**: 30 prompts that cover all 29 tools and the four widgets, plus isolation, roles and themes, for three clients.
- **`test/environments.spec.ts`**: fails when two environments share a name or an ID, or when development could be deployed.

## How to run it

```bash
cd step-18-deploy-and-test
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

Production and staging, only with approval: `npm run neon:migrate -- prod --confirm-production` first, then `npm run deploy:staging`, the checks in [RELEASE.md](RELEASE.md), and `npm run deploy:production`.

## Choices

- **No custom domain.** A domain costs money, and the free `workers.dev` address does the same job for this step. With a domain, `origin` and `domains` in `environments.ts` change together, and `BETTER_AUTH_URL` follows from them.
- **Production is built from the same commit as staging, in the same run.** The artifact that production deploys is made before staging is tested, so nothing can change between the two.
- **Evals in the pipeline need a paid API key.** Without one the pipeline says so in a warning and does not pretend they passed. `RELEASE.md` then asks for the manual pass before anyone approves.
- **Only production has the daily cron trigger**, because a free account has five.

## What has to be set up once

| Where | What |
| --- | --- |
| Neon | branches `step-18` and `step-18-staging`, made from `step-17` |
| Cloudflare | two of each: D1 database, KV namespace, Worker, and two Hyperdrive configurations (caching off) per Worker. Their IDs replace the placeholders in `environments.ts` and `package.json` |
| GitHub, Settings, Environments | `staging`, and `production` with yourself as a required reviewer |
| GitHub, secrets | `CLOUDFLARE_API_TOKEN`, `NEON_STAGING_POOLED_URL`, `NEON_PROD_POOLED_URL`, and `ANTHROPIC_API_KEY` if there is one |
| GitHub, variables | `STEP_18_DEPLOY` = `on`. Until then the pipeline only tests and builds |

## To do by the learner

1. Set up the table above.
2. Run the pipeline twice, then practise one rollback and fill in its table in `RELEASE.md`.
3. Run `TEST-PLAN.md` in Claude and ChatGPT, and save `claude.png` and `chatgpt.png`.
4. Record the project defence (milestone step).

Defence video: PENDING

## Reflection (to be written by the learner)

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
