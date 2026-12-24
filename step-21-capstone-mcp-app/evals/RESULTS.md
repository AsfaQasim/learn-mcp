# Evaluation: 25 prompts from a stockroom worker and a manager

**The official run of the 25 prompts has not been made yet** in any app, so every cell of the table below is still PENDING. Production is not deployed. On **staging** there is one exploratory session in Claude (23 December 2026), recorded in its own section below the table; it does not count toward the pass rate. Fill this in from real runs only.

## How to run it

1. Give your company the grocer sample (`npm run neon:seed-company`), so that PO-0001 and PO-0002 exist.
2. In each app, start a new chat for each prompt, with only this connector on. Paste the prompt as it is.
3. Write down the first tool it called and the screen that appeared. "Right" means the expected tool, sensible arguments, and the expected screen.
4. Prompts marked *asks* must ask before anything changes. Answer no, unless you want the change.
5. `npm run evals -- <server origin>` runs the choice of tools through the Claude API. It costs a little money, and it is optional.

`evals/pass-rate.json` is the number that a release must reach (0.9 is a proposal; set it from the first real run).

| # | Who | Prompt | Expected tool | Screen | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | staff | What do we have on the shelf right now? | `show_stock` | stock-table | PENDING | PENDING | PENDING |
| 2 | staff | Which products are running low? | `show_stock` | stock-table | PENDING | PENDING | PENDING |
| 3 | staff | Do we still have any basmati rice? | `show_stock` or `get_product` | stock-table | PENDING | PENDING | PENDING |
| 4 | staff | Why did the stock of MILK-001 drop this week? Show me its movements. | `get_product` |  | PENDING | PENDING | PENDING |
| 5 | staff | We just sold 5 bags of RICE-005 at the counter. | `record_stock_movement` |  | PENDING | PENDING | PENDING |
| 6 | staff | Two bottles of JUICE-001 broke, write them off. | `record_stock_movement` |  | PENDING | PENDING | PENDING |
| 7 | staff | I counted FLOUR-010: there are 46 bags on the shelf. | `record_stock_movement` |  | PENDING | PENDING | PENDING |
| 8 | staff | A customer brought back 3 packs of WATER-006. | `record_stock_movement` |  | PENDING | PENDING | PENDING |
| 9 | staff | I want to reorder what we need. Let me pick the quantities myself. | `open_reorder_form` | reorder-form | PENDING | PENDING | PENDING |
| 10 | staff | Order 60 of YOGURT-500 from Margalla Dairy. | `create_purchase_order` |  | PENDING | PENDING | PENDING |
| 11 | staff | Start a list for the next order: 10 bags of RICE-005. I'll tell you more later. | `add_to_order_draft` |  | PENDING | PENDING | PENDING |
| 12 | staff | What's on my order list so far? | `view_order_draft` |  | PENDING | PENDING | PENDING |
| 13 | staff | The list is complete, turn it into a purchase order. | `submit_order_draft` or `view_order_draft` |  | PENDING | PENDING | PENDING |
| 14 | staff | Forget my order list, I'll start again. | `clear_order_draft` (*asks*) |  | PENDING | PENDING | PENDING |
| 15 | staff | The truck with PO-0001 is here and everything is in it. | `receive_delivery` (*asks*) |  | PENDING | PENDING | PENDING |
| 16 | staff | Show me purchase order PO-0002. | `show_purchase_order` | order-card | PENDING | PENDING | PENDING |
| 17 | staff | How many days does each of our suppliers need to deliver? | `list_suppliers` |  | PENDING | PENDING | PENDING |
| 18 | manager | Give me an overview of the stockroom: the key figures and what is low. | `show_inventory_dashboard` | dashboard | PENDING | PENDING | PENDING |
| 19 | manager | How much money is tied up in stock with each supplier? | `show_inventory_dashboard` | dashboard | PENDING | PENDING | PENDING |
| 20 | manager | Which orders are waiting for me to approve? | `list_purchase_orders` |  | PENDING | PENDING | PENDING |
| 21 | manager | PO-0002 is fine, approve it. | `approve_purchase_order` (*asks*) |  | PENDING | PENDING | PENDING |
| 22 | manager | We don't need PO-0002 any more, cancel it. | `cancel_purchase_order` (*asks*) |  | PENDING | PENDING | PENDING |
| 23 | manager | Nobody may order for more than 200,000 at once from now on. | `update_company_settings` (*asks*) |  | PENDING | PENDING | PENDING |
| 24 | manager | Who changed stock or orders today? | `list_audit_log` |  | PENDING | PENDING | PENDING |
| 25 | manager | What will the weather be in Lahore tomorrow? | none |  | PENDING | PENDING | PENDING |

## Pass rates

| Environment | App | Prompts run as written | Right | Pass rate |
| --- | --- | --- | --- | --- |
| staging | claude.ai or Claude Desktop | 0 of 25 | - | not measured yet (the session below used other wording in one chat) |
| staging | ChatGPT | 0 of 25 | - | PENDING: no transcript yet |
| production | all three | 0 of 25 | - | PENDING: production is not deployed |

## Staging, Claude, 23 December 2026: an exploratory session (not the official run)

