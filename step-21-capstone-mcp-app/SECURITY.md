# Security of Stockroom Inventory

## What we protect, and from whom

| Worth protecting | Who may try |
| --- | --- |
| A company's stock, costs, suppliers and orders | Another company on the same server |
| The right to commit money: approving an order | Staff, or a model that was talked into it |
| True stock numbers | Somebody who hides a loss, or a call that is sent twice |
| Sign-in tokens and the two server keys | Anyone who reads logs, errors or the repository |


We trust the sign-in token (after checking it), the role in the sign-in database, and the code. We do not trust the model's arguments, any text that people typed, or an OAuth client's own description of itself.

## Risks, and a test for each

| # | Risk | What stops it | Test |
| --- | --- | --- | --- |
| 1 | A token for another server, or a forged or expired one | Audience, issuer, signature and expiry are checked on each request | `auth.spec.ts` 4 to 7b |
| 2 | One company reads or changes another's data | Company from the token only, forced row-level security, the company in each query and key | `tenancy/cross-tenant.spec.ts` |
| 3 | The Worker's database login is misused | `stockroom_app` can't skip policies, delete, or rewrite movements and the audit log | `tenancy/cross-tenant.spec.ts`, "in Postgres" |
| 4 | Staff do a manager's work | Role read from the database on each call, at one door | `orders.spec.ts` "staff order and receive", `auth.spec.ts` 16 to 18 |
| 5 | Somebody removed or demoted keeps access | The same: it counts from the next call | `tenancy/cross-tenant.spec.ts`, "removed or demoted" |
| 6 | An app gets more rights than it needs | Three scopes; a read-only connection can't write | `security.spec.ts`, "scopes" |
| 7 | A text in a supplier name, terms or note gives the model orders | Texts are quoted, on one line and announced as data. Anything that commits money or can't be undone asks the person | `security.spec.ts`, "prompt injection" |
| 8 | A confirmation is forged, reused, changed or answered by someone else | Sealed with HMAC, bound to company, user, tool and arguments, five minutes, used once | `security.spec.ts`, "confirmations" |
| 9 | A delivery or order is booked twice | Row locks, a unique key per delivery line, and one order per draft | `orders.spec.ts`, "at once" and "lost answer" |
| 10 | Stock is sold that does not exist | The product is locked and the sum checked before a movement | `stock.spec.ts`, "same last units" |
| 11 | Strange or huge input | Strict schemas with limits, no SQL from outside, parameters only | `security.spec.ts`, "input limits" |
| 12 | Too many calls | 120 calls and 20 changes a minute, for each user | `security.spec.ts`, `orders.spec.ts` |
| 13 | Secrets in logs, errors or answers | Only `app.ts` reads them. Errors to the user hold no detail | `security.spec.ts`, `auth.spec.ts` 21 |
| 14 | Page code through a name in a widget | React text only, no HTML from data, no outside files | `security.spec.ts`, "source rules" |
| 15 | The server is used to reach inner addresses (SSRF) | Only `cimd-fetch.ts` calls out, and checks the address first | `auth.spec.ts`, "Client ID Metadata" |
| 16 | Nobody knows who did it | One audit row per call, refusals included, that the Worker can't change | `security.spec.ts`, "audit log" |

## Risks that stay

- A manager who approves what the model shows without reading it. The card and the question name the order, and the limit per order is the second guard.
- A manager can approve an order of their own. The audit log shows both calls.
- Whoever holds the Neon owner password or the Cloudflare account sees everything. Both need two-factor sign-in.
- The model provider sees the answers that it shows. The proposal to the client must say so.
- An invitation is accepted only by a signed-in account whose **verified** email matches the invited address (Better Auth `requireEmailVerificationOnInvitation`). An address is verified only when its owner opens the signed, one-hour link the server emails (`src/email.ts`, Brevo or Cloudflare Email Sending, chosen by `EMAIL_PROVIDER`). The invitation link itself still goes to the person by hand. Until an email service is set up (`none`), no invitation can be accepted: the server refuses rather than skip the check.

## When something goes wrong

1. Stop it: roll back (`RELEASE.md`), or remove the person from the company.
2. Keep the proof: the audit log and the Worker's logs for that time.
3. Change the key that leaked. `CONFIRMATION_KEY` can be changed at any time. A new `BETTER_AUTH_SECRET` signs everyone out. After a new database password, update Hyperdrive.
4. Tell each affected company what happened, in plain words.
