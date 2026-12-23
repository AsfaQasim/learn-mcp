**Live MCP URL:** https://learn-mcp-step-09.asfaqasim145.workers.dev/mcp (Worker `learn-mcp-step-09`, version `43e68008-11c9-4095-b5f6-c3c7bbc711e0`, deployed 2026-12-21)

# Step 09 notes: generative UI with MCP Apps

Status: tests 153/153 on real Postgres, deployed and verified live on 2026-12-11 (smoke test 51/51). The client checks in Claude and ChatGPT are still PENDING (learner).

## What this step adds

- Three React widgets in `widgets/`, built with the standard `@modelcontextprotocol/ext-apps` API only (no `window.openai`, nothing Claude-only):
  - **OrdersTable** for `list_orders`: the page of orders, with a **Load more** button that calls `list_orders` back through the host with the same filters and the `nextCursor`.
  - **SalesChart** for `get_sales_summary`: an SVG bar chart, with buttons that call `get_sales_summary` back to switch between month, product and customer.
  - **OrderForm** for the new read-only tool `open_order_form`: pick lists of the company's customers and products. **Record order** calls `create_order` back through the host. Nothing is saved before that click.
- `src/widgets.ts` registers the three `ui://stockroom/*.html` resources with the MIME type `text/html;profile=mcp-app`. `registerAppTool` links each tool to its widget in both `_meta.ui.resourceUri` and the older `ui/resourceUri` key.
- `scripts/build-widgets.ts` (`npm run build:widgets`) bundles all three widgets with esbuild into **one** shared inline script, so the Worker holds React once rather than three times. Each resource is a self-contained page that names its widget with `<body data-widget="...">`. The output, `src/generated/widgets.ts`, is git-ignored. `dev`, `test`, `typecheck` and `deploy` rebuild it first.
- Every tool keeps its text summary and structured result, so a host without MCP Apps still gets a full answer. `open_order_form`'s text lists the customers and products and tells the model to confirm the order and call `create_order` itself.

## How to run it

```bash
cd step-09-generative-ui-mcp-apps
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

## Sizes (measured 2026-12-09)

| What | Size |
| --- | --- |
| Shared widget page (script + CSS) | 884 KB, 217 KB gzipped |
| Biggest parts of it | zod 444 KB (pulled in by the ext-apps and MCP client SDKs), react-dom 205 KB, MCP client 159 KB, ext-apps 31 KB, our widget code 5 KB |
| Whole Worker (`wrangler deploy --dry-run`) | 4,932 KiB, **938 KiB gzipped** (Workers Free limit: 3 MB compressed) |

The first build made three separate pages of 876 KB each, which would have added about 650 KB gzipped to the Worker. One shared bundle cut that to a third. Tool results stay small: the widget gets the same structured result the model sees (at most 50 orders, 36 summary groups, or 100 customers and 100 products).

## Built with Wrangler

This step was built before the bootcamp moved to the Cloudflare CLI, so it keeps `wrangler.jsonc`. The bootcamp's README says that steps already built with Wrangler keep working and are graded the same. The copy into step 11 was converted to `cloudflare.config.ts`.

## Tenant isolation

- The widget HTML is the same for every company and holds no data.
- Data reaches a widget in only two ways: the tool result the host pushes, or `callServerTool`. In both, the host calls `/mcp` with the user's own token, so the server resolves the company again from the token and re-checks membership and role. No widget call carries a company or user ID.
- `open_order_form` reads with `org_id = $1` from the token, under forced row-level security. The cross-tenant suite now calls it for both companies (with and without a guessed `customer_id`) and fails if either one sees the other's marked names.
- The smoke test checks that a new, empty company gets an empty order form.

## Resources (all dedicated to step 09)

| Resource | Name | State |
| --- | --- | --- |
| Worker | learn-mcp-step-09 | deployed 2026-12-11, version `140a2df5` |
| D1 (sign-in) | learn-mcp-step-09-auth (83cb9fde-ed59-4dbd-8c7d-f7dc5a95f250) | created; remote migrations 0001 and 0002 applied 2026-12-09 |
| KV (tenant cache) | learn-mcp-step-09-cache (1858a5dd48884aca86544d3e12338fdb) | created |
| Neon production | branch `step-09` in a second free Neon project (`learn-mcp-2`; project 1 has no branch left), built from migrations 0001 to 0008 because a branch cannot cross projects | `stockroom` and `stockroom_enterprise`, connector `stockroom_app` (NOBYPASSRLS) |
| Neon development | the root branch `shared-dev` of `learn-mcp-2`, shared by steps 09 onward | tests create and drop their own `step09_test_*` databases |
| Hyperdrive | `learn-mcp-step-09-db` (`44681029086f4652ac6f9535c009a1bf`) and `learn-mcp-step-09-enterprise-db` (`cf35c4f336714af8ad5ba90a52ffd5a3`) | connector role, query caching off |
| `.dev.vars` | fresh BETTER_AUTH_SECRET | created (git-ignored) |

## Tests added

- `test/widgets.spec.ts`: the three resources and their MIME type; each page is self-contained (no outside script or stylesheet, no `@import`) and has no `window.openai`; an unknown `ui://` URI is refused; each widget tool links to a listed resource in both keys, and no other tool has a widget; `open_order_form` saves nothing; the form's submit path records exactly one order at list price; a tampered form with a duplicate SKU is refused and saves nothing.
- `test/discovery.spec.ts`: 16 tools, and capabilities now include `resources`.
- `test/tenancy/cross-tenant.spec.ts`: `open_order_form` added to the read calls.
- `scripts/smoke-test.ts`: resources, links, self-contained pages, and an empty company's empty form, against the live Worker.

