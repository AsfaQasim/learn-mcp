# Evaluation: 25 prompts from a stockroom worker and a manager

**No run has been made yet.** The server is not deployed. Fill this in from real runs only.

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

## What went wrong, and what was changed

PENDING
