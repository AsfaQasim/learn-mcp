**Live MCP URL:** https://learn-mcp-step-05.asfaqasim145.workers.dev/mcp (Worker `learn-mcp-step-05`, version `87e2b831-4261-4826-8983-175bcb213dd8`, deployed 2026-12-21)

Live smoke test, 2026-12-21: 26 of 26 checks pass; the demo-data checks were not run this time. Older results below were recorded on earlier versions.

# Step 05 notes: Relational databases and normal forms with Neon

**Done when:** _PENDING (learner): one sentence, in my own words._

## What this step adds

The step 4 server (OAuth with Better Auth on D1, companies and roles) now has a business database: **Neon Postgres**. The KV notes tools, the `note://` resources and the `summarize_notes` prompt are gone; three read-only sales tools replace them. D1 still holds sign-in data only.

| Piece | Where |
| --- | --- |
| Routing, OAuth, identity (unchanged from step 4) | `src/app.ts`, `src/auth.ts`, `src/identity.ts`, `src/pages.ts`, `src/cimd-fetch.ts` |
| The only Neon access: one read-only transaction per call | `src/db.ts` |
| The ten business questions (fixed, parameterized SQL) | `src/questions.ts` |
| `describe_schema` (reads Postgres's own catalog) | `src/schema-info.ts` |
| `compare_designs` (flat versus normalized) | `src/compare.ts` |
| Tool registration, descriptions, schemas, annotations | `src/server.ts` |
| Neon migrations, applied in order | `db/migrations/0001` to `0004` |
| Migration runner, seed and anomaly scripts | `scripts/migrate.ts`, `scripts/seed-company.ts`, `scripts/show-anomalies.ts`, `scripts/lib/` |
| D1 auth migrations (unchanged) | `migrations/` |

### Resources, kept separate from earlier steps

| Resource | Step 05 | Notes |
| --- | --- | --- |
| Worker | `learn-mcp-step-05` | steps 01 to 04 untouched |
| D1 (auth only) | `learn-mcp-step-05-auth` (`3877872d-f759-4b34-936e-9f1f52cc4fc3`, region APAC) | new database; `0001` and `0002` applied remotely on 2026-12-08 |
| Neon project | `learn-mcp`, AWS US East (N. Virginia) | Claude and ChatGPT call the server from US data centres |
| Neon production database | database `stockroom` on branch `step-05-prod` (parent `production`) | created empty, migrations applied from scratch on 2026-12-08 (see "Production" below) |
| Neon development database | `neondb` on the project's `production` (default) branch | where the dev migrations, the anomaly demo and the local smoke test actually ran (see "Production" below) |
| Test databases | `step05_test_<id>`, created and dropped by every `npm test` run | never kept |
| Secrets | `BETTER_AUTH_SECRET` (new), `DATABASE_URL` | Wrangler secrets; locally `.dev.vars` and `.env.neon`, both git-ignored |

## How to run it

```bash
cd step-05-relational-databases
npm install
cp .env.neon.example .env.neon        # paste your own Neon strings (never commit)
npm run neon:dev-vars                 # DATABASE_URL in .dev.vars <- step-05-dev pooled string
npm run neon:migrate -- dev           # apply db/migrations to step-05-dev
npm run neon:anomalies -- dev         # the three flat-file anomalies, rolled back
npm run db:migrate:local && npm run dev
npm test                              # creates and drops its own database on step-05-dev
npm run typecheck
```

Production (only with approval): `npm run neon:migrate -- prod --confirm-production`, `npx wrangler secret put DATABASE_URL` (the step-05 **pooled** string), `npm run deploy`.

## Why Neon, pg and this design

- **Two databases, two jobs.** D1 keeps sign-in data; Neon Postgres is the system of record for business data. Postgres gives joins, totals, constraints and branching.
- **node-postgres (`pg`).** The driver Neon recommends for Workers, and the one Hyperdrive (step 6) speaks. In this step each tool call opens one connection to the **pooled** endpoint, runs its queries and closes it. Nothing is kept in Worker memory.
- **Read-only by construction.** Every tool query runs inside `BEGIN READ ONLY` with a 5 s `statement_timeout`. Postgres itself refuses any write, so even a bug in a query cannot change data. A test proves it (SQLSTATE `25006`).
- **Fixed SQL, never model SQL.** `answer_business_question` takes one of ten names from an enum, plus an optional date window and a limit. They travel as query parameters (`$2`, `$3`, `$4`), never inside the SQL text. The company (`$1`) comes only from the verified token. Input schemas are strict, so an extra `sql` or `orgId` argument is refused.
- **The company in every key.** Following book lesson 19.7, every table's primary key starts with `org_id`, and every foreign key includes `org_id`. A row can only point at a row of the same company; the database refuses anything else (a test proves it, SQLSTATE `23503`).
- **Errors.** A database failure returns *"The sales database is not available right now… Try again in a few seconds."* The log gets the operation and the Postgres error code, with any connection string redacted. Every `pg` Client has an `error` listener, so a dropped connection is logged instead of crashing the request.

## Tables, rows and keys, using what we built

- A **table** holds one kind of thing: `customers` holds customers. A **row** is one of them: Ali Traders. A **column** is one fact about each row: `city`.
- A **primary key** names exactly one row: `(org_id, customer_id)`. Two companies can both have a customer 1, because the company is part of the key.
- A **foreign key** points at a row in another table: `orders (org_id, customer_id)` must match a row in `customers`. Because `org_id` is in it, an order can never point at another company's customer.
- **One-to-many:** one customer has many orders, and one order has many order items. **Many-to-many:** orders and products, linked through `order_items`.

## The flat spreadsheet and its anomalies

`db/migrations/0001_staging_flat_sales.sql` loads `staging.flat_sales`: a year of synthetic sales for the demo company `demo-stockroom` (2025-12-01 to 2026-11-30, 361 orders), one row per order line, repeating the customer's name, email and city and the product's name, category and price. It is deterministic (no `random()`), so every database built from the migrations is identical. Quantity and price are text, as a spreadsheet import gives them. It deliberately contains:

- **9 rows with several products in one cell** ("Basmati Rice 5kg, Cooking Oil 1L").
- **Ali Traders** moved from Hyderabad to Karachi on 2026-07-01, but a row typed in August still says Hyderabad.
- The same rice typed two ways: `Basmati Rice 5kg` and `Basmati Rice 5 kg`.
- **Pink Salt 800g**, sold exactly once (order SO-10361).
- Three real price rises (Basmati in March, Cooking Oil in June, Black Tea in September): price history, not an error.

### The anomalies, shown with queries (`npm run neon:anomalies -- dev`, 2026-12-08, step-05-dev branch)

The insert and delete demonstrations run inside a transaction that is rolled back, so the branch is unchanged afterwards (883 rows before and after).

**Update anomaly.** Ali Traders' city, row by row. The move was typed into some rows and not others; the row from 2026-08-10 still says Hyderabad, after rows that already say Karachi:

```sql
SELECT customer_city, count(*)::int AS rows, min(order_date)::text AS first, max(order_date)::text AS last
FROM staging.flat_sales
WHERE org_id = 'demo-stockroom' AND customer_email = 'orders@alitraders.example'
GROUP BY customer_city ORDER BY first;
```

| customer_city | rows | first | last |
| --- | --- | --- | --- |
| Hyderabad | 16 | 2025-12-30 | 2026-08-10 |
| Karachi | 12 | 2026-07-16 | 2026-11-19 |

**Insert anomaly.** A new product, Olive Oil 500ml, cannot be recorded without an order line, so the only way in is a fake row with no order and no customer (`order_no`, `customer_name` NULL). A naive report then counts 884 order lines, but only 883 have an order.

**Delete anomaly.** Pink Salt 800g (category Spices, 180.00) appears in exactly one row. Cancelling order SO-10361 deletes that row, and the product, its category and its price are gone: `pink_salt_rows = 0`.

**The normalized design fixes all three** (same run):

| table | fact |
| --- | --- |
| customers | Ali Traders / Karachi |
| products | SKU-024 Olive Oil 500ml @ 1890.00 (no sales needed) |
| products | SKU-017 Pink Salt 800g @ 180.00 (survives a cancelled order) |

## Normalizing: 1NF, 2NF, 3NF

### 1NF (`0002_first_normal_form.sql`)

- **Rule:** every cell holds one value, with no repeating groups.
- **What breaks it:** `product_name`, `category`, `quantity` and `unit_price` sometimes hold a list.
- **Fix:** `unnest()` the four lists side by side into one row per product, with a real key `(org_id, order_no, product_name)` and real types (integer quantity, numeric price). Values are trimmed, emails lower-cased, and the two rice spellings made one. If the lists ever had different lengths, a NULL would appear and the NOT NULL constraints would stop the migration.

### 2NF (`0003_second_normal_form.sql`)

- **Rule:** with a composite key, every other column depends on the whole key.
- **What breaks it:** in `sales_1nf`, key `(org_id, order_no, product_name)`, the order date and customer columns depend only on `order_no`, and `category` depends only on `product_name`. Only `quantity`, `unit_price` and `line_no` depend on the whole key.
- **Fix:** one table per part of the key: `orders_2nf (org_id, order_no)`, `products_2nf (org_id, product_name)`, `order_lines_2nf (org_id, order_no, product_name)`. `SELECT DISTINCT` doubles as a check: an order with two different customers would give two rows and break the primary key.

### 3NF (`0004_third_normal_form.sql`)

- **Rule:** no column depends on another non-key column.
- **What breaks it:** in `orders_2nf`, `customer_name` and `customer_city` depend on `customer_email`, not on the key `order_no`, so the city is copied onto every order (and Ali Traders ends up in two cities). In `products_2nf`, the category's name is repeated on every product, so a rename touches many rows and an empty category cannot exist.
- **Fix:** `customers` and `categories` get their own tables, and `orders` and `products` point to them by key. A customer's name and city come from their latest order.

### The copy we keep on purpose

`order_items.unit_price` repeats a price that also lives in `products.list_price`, which breaks 3NF on purpose: the price on an old sale must stay what the customer paid. When Cooking Oil went from 520 to 565, the January sales stayed at 520. `price_changes` and `compare_designs` show it.

### Constraints that enforce the design

`NOT NULL` on every fact; `CHECK` for positive quantities, non-negative prices, lower-case emails, `SKU-nnn` and `SO-nnn` formats and a valid `org_id`; `UNIQUE (org_id, email)`, `(org_id, sku)`, `(org_id, name)`, `(org_id, order_no)` and `(org_id, order_id, product_id)`; foreign keys that all include `org_id`. Indexes on `orders (org_id, order_date)`, `orders (org_id, customer_id)` and `order_items (org_id, product_id)`.

After normalization, two catalog products nobody has bought yet (Olive Oil 500ml, Dishwashing Liquid 1L) are added to the demo company: impossible in the flat file (the insert anomaly), trivial now.

## ER diagram

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers  ||--o{ orders : "places"
    orders     ||--|{ order_items : "contains"
    products   ||--o{ order_items : "sold as"

    categories {
        text org_id PK
        int category_id PK
        text name "UNIQUE per company"
    }
    customers {
        text org_id PK
        int customer_id PK
        text name
        text email "UNIQUE per company"
        text city
    }
    products {
        text org_id PK
        int product_id PK
        text sku "UNIQUE per company"
        text name "UNIQUE per company"
        int category_id FK "(org_id, category_id)"
        numeric list_price "today's price"
    }
    orders {
        text org_id PK
        int order_id PK
        text order_no "UNIQUE per company"
        int customer_id FK "(org_id, customer_id)"
        date order_date
    }
    order_items {
        text org_id PK
        int order_id PK "FK (org_id, order_id)"
        int line_no PK
        int product_id FK "(org_id, product_id)"
        int quantity "CHECK > 0"
        numeric unit_price "price at time of sale (copy on purpose)"
    }
```

`staging.flat_sales` (the original import) and the intermediate `staging.sales_1nf`, `orders_2nf`, `products_2nf` and `order_lines_2nf` stay in the `staging` schema for comparison and teaching. The tools read only `public` plus `staging.flat_sales`.

## The tools

| Tool | Input | What it does |
| --- | --- | --- |
| `describe_schema` | none | Tables, columns, primary, unique and foreign keys, read live from `information_schema` and `pg_constraint`. No sample rows. |
| `answer_business_question` | `question` (enum of 10), optional `from` and `to` (YYYY-MM-DD), `limit` (1 to 25, default 10) | One fixed, parameterized query, scoped to the caller's company. |
| `compare_designs` | `comparison`: `customer_cities`, `product_names`, `revenue_by_city`, `total_revenue` | The same question against `staging.flat_sales` and the normalized tables, with the differences and an anomaly count. |
| `list_company_members` | none | Admins only (kept from step 4). |

All four are `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`.

The ten questions: `monthly_revenue`, `top_products`, `best_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `repeat_customers`, `inactive_customers`, `products_never_sold`, `price_changes`.

Seeding your own company: the demo data belongs to `demo-stockroom`. `npm run neon:seed-company -- <dev|prod> --org <orgId>` copies it into a real company in one transaction, idempotently.

## Testing evidence

### Migrations on the development branch (2026-12-08)

`npm run neon:migrate -- dev`: `Applied 4, already applied 0.` Run again: `Applied 0, already applied 4.` Without `--confirm-production`, `npm run neon:migrate -- prod` refuses to run.

Row counts and revenue reconciliation on step-05-dev after the migrations:

| Stage | Table | Rows |
| --- | --- | --- |
| Flat import | `staging.flat_sales` | 883 (9 of them hold 3 products each) |
| 1NF | `staging.sales_1nf` | 901 (883 + 9 x 2 extra lines) |
| 2NF | `staging.orders_2nf` / `products_2nf` / `order_lines_2nf` | 361 / 23 / 901 |
| 3NF | `orders` / `customers` / `products` / `categories` / `order_items` | 361 / 30 / 25 / 7 / 901 |

Revenue: `sum(quantity * unit_price)` is **3,546,895.00** in `staging.sales_1nf` and **3,546,895.00** in `order_items`. Products went from 23 to 25 because two catalog products with no sales were added after normalization.

### Automated tests (`npm test`, real Postgres)

Every run creates its own database (`step05_test_<id>`) on the step-05-dev branch, applies the four migrations, runs the tests in the Workers runtime (workerd) and drops the database. Nothing is mocked: the Worker under test talks to real Postgres 18.7 on Neon, and every caller signs in through the real OAuth flow.

Final run, 2026-12-08: **Test Files 4 passed (4), Tests 78 passed (78)**, 367 s. `npm run typecheck` (wrangler types, tsc, tsc -p test): no errors.

| File | What it proves |
| --- | --- |
| `test/database.spec.ts` | Migrations ran once, in order; a re-run changes nothing; an edited migration is refused; a failing migration is rolled back completely. 1NF split every list cell; 2NF and 3NF left one row per order, customer, product and category; revenue is identical before and after; Ali Traders has one city. The copy on purpose: Cooking Oil sales kept 520 after the list price became 565. Constraints: a foreign key to another company's row fails (23503), zero quantity and negative price fail (23514), a missing city fails (23502), a duplicate email in one company fails (23505), the same email in another company is fine. `withReadOnly` refuses a DELETE (25006), and errors never carry the connection string. |
| `test/sales.spec.ts` | All ten questions on a tiny company whose answers were **worked out by hand**. All ten again on the seeded demo company, checked against `test/reference.ts`, which recomputes every answer in plain TypeScript from the **raw flat rows** (no SQL, money in paisa). describe_schema: 6 tables, `org_id` first in every primary and foreign key. compare_designs: all four comparisons, including the exact revenue hidden in the 9 multi-product cells. Tenant isolation: a company with no data gets empty answers for all ten questions; two loaded companies never see each other's rows; a company named in arguments, headers or the URL is refused or ignored. SQL in the question name, an extra `sql` field, injection through dates and limit, and a backwards window are all refused, and the data is intact afterwards. A database outage returns a retry message with no host, password or connection string, and logs `db_error`. |
| `test/auth.spec.ts` | Step 4's auth regression suite: 401 with the resource-metadata challenge, discovery, invalid, expired and wrong-audience tokens refused, no HTTP route can mint a token, one personal company per user, admin-only member list, promotion, demotion and removal on the next request, secrets never in errors or logs, CIMD SSRF guard and flow. New: a member reads the sales of the company chosen at sign-in, and their token for another company sees none of them. |
| `test/discovery.spec.ts` | Exactly 4 tools, all `readOnlyHint: true`, `destructiveHint: false`; strict input schemas (an enum of 10 questions, `format: date`, `limit` 1 to 25, `additionalProperties: false`), and no free-text string input anywhere; capabilities advertise tools only. |

Bugs the real database caught (both fixed, then re-run):

1. The first run failed in migration 0002 with a duplicate key: my product formula `(i * 5 + k * 11) % 22` repeats for k = 0 and k = 2, so some orders had the same product twice. Changed to `k * 7` (0, 7, 14, 21). A mock would never have caught this. The test database was dropped, and the setup now drops it automatically whenever a migration fails.
2. Twenty parallel queries logged "This socket has been closed" when connections were closed on purpose. `src/db.ts` now ignores errors after it starts closing a connection, and still logs real connection drops.

### Local end-to-end check (`wrangler dev` + `npm run smoke -- http://localhost:8787 --seed dev`)

This is the real Worker on local workerd, reaching the step-05-dev branch through its **pooled** endpoint, with two synthetic users signed up through the real OAuth flow. Result: **32/32 PASS**. It covered the 401 challenge and discovery, the 4 tools, describe_schema reading 6 tables, an empty company getting empty answers, SQL refused, seeding (2,207 rows copied), all ten questions, compare_designs, another company seeing nothing, a member reading the chosen company's sales, admin-only member list, promotion and demotion, refused self-promotion, and removal with 403.

### Production (2026-12-08)

**What went wrong with the branches, and how it was fixed.** The plan was a fresh `step-05` branch for production with `step-05-dev` as its child. While checking before the production migration, read-only queries showed that the "prod" branch already held the four migrations, with the **same `applied_at` timestamps** as the dev run (05:02:04 to 05:02:07 UTC) and the local smoke test's company. A second branch, `step-05-prod`, made from `production`, held the same. The cause: the first connection string I was given as "dev" belonged to the project's default `production` branch, so the dev migrations and the local smoke test ran there, and every branch made from it afterwards copied that data. All of it is synthetic.

The fix deleted nothing. On `step-05-prod` I created a new, empty database, `stockroom`, and pointed production at it:

- Fresh check before migrating: `{"db":"stockroom","user_tables":0,"staging_schema":0,"schema_migrations":0}`.
- `npm run neon:migrate -- prod --confirm-production`: `Applied 4, already applied 0.` Run again: `Applied 0, already applied 4.`
- Reconciliation on production: flat rows 883, order_items 901, orders 361, customers 30, products 25, categories 7, revenue 3,546,895.00 in both `sales_1nf` and `order_items`. Only `demo-stockroom` holds data.
- Lesson: before trusting a connection string, check its endpoint against the branch in the Neon console, and check that a "fresh" database really is empty.

**Deploy.** D1 `learn-mcp-step-05-auth` created and migrated (16 tables). `wrangler deploy --dry-run`: 3,956 KiB, 702 KiB gzipped. Then `wrangler deploy --secrets-file <temporary file>`, with a newly generated `BETTER_AUTH_SECRET` and `DATABASE_URL` = the `step-05-prod` pooled string for `stockroom`. The temporary file was deleted right after. `wrangler secret list` shows both as `secret_text`. Version `ec86b113-88c8-4313-b880-45a32d384336`.

**Live smoke test** (`node scripts/smoke-test.ts https://learn-mcp-step-05.asfaqasim145.workers.dev --seed prod --confirm-production`): **32/32 PASS**. It covered the 401 challenge and metadata, sign-up through OAuth, the 4 tools, describe_schema reading 6 tables from production Neon, an empty company getting empty answers, SQL refused, seeding Alice's company (2,207 rows), all ten questions, compare_designs, another company seeing nothing, a member reading the chosen company's sales, admin-only member list, promotion and demotion on the same token, refused self-promotion, and removal with 403. The two synthetic smoke-test companies (random `@example.test` accounts) stay in production D1 and Neon.

**Earlier steps untouched.** Deployed versions are identical before and after: step-01 `1c889243`, step-02 `d9071f6f`, step-03 `b9ba9ee4`, step-04 `34aeb2d9`. `/mcp` answers HTTP 200 for steps 01 to 03, and 401 for step 04, which needs a token as designed.

## Client testing (learner)

_PENDING (learner): connector "Stockroom Sales — Step 05", the prompts I typed and what Claude and ChatGPT did, with `claude.png` and `chatgpt.png` (cropped) in this folder._

## Practice questions

_PENDING (learner, without AI): `Practice: 1 ?, 2 ?, 3 ?, 4 ?, 5 ?, 6 ?, 7 ?, 8 ?, 9 ?, 10 ?`_

## Reflection

_PENDING (learner), three lines in my own words:_

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
