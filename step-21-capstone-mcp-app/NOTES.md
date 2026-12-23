**Live URL:** PENDING. Production is not deployed yet. It will be `https://learn-mcp-step-21.asfaqasim145.workers.dev/mcp`.

**Staging:** `https://learn-mcp-step-21-staging.asfaqasim145.workers.dev/mcp` (Worker `learn-mcp-step-21-staging`, version `9ed6d9a9-106a-4467-aedf-d36c66c8f667`, deployed 2026-12-23). Neon branch `step-21-staging`, its own D1 and Hyperdrive. Live smoke test with the staging sample data (`--seed staging`): 34 PASS, 0 FAIL; the staff, approval-refusal and removal checks were skipped (no invitee email yet).

# Step 21: Stockroom Inventory

An app for the stockroom of a small distributor or retailer, used from Claude or ChatGPT. Staff ask what is on the shelf, book what changes, and order what is low. Managers approve orders and set the rules. The right screen appears in the chat.

Status (21 December 2026): code, tests and documents are written, and every test file passes in CI. Ready for the first deploy: the production database on Neon (a project of its own, branch `step-21`) is migrated with row-level security forced, and staging and production each have their own sign-in database on D1. Still missing: the Hyperdrive config of each environment, the staging branch on Neon, and the deploys themselves. Anything marked PENDING has not happened yet.

## The design

```mermaid
flowchart LR
  C[Claude or ChatGPT] -- OAuth token --> A[app.ts<br/>token, company, role]
  A --> G[guard.ts<br/>scope, limits, role, confirmation, audit]
  G --> T[26 tools and 4 screens]
  G --> K[2 skills]
  T --> N[tenant.ts and db.ts<br/>one transaction per company]
  K --> N
  N -- Hyperdrive, no cache --> P[(Neon<br/>forced row-level security)]
  T --> U[(Durable Object<br/>one per user and company:<br/>draft, limits)]
  A --> D[(D1<br/>users, companies, roles)]
```

**Companies and roles.** A company is chosen at sign-in and comes only from the verified token. The role is read from the database on every call. The sign-in database calls the roles `admin` and `member`; people see *manager* and *staff*.

| | Staff | Manager |
| --- | --- | --- |
| See stock, suppliers, orders, dashboard | yes | yes |
| Book sales, returns, damage, counts and deliveries | yes | yes |
| Write an order | yes | yes |
| Approve or cancel an order | no | yes |
| Suppliers, products, settings, playbook, people, audit log | no | yes |

**Data.** Eight tables: `suppliers`, `products`, `purchase_orders`, `purchase_order_lines`, `stock_movements`, `company_settings`, `company_playbooks` and `audit_log`. Every key starts with the company. A product's stock is the sum of its movements, so there is no second number that could be wrong, and each change says who and why. A line of an order keeps the cost of its day.

**Tools.** *Reads* means `readOnlyHint`. *Adds* changes something without overwriting. *Overwrites* means `destructiveHint`. No tool reaches outside the server (`openWorldHint: false`).

| Tool | Who | Annotation | Asks first |
| --- | --- | --- | --- |
| `show_stock` (screen) | everyone | reads | |
| `get_product` | everyone | reads | |
| `list_suppliers` | everyone | reads | |
| `list_purchase_orders` | everyone | reads | |
| `show_purchase_order` (screen) | everyone | reads | |
| `open_reorder_form` (screen) | everyone | reads | |
| `show_inventory_dashboard` (screen) | everyone | reads | |
| `view_order_draft` | everyone | reads | |
| `get_company_settings` | everyone | reads | |
| `list_my_companies` | everyone | reads | |
| `record_stock_movement` | everyone | adds | |
| `add_to_order_draft` | everyone | adds | |
| `submit_order_draft` | everyone | adds | |
| `create_purchase_order` | everyone | adds | |
| `clear_order_draft` | everyone | overwrites | yes |
| `receive_delivery` | everyone | adds | yes |
| `add_supplier` | managers | adds | |
| `add_product` | managers | adds | |
| `approve_purchase_order` | managers | adds | yes |
| `cancel_purchase_order` | managers | overwrites | yes |
| `update_company_settings` | managers | overwrites | yes |
| `update_company_playbook` | managers | overwrites | yes |
| `list_company_members` | managers | reads | |
| `invite_member` | managers | adds | |
| `remove_member` | managers | overwrites | yes |
| `list_audit_log` | managers | reads | |

**An order's way.** `awaiting_approval` → `approved` → `received`, or `cancelled`. Only a delivery changes the stock, and the database accepts one delivery per product of an order.

**Screens.** The stock table, the reorder form, the purchase-order card and the dashboard. The model picks the screen from the question, and the dashboard's parts and their order too.

## How to run it

