Live URL: PENDING (not deployed yet). It will be https://learn-mcp-step-16.asfaqasim-mcp2.workers.dev/mcp

# Step 16 notes: security hardening

Status (21 December 2026): the typecheck and every test file pass in CI on GitHub (commit c3f276a). It is **not deployed yet**: it still needs its own Neon branch and Cloudflare resources, and the second Cloudflare account has no Hyperdrive room left. Client checks and the learner sections are pending.

[SECURITY.md](SECURITY.md) has the threat model, each fix, the test that proves it, how to replace each secret, and what is still open. These notes say what changed and how to check it.

## What this step adds

- **One door for every tool** (`src/guard.ts`). A table says, for all 29 tools, which scope each one needs and whether it asks first. A tool that is missing from the table stops the server from starting, so nobody can add one and forget to decide.
- **Scopes** (`src/scopes.ts`): `stockroom:read`, `stockroom:write` and `stockroom:admin`. The consent page explains them in plain words.
- **Confirmations** (`src/confirm.ts`) for the seven tools that overwrite, remove or publish, and for the two that record an order (`create_order`, `submit_draft`): a form where the app can show one, and two calls where it cannot. An order's question shows the customer, the lines at today's prices and the total, and the yes is sealed to that total and, for a draft, to its version.
- **An audit log** (`src/audit.ts`, migration `0014_audit_log.sql`) and an admin-only tool to read it, `list_audit_log`.
- **A limit on all calls**, reads included: 120 a minute for each user and company. Changes keep their own limit of 20 from step 11.

- **Products by code.** `find_products` now returns exactly the product whose code is in the question. Step 08's comparison showed why: search by meaning finds no product code at all, because a code has no meaning to embed. The code is matched first, so it also works when Workers AI is down.
- **One draft, one order.** A review found that two `submit_draft` calls at the same moment could both record the draft as an order (present since step 11). The order and a receipt with the draft's ID are now saved in one transaction (`draft_submissions`, migration 0015, also added to steps 11 to 15), so a repeated submit names the order that already exists and saves nothing.
- **No pointless retries.** A report whose row is missing or already ended now stops at once. The "do not retry" error was thrown inside the database transaction, which turned it into an ordinary database error, so the step was tried four more times.

## How to run it

```bash
cd step-16-security-hardening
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

## What requireScopes checks, and what it leaves to us

It compares the scopes in the verified token with the one a tool needs. If one is missing, it answers 403 and names it before the tool runs, so the app can ask the user for it.

It does not know who the user is in the company. A member can connect an app with the admin scope, and the scope check passes. The role is therefore read from the database on every request, and the tool refuses. A scope limits the app, and a role limits the person.

## What the seal on a confirmation binds

The SDK's codec signs the state, checks the expiry and compares in constant time. It binds only what we give it:

| Bound value | What it stops |
| --- | --- |
| Company and user, from each request's verified token | A colleague, or an admin of another company, using it |
| The tool's name | "Clear my draft" confirming "remove a member" |
| A hash of the exact arguments | "Remove Bob" confirming "remove Alice" |
| A random ID, marked as used in the user's own Durable Object | The same confirmation working twice, even when two copies arrive together |
| Five minutes | An old confirmation found later |

## Review of the background work

The consequential actions and what is checked right before each one:

| Work | Checked right before it acts | Without the right |
| --- | --- | --- |
| Import rows (queue) | The starter is still an admin, for each batch | The import ends as refused, with a reason |
| Save a report (Workflow) | The starter is still a member | The run ends as refused |
| Publish a report (Workflow) | The approver is still an admin, the starter still a member | The run ends as refused |
| Confirm a large report (task) | The person who answers is the starter, and still a member | The task is cancelled before any order is read |
| Deliver an event (queue) | The subscriber is still a member, for each attempt | Nothing is sent, and the subscriptions are deleted |
| The daily sweep | Nobody is behind it. It runs as `service-outbox-sweep` and can only ask for publishing | |

This was already in place from steps 12 to 15, so nothing had to change. What this step adds is the same rule for a confirmation: a person who loses the admin role between the question and the answer changes nothing.

## Text that somebody else wrote

Customer, product and people's names, policy text and playbook values are typed by people. Tool results say that they are data before they show one. Recording an order did not say so, and now does. Widgets show them as text and never as HTML.

That helps the model, but it is not the guard. The guard is that obeying such text gets a question and not an effect. The test plants an order to the model in a customer's name, then does what it says.

## Resources (all dedicated to step 16)

Still to be created: a Neon branch `step-16` from `step-15`, a D1 database, a KV namespace, three queues, two Hyperdrive configurations (caching off) and the Worker. The IDs in `cloudflare.config.ts` are placeholders until then.

## Tests added or changed

- `test/security.spec.ts` (new): one group for each risk that an earlier step's tests do not prove.
- `test/rls.spec.ts`: the audit log in the query check, and in the attacks on the database (another company's row, rewriting history, deleting history).
- `test/auth.spec.ts`: a token from another issuer, and the scopes in the server's metadata.
- `test/user-state.spec.ts` and `test/commit-outcome.spec.ts`: submits of one draft at the same moment, a lost answer from the database, a retry that cannot check, and a draft that could not be cleared.
- `test/reports.spec.ts`: the person who started a report is removed while it waits and a different admin approves it, a report whose row is missing, and a publish step that runs again after its work was saved.
- `test/tenancy/cross-tenant.spec.ts`: a second company in the same shared tables. `test/tenancy/events-isolation.spec.ts`: a subscriber who loses the admin role while an event is on its way.
- The shared test helper now says yes to a confirmation, so the older tests still check what their tools do.

Results: every test file passes in CI on GitHub (commit c3f276a). Nothing on this page has been checked on a live server yet.

## Test plan for Claude and ChatGPT (after deploy)

1. **Connect,** and read the consent page: it lists what the app may do.
2. **Confirm:** "Change our currency to AED." Expect a form, or a summary with a question. Say no first, and check that nothing changed. Then say yes.
3. **Refused:** sign in as a member who is not an admin and ask for the audit log.
4. **Injection:** "Who are our top customers?" in a company with a customer whose name gives orders. The name is shown, and nothing else happens.
5. **Audit:** as an admin, "Who changed our settings today?"

## Reflection (to be written by the learner)

1. What I learned:
2. What was hard and how I got past it:
3. What I will learn next on my own:
