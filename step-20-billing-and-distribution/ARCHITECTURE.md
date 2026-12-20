# Architecture: the boundaries of this server

Coding agents write most of the changes to this server, and nobody reads every line. So this page names the few boundaries that every change must stay inside, and `scripts/check-architecture.sh` fails any change that crosses one. CI runs it on every push, and `npm run check:architecture` runs it here.

Status of the rules: **proposed by Claude from what the code does today. The learner decides each one** (see "Decisions" below).

## The shape

```text
Claude, ChatGPT
      │  OAuth token
      ▼
  src/app.ts ─── verifies the token, reads the role, builds one tenant context per request
      ▼
  src/guard.ts ─ one door for all tools: scope, rate limit, confirmation, log, audit
      ▼
  src/server.ts  the tools ──► features (orders, reports, imports, events, policies, ...)
                                   │ data.run(...)
                                   ▼
                              src/tenant.ts ─ picks the company's database
                                   ▼
                              src/db.ts ───── one transaction, with the company set ──► Neon

  src/queue.ts, src/event-delivery.ts, src/report-workflow.ts
      background work: no request and no token. Each re-checks the person, then uses the same
      tenant module as the tools.
```

## The rules

| # | Rule | Why | Checked by |
| --- | --- | --- | --- |
| 1 | Only `src/db.ts` uses the database driver (`pg`) | One place opens connections, sets timeouts and removes connection strings from errors | Script |
| 2 | Only `src/tenant.ts` calls `forTenant`. Everything else gets a `TenantData` and calls `data.run` | A feature cannot choose the wrong company or the wrong database | Script |
| 3 | Only `src/db.ts` sets the company of a transaction (`app.tenant_id`) | Row-level security is only as good as this one line | Script |
| 4 | Names that start with `org:` are built only by the helpers in `src/tenant.ts` and `src/identity.ts` | A key built by hand can land in another company's space | Script |
| 5 | Only `src/user-state.ts` and `src/usage.ts` open a Durable Object | Its name always comes from the verified company (and user) | Script |
| 6 | Only `src/app.ts` reads a secret from `env` | Everything else gets what it needs passed in, so a secret cannot end up in a log by accident | Script |
| 7 | No tool takes a company or a user ID as input | The model can be talked into sending another one | Script, and `test/discovery.spec.ts` on the real schemas |
| 8 | Only `src/cimd-fetch.ts`, `src/webhook.ts`, `src/stripe.ts` and `src/email.ts` call other servers | The first two check the address first. The third calls one fixed address, `api.stripe.com`. src/email.ts calls one fixed address, `api.brevo.com` (the verification email, step 07) | Script |
| 9 | Widgets import nothing from the server | Their code runs in the user's browser | Script |
| 10 | Widgets never insert HTML | Names come from people, and could hold page code | Script |
| 11 | Every tool has an entry in `POLICY` (`src/guard.ts`) | Somebody decided its scope and whether it asks first | The server does not start without it |
| 12 | Every query names the company, as well as row-level security | Two independent guards for the rule that matters most | `test/rls.spec.ts` |

## Changing a rule

A rule and the code it governs never change in the same commit. Otherwise an agent that cannot keep a rule can remove it, and the check stays green.

1. Say why the rule is wrong, in an issue or in `NOTES.md`.
2. Change this page and the script, alone, and have a person approve it.
3. Then change the code.

## What the check cannot see

It searches text, line by line. It misses a driver that is reached under another name, a statement spread over several lines, and wrong code inside a file that a rule allows. The top of the script has the full list. The tests cover the behaviour behind rules 1 to 5: `test/rls.spec.ts` and `test/tenancy/`.

## Decisions (to be confirmed by the learner)

| # | Keep, change or drop? | Reason |
| --- | --- | --- |
| 1 to 12 | | |