```bash
cd step-21-capstone-mcp-app
npm install
# .dev.vars (from .dev.vars.example) and .env.neon (from .env.neon.example), both git-ignored
npm run neon:migrate -- dev        # migrations on the development branch
npm run neon:connector -- dev      # a password for the role the Worker uses
npm run typecheck
npm test                           # makes its own database on the development branch and drops it
npm run check:architecture         # the boundaries in ARCHITECTURE.md
npm run db:migrate:local           # the local sign-in database
npm run dev                        # the Worker on this computer, at /mcp
```

Production and staging, only with approval: `npm run neon:migrate -- prod --confirm-production` first, then `npm run deploy:staging`, the checks in [RELEASE.md](RELEASE.md), and `npm run deploy:production`.

## Core requirements, and where they are

| Requirement | Where | Proof |
| --- | --- | --- |
| Remote server, good tools | `src/*-tools.ts` | `test/discovery.spec.ts`, `test/stock.spec.ts`, `test/orders.spec.ts` |
| Sign-in, many companies | `src/auth.ts`, `src/members.ts` | `test/auth.spec.ts` |
| Tenant isolation everywhere | `src/tenant.ts`, `db/migrations/0003_connector_and_rls.sql`, `TENANCY.md` | `test/tenancy/cross-tenant.spec.ts` |
| Business data in 3NF | `db/migrations/0001_inventory.sql` | the same tests, on real Postgres |
| Screens in the chat | `widgets/` | `test/discovery.spec.ts`, `evals/RESULTS.md` |
| Safe against attack | `SECURITY.md`, `src/guard.ts` | `test/security.spec.ts` |
| Proven and observable | `test/`, `evals/`, `src/audit.ts`, `src/spans.ts` | `test/observability.spec.ts` |
| Production | `environments.ts`, `RELEASE.md`, `.github/workflows/step-21-release.yml` | `test/environments.spec.ts`; the first release is PENDING |
| A price | below, and `CLIENT.md` | |

## Extras that we build

> Claude proposed these two. The learner approved both on 2026-12-19. The justification below is still to be put in the learner's own words after the client interview.

### 1. Consistent per-user state (Durable Objects)

- **Need.** An order grows while somebody walks along the shelves: "also ten bags of rice". And one person, or a model that repeats itself, must not flood the stock book.
- **Why something simpler is not enough.** Workers KV can be a minute old, so the second line could overwrite the first. The chat itself forgets, and is different in each app. A table in Neon would work for the draft, but a limit that is counted for each change needs one place that handles calls one after the other.
- **Running cost.** One small object per active user. It is inside Cloudflare's free plan for a company of this size, and it sleeps when nobody uses it. Drafts delete themselves after a day.
- **Fallback.** None is needed, because the draft is used through ordinary tools. `create_purchase_order` makes an order without a draft.

### 2. Know-how (skills)

- **Need.** The weekly reorder review is the job that the owner does by heart. New staff forget late deliveries and the house rules, such as "never order dairy before a holiday".
- **Why something simpler is not enough.** A longer tool description would be read on every call by everyone. A text that each user pastes goes out of date, and it can't differ per company. The playbook is served only to its own company.
- **Running cost.** None worth counting: a file in the Worker and one row in Neon.
- **Fallback.** Not every app supports skills yet. The tools work without them: `open_reorder_form` suggests quantities by itself, and the user can ask for the steps in plain words: "check late deliveries and low stock, then propose orders".

## Extras that we leave out

| Extra | Why this client does not need it |
| --- | --- |
| Reference data and starter prompts | The tools already show suppliers and products, and the skill replaces a starter prompt |
| Company sign-in (SSO) | Shops with five to thirty people have no identity provider |
| Enterprise tier | No customer asks for a database of its own. The tenant module is the one place to add it |
| Search by meaning | A few hundred products with codes are found by name. There are no long documents |
| Fast, slightly stale data | Old stock numbers are wrong stock numbers, and Neon is fast enough |
| Background work | No import files yet. A shop adds its products in an afternoon |
| Multi-step job with waiting | The order's status says what is waited for. Sending mail to suppliers is out of scope |
| Long-running work | No report here takes longer than one call |
| Telling the client when something happens | People look at the dashboard each morning, and few apps support events yet |
| Self-serve plans and billing | Stockroom invoices its customers |
| Directory listing | Customers come through Stockroom's own sales people |

## Setup

### On your computer

1. `npm ci`
2. Copy `.env.neon.example` to `.env.neon` and fill in the development branch. Copy `.dev.vars.example` to `.dev.vars` and make two new random values.
3. `npm run neon:migrate -- dev`, then `npm run neon:connector -- dev`, then `npm run db:migrate:local`.
4. `npm test` runs all the tests. `npm run dev` starts the server on `http://localhost:8787/mcp`.

### The first deployment

`RELEASE.md` has the list. In short: one Neon branch, one Hyperdrive config and one D1 database for each environment, two secrets for each Worker, then the pipeline.

