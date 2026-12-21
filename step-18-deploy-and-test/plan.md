# Production plan: step 18

> **Status: written afterwards, waiting for the learner's approval.** The bootcamp added this file to the step in December 2026, when the environments and the pipeline were already coded. So this page describes what the code does today, and the learner decides whether it stands. Nothing is deployed yet.

**Approved by the learner:** PENDING (date, and any change you want)

## Environments

| | Development | Staging | Production |
| --- | --- | --- | --- |
| Worker | none, `cf dev` only | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| Address | `localhost:8787` | workers.dev | workers.dev, or a custom domain |
| Sign-in data (D1) | local | its own | its own |
| Business data (Neon) | branch `shared-dev` | branch `step-18-staging` | branch `step-18` |
| Hyperdrive | local | two configs | two configs |
| KV, Durable Objects, queues, Workflow | local | its own | its own |
| Daily sweep (cron) | local | no | yes |
| Secrets | `.dev.vars` | its own values | its own values |

No row, key, secret or setting is shared between two columns. All names and IDs are in `environments.ts`, and `cloudflare.config.ts` picks one by mode.

## Custom domain

The step asks for one. A domain has to be bought or already owned, so there is none for now: PENDING (learner: name a domain on your Cloudflare account, or accept the free `workers.dev` address and say so here). When there is one, change `origin` and `domains` in `environments.ts` together, and users must connect again, because the address is part of every sign-in token.

## From a push to production

1. Every push: architecture check, typecheck, all tests, retrieval question set.
2. A push to `main`: build both environments once, migrate and deploy staging, then the live isolation check there.
3. The release gate: the oracle comparison and the browser check on staging, `VERIFICATION.md` updated for that commit, and the review in `REVIEW.md` with no blocking finding.
4. The learner approves in GitHub Actions. The build from the same run goes live.

## What it costs

Nothing on the free plans, if the account has room: four Hyperdrive configs, two D1 databases, two Neon branches and one cron trigger.

## Going back

`RELEASE.md`, under "Roll back". A rollback returns the code, never rows or migrations, so each migration must also work with the version before it.

## Out of scope

Real customer data, a paid plan, and live payments.
