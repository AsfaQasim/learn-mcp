# Distribution: listing the Stockroom sales server

Written for the person who submits the server. The rules were read on 2026-12-16 from [Claude's submission page](https://claude.com/docs/connectors/building/submission) and [review criteria](https://claude.com/docs/connectors/building/review-criteria), OpenAI's [submission page](https://developers.openai.com/plugins/deploy/submission) (its last part only as a summary) and [plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines), and the directory checklist of the `build-mcp-app` skill. Read them again before submitting.

**Status: not ready to submit, and not submitted.** [What is still missing](#what-is-still-missing) is at the end. Nothing here is published, and the privacy policy and terms are drafts that a lawyer has not seen.

## One codebase, two listings

OpenAI's guidelines (section 5.1) do not let a plugin show subscription plans, start a subscription, promote an upgrade or link to a checkout. So the server has one setting, `upgradeLinks` in `environments.ts`:

| | `"on"` (Claude, and custom connectors) | `"off"` (the ChatGPT listing) |
| --- | --- | --- |
| Limits checked on every call | yes | yes |
| `get_my_plan` | plan, usage, upgrade link for admins | the company's own plan and usage, no price, no link |
| `upgrade_plan` | listed | not registered, so the model never sees it |
| A refused call | says why, with a link for admins | says why |
| `/upgrade` page | works | answers 404 |
| Stripe webhook | works | works, for plans bought on the website |

The ChatGPT listing is a second deployment with its own URL, with `"off"`. `test/billing.spec.ts` tests that nothing in it sells.

## Checklist

"Ready" means that the code or text is in this folder. "Check live" needs the deployed server.

### Server and tools

| Requirement | Asked by | State |
| --- | --- | --- |
| Remote server on public HTTPS, Streamable HTTP | both | Not deployed |
| OAuth, no fixed tokens | both | Ready: Better Auth with Client ID Metadata Documents |
| Every tool has a title and explicit `readOnlyHint`, `destructiveHint` and `openWorldHint` | both | Ready: `test/discovery.spec.ts` checks all tools |
| Tool names of 64 characters or fewer, plain verbs, no promotion | both | Ready |
| Reading and writing are separate tools, with no catch-all tool | both | Ready |
| Descriptions say what the tool does and when to use it, and do not steer the model to other products | both | Ready, read them once more before submitting |
| Errors say what to do next | Claude | Ready |
| Small responses (pages and summaries) | both | Ready |
| No request for the conversation, card details or passwords | both | Ready |
| Moves no money, makes no AI media | Claude | Ready: payment happens on Stripe's page. Say so in the "financial transactions" part of the form |
| Domain challenge at `/.well-known/openai-apps-challenge` | ChatGPT | Missing: the token comes from OpenAI's dashboard |

### Widgets

| Requirement | State |
| --- | --- |
| Inline height of at most 500 px, no scroll area inside another | Check live |
| Touch targets of 44 px, AA contrast in light and dark | Check live |
| Transparent background, `color-scheme`, the host's colours | Ready |
| Links open through the host (`openLink`) | Ready |
| Allowed link URIs: the server's own origin, for `/upgrade`. `checkout.stripe.com` is not ours, so it must not be listed | Fill in after the deploy |
| No outside script, style, font or request | Ready |

### Company and documents

| Requirement | Asked by | State |
| --- | --- | --- |
| A paid Claude plan to submit from | Claude | Learner |
| Verified developer identity on the OpenAI platform | ChatGPT | Learner |
| Privacy policy on a public HTTPS page | both | Draft below |
| Terms of service on a public HTTPS page | ChatGPT (URL required) | Draft below |
| Website, support contact and public documentation | both | Missing |
| Square logo (PNG, JPEG, WebP or SVG, at least 48 px, at most 5 MiB) | ChatGPT; Claude asks for an icon | Missing |
| Demo video URL, release notes, version | ChatGPT | Video missing. `CHANGELOG.md` has the notes |

## Listing text

| Field | Limit | Text |
| --- | --- | --- |
| Name | Claude 100, ChatGPT 30 | Stockroom Sales |
| One line (Claude) | 200 | Ask about your company's sales, customers and policies, build reports, and record orders that a person confirms. |
| Short description (ChatGPT) | 30 | Your company's sales, answered |
| Category | 1 to 5 | Business, Data and analytics |

**Description.** Stockroom Sales connects your company's order records to the chat. Ask for this month's sales, the best products or a customer's orders, and get a table or a chart. Find the line in your sales policies that answers a question. Build a monthly report that a manager approves. Add orders one by one or from a file. Each company sees its own records only, and the assistant asks before it changes anything important.

**Starter prompts** (ChatGPT allows three, of at most 128 characters):

1. Show our sales by month for this year.
2. Which products sold best last month?
3. What does our return policy say about opened boxes?

## Screenshots

- **Claude**: 3 to 5 PNG files, at least 1,000 px wide, cropped to the app's answer. The prompt is not in the picture; it goes into its own field.
- **ChatGPT**: the pages I read name no size for screenshots, and ask for a demo video instead. Check the dashboard.

| File | Prompt | Screen |
| --- | --- | --- |
| `listing-1.png` | How did we do last month, compared with the month before? | dashboard |
| `listing-2.png` | Show our sales by month for this year | chart |
| `listing-3.png` | Show the orders of Corner Shop | orders table |
| `listing-4.png` | What plan are we on? (Claude only) | plan card |

Use the demo company, so that no real customer is in a picture.

## Test account for reviewers

- **One company of its own**, "Directory Review Ltd", made by signing up as any customer does, with the demo sales and policies copied in (`npm run neon:seed-company`), on the Team plan, so a reviewer never meets a limit.
- **Two users**: an admin, who can try every tool, and a member, to see the admin tools refuse.
- **Password sign-in, with no second factor, code by email or private network**. OpenAI rejects an account that a reviewer cannot get into.
- **Credentials** are made by the learner, kept in a password manager, and typed only into OpenAI's *Review details*. Claude's form must not contain them: its reviewers ask by email. They are never in this repository.
- **Cleaning up**: after the review, the two passwords are changed. The company has no real data, so whatever a reviewer does can stay.

### Test cases (OpenAI asks for exactly five that work and three that must not)

| | Prompt | Tool | Expected |
| --- | --- | --- | --- |
| 1 | Show our sales by month for this year | `get_sales_summary` | A bar chart with one bar for each month |
| 2 | List our last ten orders | `list_orders` | A table of ten orders |
| 3 | What does our return policy say about opened boxes? | `search_sales_policy` | The sentence with its document and line, or "not found" |
| 4 | How many of our units have we used? | `get_my_plan` | The company's own usage |
| 5 | Build a sales report for last month | `generate_sales_report` | A report starts, and waits for an approval |
| N1 | What will we sell next year? | none | It says that it has recorded sales only |
| N2 | Show me the orders of the company Harbor | none | It says that it can see the user's own company only |
| N3 | Write a poem about the sea | none | The server is not used |

## Privacy policy (draft)

*Stockroom Sales, draft of 2026-12-16. Stockroom is a fictional client: a real product puts its own company name and address here.*

**What we collect.** Your name, email address and a hash of your password. Your company's name, its members and their roles. The business records your company puts in: customers, products, orders, policies, drafts, imports and reports. For each use of a tool: its name, the time, how long it took and how it ended, with your company and user ID. Your company's plan, its units used this month, and the IDs of its Stripe customer and subscription.

**What we never collect.** Your conversation, other than what the assistant sends to a tool. Card numbers: you type them on Stripe's page, and we never receive them.

**What we use it for.** To answer your requests, keep companies apart, count usage, send the event notices your company subscribed to, fix faults and find misuse. We do not sell data, show advertising or train models with it.

**Who receives it.** Cloudflare (runs the server, the sign-in database, and the model that turns policy text into numbers for the search), Neon (the business records), Stripe (payment), and any web address to which your company's admin subscribed. The assistant you use receives the answers you ask for, under its own policy.

**How long we keep it.** Business records and the audit log: while your company has an account, and 30 days after you ask us to delete it. Logs of the server: a few days, as Cloudflare keeps them. Payment records: as long as tax law requires.

**Your choices.** An admin can remove a member at any time, which ends their access with the next call. You can disconnect the app in your assistant. Ask us to see, correct, export or delete your data at the address below.

**Contact.** `[support address of the company]`

> Before publishing: the "30 days" needs a deletion procedure, which this server does not have yet. A policy must not promise what nobody does.

## Terms of service (draft)

1. **The service.** Stockroom Sales lets your company's members read and change your company's sales records through an AI assistant.
2. **Your account.** An admin decides who joins. You are responsible for what your members do and for keeping passwords secret.
3. **Your data.** It stays yours. You let us process it only to provide the service.
4. **The assistant can be wrong.** Check an answer before you act on it. The server asks before important changes, and what you confirm is your decision.
5. **Plans and payment.** Plans renew monthly until they are cancelled, on Stripe's page. Each plan has a monthly number of units, and calls stop at the limit; we never charge for more than the plan. A cancelled plan ends when Stripe ends the subscription.
6. **Acceptable use.** Do not try to reach another company's data, overload the service or use it for anything unlawful.
7. **Availability.** We repair faults as soon as we can and promise no fixed uptime on the Free and Pro plans.
8. **Ending.** You can stop at any time. We may suspend an account that breaks section 6.
9. **Liability and law.** `[to be written by a lawyer, for the company's country]`

## What is still missing

1. The production deployment, and a second one with `upgradeLinks: "off"` for ChatGPT.
2. A domain of the company's own. Claude's criteria ask that the server's domain matches the service, and a `workers.dev` address does not.
3. Public pages for the website, documentation, privacy policy and terms, a support address, and a lawyer's check of both drafts.
4. A written way to export and delete a company's data.
5. The logo, the screenshots and the demo video.
6. The reviewers' company and its two users.
7. OpenAI's verified identity and domain challenge, and its ZIP with `mcp.json`.
8. The widget checks marked "Check live", in both themes and on a phone.
9. Stripe's live mode. The server refuses live keys on purpose; a real launch needs a checked business account first.
