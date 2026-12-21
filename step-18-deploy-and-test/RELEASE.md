# Release checklist

One page per release: copy the list into the release's section at the end and tick it there.

## Before

1. **Version.** Choose the next number (`CHANGELOG.md` has the rules). Change it in `package.json` and in `src/server.ts`, and write the changelog entry in words a customer understands.
2. **Database.** Is there a new migration? It must work with the code that is live now, because the database is migrated first and a rollback goes back to the old code, never to the old tables. Adding a table or a nullable column is safe. Renaming or dropping takes two releases.
3. **Durable Objects.** Does this release add, rename or delete a Durable Object class? Then it can't be rolled back past this point and can't be rolled out gradually. Release that change alone.
4. **Push to `main`.** The `step-18 release` workflow tests, builds both environments, deploys staging, and runs the live isolation check and the evals there.

## Verify and review

These are the release gate. They use staging, and nothing goes to production before both are done.

- Run `npm run oracle -- <staging origin> --seed staging`, repeat the browser check on staging as a test user, and update `VERIFICATION.md` for the commit being released.
- Review the release with [REVIEW.md](REVIEW.md) against the approved [plan.md](plan.md). Any blocking finding stops the release. After a fix, rerun the checks it affects.

## Approve

5. Open the waiting run under **Actions**. Read the staging job: every isolation check must say `PASS`.
6. If the evals did not run (no API key), check that the manual pass in `evals/RESULTS.md` is newer than the last change to a tool name, description or schema.
7. Try one read and one write yourself on staging, in Claude.
8. **Review deployments → production → Approve.** The build that goes live is the one made in this run.

## Gradual rollout (for a risky change)

Instead of approving, upload the new version without traffic, then give it a share:

```bash
npm run build:production
npx cf workers versions create --prebuilt --tag <version>
npx cf workers deployments create --worker learn-mcp-step-18 --strategy percentage --versions '[{"version_id":"<OLD>","percentage":90},{"version_id":"<NEW>","percentage":10}]'
```

Watch for 15 minutes, then 50, then 100. `versions create` does not change triggers: after a change to queues, cron or Workflows, finish with `npx cf workers triggers deploy --mode production`. Both versions use the same database and the same Durable Objects, so the rules in "Before" apply twice as much here.

## After

Watch these for 15 minutes, then once more the next morning (`OBSERVABILITY.md` has the queries):

| Look at | Worry when |
| --- | --- |
| Log lines `tool_call` with outcome `error` | any `errorType` that was not there before |
| Outcome `refused` | a jump: a description may be sending the model to the wrong tool |
| Duration of `tool_call` | the slowest 5 percent doubled |
| Responses 401 and 403 | a jump: sign-in or scopes broke |
| Queues in the dashboard | a growing backlog, or anything in the dead-letter queue |
| Workflow instances | runs that fail or restart |

## Roll back

Roll back first and look for the cause later when customers are affected.

1. List the versions: `npx cf workers deployments list --worker learn-mcp-step-18`, and note the last good version ID.
2. Send all traffic to it:

   ```bash
   npx cf workers deployments create --worker learn-mcp-step-18 --strategy percentage --versions '[{"version_id":"<GOOD>","percentage":100}]'
   ```

3. Check: `curl -s -o /dev/null -w '%{http_code}' https://learn-mcp-step-18.asfaqasim-mcp2.workers.dev/mcp` answers `401`, and one read works in Claude.
4. Write down what happened in the release's section, then fix it on `main` like any other change.

What a rollback does **not** undo: rows written in Neon, D1 or Durable Objects, migrations, secrets, queue settings and cron triggers. It is refused across a change of Durable Object classes.

## Releases

### Practice rollback (PENDING: after the first two production deploys)

| Step | Time | Version ID | Result |
| --- | --- | --- | --- |
| Live before | | | |
| Second release deployed | | | |
| Rolled back | | | |
| `/mcp` answers, one read works | | | |
| Second release live again | | | |
