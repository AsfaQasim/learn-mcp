# Release checklist

## Once, before the first release

For **staging** first, then the same for production. The learner does the steps marked ✋.

1. ✋ Neon: a branch `step-21-staging` (and `step-21`) in the capstone's own project. Put the owner's pooled string in `.env.neon`.
2. `npm run neon:migrate -- staging`, then `npm run neon:connector -- staging`. Production also needs `--confirm-production`.
3. D1: `npx cf d1 create` for `learn-mcp-step-21-staging-auth` (and `learn-mcp-step-21-auth`). Put the IDs in `environments.ts` and in the `db:migrate:*` scripts, then run those scripts.
4. ✋ Hyperdrive: `npm run hyperdrive:create -- --staging`, in your own terminal because the request holds a password. Put the ID in `environments.ts`. One config per environment.
5. ✋ Secrets: `npx cf workers secrets update BETTER_AUTH_SECRET --worker learn-mcp-step-21-staging`, and the same for `CONFIRMATION_KEY`. New random values for each environment.
6. ✋ GitHub: environments `staging` and `production`, with yourself as required reviewer of `production`. Secrets `CLOUDFLARE_API_TOKEN`, `STEP_21_NEON_STAGING_URL` and `STEP_21_NEON_PROD_URL`, and `ANTHROPIC_API_KEY` if you want the automated evals. Then the variable `STEP_21_DEPLOY` = `on`.

## Each release

- [ ] The version is raised in `package.json` and `src/server.ts`.
- [ ] A new migration also works with the code that is live now. The database goes first, and a rollback does not undo it. Removing a column takes two releases.
- [ ] No Durable Object class is added, renamed or deleted together with other changes.
- [ ] Push to `main`. The workflow `step-21 release` tests, builds both environments, and deploys staging.
- [ ] Each line of the live check on staging says `PASS`.
- [ ] The evals ran, or the manual pass in `evals/RESULTS.md` is newer than the last change to a tool's text.
- [ ] You tried one question and one change on staging in Claude.
- [ ] `npm run oracle -- <staging origin> --seed staging` matches, the browser check on staging was repeated as a test user, and `VERIFICATION.md` names this commit.
- [ ] You approve `production`. The files that go live are the ones from this run.
- [ ] For 15 minutes, look at the logs: `tool_call` with outcome `error`, and answers 401, 403 and 500.

## Roll back

When customers are affected, roll back first and look for the cause later.

1. `npx cf workers deployments list --worker learn-mcp-step-21`, and note the last good version.
2. Send all traffic to it:

   ```bash
   npx cf workers deployments create --worker learn-mcp-step-21 --strategy percentage --versions '[{"version_id":"<GOOD>","percentage":100}]'
   ```

3. `curl -s -o /dev/null -w '%{http_code}' https://learn-mcp-step-21.asfaqasim145.workers.dev/mcp` answers `401`, and one question works in Claude.
4. Write below what happened, and fix it on `main`.

A rollback does not undo rows, migrations or secrets.

## Releases

None yet.