### A new customer of Stockroom

1. The owner connects the `/mcp` URL in Claude or ChatGPT and signs up. Their company exists from that moment, and they are its manager.
2. "Our currency is PKR, and no order may be over 200,000." (`update_company_settings`)
3. Add the suppliers, then the products with their opening stock.
4. "Our rules for ordering are …" (`update_company_playbook`)
5. Invite the staff and pass on the links.
6. Let one person count a shelf and compare it with the stock table.

## Known limits and fallbacks

- A delivery is booked in full. When something is missing or broken, book the delivery and then a count or damage.
- The app does not send orders to suppliers. Somebody calls or writes to them.
- A manager can approve their own order. A shop with one manager needs that. The audit log shows it.
- There is no forecast. Suggestions come from the reorder point and quantity of each product.
- One currency per company, and one stockroom.
- An app without MCP Apps shows no screens. Every tool also answers in text.
- An app without forms for confirmation gets a two-call confirmation with a sealed token.
- A single call answers with up to a page of rows. The next page is another call.
- Neon's free compute sleeps, so the first call after a break can take a few seconds.

## A demo in three minutes

| Time | Say or do | What appears |
| --- | --- | --- |
| 0:00 | "This shop has 8 products, 3 suppliers and no system. Ali runs the stockroom." | |
| 0:15 | *Staff:* "What is running low?" | Stock table, low ones first |
| 0:40 | *Staff:* "Two bottles of juice broke." | The stock goes down, with a reason |
| 0:55 | *Staff:* "I want to reorder what we need." | Reorder form with suggestions. Change a number, send it |
| 1:30 | *Staff:* "Approve it." | Refused: only a manager |
| 1:45 | *Manager:* "Show me the new order." then "Approve it." | Order card, then the question, then approved |
| 2:15 | *Staff:* "The truck is here with everything." | Confirmation. The stock goes up |
| 2:35 | *Manager:* "How is the stockroom, and where is our money?" | Dashboard with the parts that were asked for |
| 2:50 | Second company: "What do we have?" | Its own products only |

## Price

**Proposal: 49 US dollars a month per company, with up to ten users, and 300 US dollars once for the setup.** To be confirmed by the learner with the client's answers.

| | Per month |
| --- | --- |
| Cloudflare and Neon on the free plans (pilot, a few companies) | $0 |
| Cloudflare Workers Paid, shared by all companies: includes 10 million requests and 1 million Durable Object requests | $5 |
| Neon Launch, shared by all companies: $0.106 for a CU-hour, so a 0.25 CU database awake all month (730 hours) | at most $19.35 |
| Neon storage | $0.35 for each GB |
| **Hosting together, estimate** | about $25 |
| Support: half an hour per company | the largest part |

Prices from Cloudflare's and Neon's price pages, read on 2026-12-16. The total is an estimate, because nothing is measured yet: check it against the first bills. A busier database that needs more than 0.25 CU costs more.

- **Why not lower.** The cost of hosting hardly matters. Support decides, and at $19 one phone call a month eats the margin.
- **Why not higher.** It replaces a notebook or a spreadsheet, not an ERP system. $49 has to be less than what one avoided stock-out or one spoiled delivery costs. The interview must show that number.
- **Setup is extra**, because adding products and counting shelves is work.
- The user's own Claude or ChatGPT plan is not included. Say so in the proposal.

## Evaluation results

PENDING. `evals/RESULTS.md` has the 25 prompts and an empty column for each app.

## Test results

First runs on 2026-12-16, on real Postgres (a database of its own for each run), one file at a time:

| File | Result |
| --- | --- |
| `tenancy/cross-tenant` | 25 of 26. The failed one was a mistake in the test itself, corrected since. Rerun the same evening: 26 of 26 |
| `security` | 20 of 21. The same: test data corrected, later rerun: 21 of 21 |
| `auth` | 24 of 25. The same: the server refuses a forged company now, later rerun: all pass |
| `discovery`, `observability`, `environments` | all pass (4, 3 and 2) |
| `stock`, `orders` | all pass (9 and 12) |

The typecheck and the architecture check are clean. Full run in one go, on GitHub (CI, commit c3f276a, 21 December 2026): every file passes except one check in `security` that depended on how fast the machine was (the limit for all calls). That test was corrected afterwards, and every file passes in CI at commit `20b494b`. The evidence package is [VERIFICATION.md](VERIFICATION.md): levels 1 and 2 have run, 3 and 4 are PENDING.

## Required reading: the service I would sell first

PENDING: the learner writes this paragraph after the four pages (which service, to whom, at what price per result).

## Links

- Project defence (up to ten minutes): PENDING
- Demo video (up to three minutes): PENDING
- Screenshots: `claude.png` and `chatgpt.png`, PENDING

## Reflection

PENDING, in the learner's own words:

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