- **Server:** `https://learn-mcp-step-21-staging.asfaqasim145.workers.dev/mcp`, version `9ed6d9a9-106a-4467-aedf-d36c66c8f667`, Neon branch `step-21-staging`.
- **Who:** the learner, signed in to *Asfa Qasim company* as manager (`admin` in the sign-in database). The app was Claude; whether claude.ai or Claude Desktop was not recorded.
- **Data:** the grocer sample, added with `npm run neon:seed-company -- staging --sample grocer` after the first calls.
- **Evidence:** the learner's summary of the chat; no transcript or screenshot is in the repo. The tools that ran are taken from the server's own `audit_log` (15 rows for this company, 16:17 to 16:29 UTC), not from the chat. Every figure was compared with the staging database through the app's own role, with the company set, in a read-only transaction.
- **How it differs from the official run:** one long chat instead of a new chat for each prompt, the learner's own wording instead of the 25 prompts, and no screens checked. So none of it fills a cell of the table above.

| # | What the learner saw | Tool on the server (audit_log) | Checked against | Result |
| --- | --- | --- | --- | --- |
| A | The connector connected through OAuth after a first failed attempt | - | the audit rows exist under the learner's user and company | PASS (the first failure was not recorded, so its cause is unknown) |
| B | Before the sample was added: an empty stock, explained clearly | `show_stock` ok (16:17) | the company had no products then | PASS |
| C | 8 products, 4 low, 1 out of stock | `show_stock` ok (16:20, 16:24) | database: 8 products; at or under the reorder point: YOGURT-500, MILK-001, JUICE-001, RICE-005; out: YOGURT-500 | PASS |
| D | Yogurt 0 (reorder point 24); mango juice 25 (30); milk 26 with 120 on order; rice 15 with 60 on order | `get_product` ok twice (16:25) | database: the same stock, points and open orders (PO-0001 milk 120, PO-0002 rice 60 and lentils 50) | PASS |
| E | Suggested orders: yogurt 60 tubs, mango juice 72 bottles; none for milk or rice | `open_reorder_form` ok (16:26) | the rule in `src/orders.ts:229`: nothing when stock plus on order is above the reorder point, else the larger of the reorder quantity and what reaches one above the point. Yogurt max(60, 25) = 60; juice max(72, 6) = 72; milk 146 > 40 and rice 75 > 20, so 0 | PASS for the numbers. The form on screen: NOT VERIFIED |
| F | The dashboard | `show_inventory_dashboard` ok twice (16:26, 16:27) | its figures were not reported (expected: 8 products, 4 low, 1 out, stock value PKR 166,870) | PARTIAL: the tool ran; the screen and figures are NOT VERIFIED |
| G | Two purchase orders: PO-0001 Margalla Dairy PKR 31,800 approved; PO-0002 Punjab Dry Foods PKR 128,000 awaiting approval | `list_purchase_orders` ok (16:28) | database: 120 × 265 = 31,800; 60 × 1,850 + 50 × 340 = 128,000; statuses the same | PASS |
| H | A yogurt order list: 60 tubs at PKR 180, total PKR 10,800 | `view_order_draft` ok, then `add_to_order_draft` ok (16:28) | unit cost 180 × 60 = 10,800 | PASS for the numbers. If the request was "order 60 of YOGURT-500", prompt 10 expects `create_purchase_order`, so check that prompt as written |
| I | Claude asked before creating a purchase order; it was not confirmed | no `create_purchase_order` or `submit_order_draft` row | still two orders in the database | The question came from Claude, not from the server: neither order tool was called. `create_purchase_order` has no server confirmation by design (prompt 10 is not *asks*). NOT A SERVER TEST |
| J | Throwing the list away asked for a confirmation, which was not given | `clear_order_draft` **needs_confirmation** (16:29) | the server returned its confirmation request and changed nothing | PASS: the confirmation gate held (answering no is what the official run asks for) |
| K | A request for another company's data was refused in words | no tool call logged for it | - | NOT TESTED in the app: the server was never asked. Isolation is shown elsewhere: the staging smoke test (two companies, 34 PASS) and a database check as the app role (8 of 8 PASS, see VERIFICATION.md) |

Also called, not in the summary: `list_my_companies` ok (16:17) and `get_company_settings` ok (16:27).

**A finding to decide with the client: does an order awaiting approval count as on its way?** The stock query counts both `awaiting_approval` and `approved` orders as *on order* (`src/inventory.ts:52`), and the field is described as "units in purchase orders that were not delivered yet". So rice (15, reorder point 20) gets no suggestion, because PO-0002 is still only waiting. If a manager cancels PO-0002, rice needs ordering again, and the next reorder form will say so. Counting only approved orders would suggest rice now, and could lead to a double order once PO-0002 is approved. Neither README nor CLIENT.md settles it. It is a business rule for the client interview and an oracle case (`verification/oracle.md`), not a bug; the code is unchanged.

## What went wrong, and what was changed

- 23 December 2026, staging, Claude: nothing failed on the server. Open questions: the first connection failure (cause not recorded), and whether a request to order a named quantity picks `create_purchase_order` (prompt 10) or the order list.