Results: full suite on `shared-dev`, 2026-12-11, `--no-file-parallelism`: **153/153 passed** in 10 files (28 min), no unhandled errors. Typecheck PASS for the Worker, the tests and the widgets.

Database rebuild, 2026-12-11 (evening): the first `step-09` Neon branch was no longer there, so the server could not reach its data. The replacement `step-09` branch (made from the root, migrations 0001 to 0008) got a new connector password, and both Hyperdrive configs were pointed at it. The lost data was synthetic demo data. The smoke test below was repeated after the rebuild, and every check passed.

Live smoke test (`node scripts/smoke-test.ts https://learn-mcp-step-09.asfaqasim145.workers.dev --seed prod --confirm-production`), 2026-12-11: **51/51 PASS**. It adds widget checks to Step 08's: `resources/list` has the 3 widgets as `text/html;profile=mcp-app`, each widget tool links to its `ui://` resource, and each page is self-contained (884 KB). Real bge-m3 search, OAuth discovery, cross-company refusals and role changes all passed.

## Product search on the live server (2026-12-13 audit)

The audit found that `npm run embed` had never been run on this step's production database. No product had an embedding, so the live `find_products` answered "nothing found" to everything, and the smoke test did not notice. It was then run for two companies, the demo company (`standard` policies) and a smoke-test company (`strict` policies): 3 documents and 25 product descriptions each. `npm run neon:seed-company` copies the product embeddings along with the demo data, so companies seeded from now on have them. To add the sample policies to your own company as well, run `npm run embed` for it.

The smoke test now has a check for this. It has not been run again on this step: the code is the same as in step 08, where the check passed live.

## Prompts that should each pick a different widget (for the client checks)

1. "Show me my last 20 orders as a table." → `list_orders` → OrdersTable
2. "Chart my sales per month for 2026." → `get_sales_summary` (month) → SalesChart
3. "I want to enter a new order." → `open_order_form` → OrderForm
4. "Record 3 of SKU-007 for customer 12." → `create_order` directly (everything is known; confirm first)

## Client checks (to do after deploy)

| Check | Claude (web and Desktop) | ChatGPT |
| --- | --- | --- |
| Each widget renders | PENDING | PENDING |
| Light and dark theme follow the host | PENDING | PENDING |
| Load more / grouping buttons call the tool back | PENDING | PENDING |
| Record order saves one order; a bad line shows the server's message | PENDING | PENDING |
| Database waking up shows a readable error, not a blank box | PENDING | PENDING |
| Differences noticed between clients | PENDING | PENDING |

Note: Claude Desktop caches widget HTML. After a redeploy, quit it fully and reopen it to load the new widget.

## Learner sections (to write in your own words)

- Done when: PENDING
- Client testing (Claude, ChatGPT): PENDING. Screenshots `claude.png` and `chatgpt.png` must show a React widget rendering in the chat.
- Reflection (three lines: what I learned, what was hard and how I got past it, what I will learn next on my own): PENDING
