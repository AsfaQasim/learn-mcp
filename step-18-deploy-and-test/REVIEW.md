# Review rules for each release

> **Status: draft by Claude, waiting for the learner's approval.** Until then no release is reviewed with it. Approved: PENDING (learner, date)

Read the difference between the live commit and the one to be released. Mark each finding:

- **Blocking**: a customer could be harmed, or a promise below is broken. No production deploy while one is open.
- **Important**: fix it in this release, or write down why not and when.
- **Minor**: fix it when convenient.

## The rules

1. **It does what the approved plan says, and nothing else.** Every changed file belongs to this release. A change outside `plan.md` is blocking until the learner approves the changed plan.
2. **Tenant isolation.** The company comes only from the verified token. Every query names the company, and row-level security is forced on every business table. Every message, run and event carries the tenant envelope. The cross-tenant suite passes, and so does the live check on staging. Any doubt here is blocking.
3. **Permissions.** Each new or changed tool has an entry in `POLICY`: its scope, its role, and whether it asks first. Background work checks the person's role again right before it acts.
4. **Secrets.** None in the code, the config, a log line, an error or a test. New secrets are listed by name only.
5. **Architecture.** `npm run check:architecture` passes, and no rule in `ARCHITECTURE.md` changed together with the code it governs.
6. **Tools as prompts.** Names, descriptions, input limits and annotations are still true. After a change to one, the evals ran again.
7. **Data.** Each migration also works with the code that is live now.
8. **Evidence.** `VERIFICATION.md` names exactly the commit being released, all four levels are filled in, and each mismatch is explained.

## Findings

| Release | Commit | Finding | Mark | What was done |
| --- | --- | --- | --- | --- |
| PENDING | | | | |
