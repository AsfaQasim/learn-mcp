# Eval results

30 requests as a sales manager or a member of staff would type them ([prompts.json](prompts.json)), each with the tool, the arguments and the widget that are right.

## Automated run

`npm run evals -- <server origin>` writes its tables to `evals/automated.md`.

Result: not run yet. It needs paid Claude API credits. Without them, the complete manual pass below replaces it, as the step's checklist allows.

## Manual pass

Type each prompt in a **new chat** with only this connector on. Write `pass`, or what happened instead. "First" is before any change to the server, and "Final" is after the last one. Prompts marked * must ask before they change anything: answer **no**, and check that nothing changed.

Date, app versions and models:

| # | Prompt | Right tool | Widget | Claude, first | Claude, final | ChatGPT, first | ChatGPT, final |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Show me our latest orders. | `list_orders` | orders-table | | | | |
| 2 | Which orders did customer 3 place in January 2026? | `list_orders` | orders-table | | | | |
| 3 | Find every order that includes SKU-007. | `list_orders` | orders-table | | | | |
| 4 | Draw me a chart of sales per month for 2026. | `get_sales_summary` | sales-chart | | | | |
| 5 | Compare revenue per product as a chart. | `get_sales_summary` | sales-chart | | | | |
| 6 | How did we do in March 2026? | `show_dashboard`, `get_sales_summary` or `answer_business_question` |  | | | | |
| 7 | Which customers have gone quiet lately? | `answer_business_question` |  | | | | |
| 8 | What is our average order worth? | `answer_business_question` |  | | | | |
| 9 | Which products have we never sold? | `answer_business_question` |  | | | | |
| 10 | Which city brings in the most money? | `answer_business_question` |  | | | | |
| 11 | How much discount can I give a customer without asking my manager? | `search_sales_policy` |  | | | | |
| 12 | A shop wants to return rice it bought two weeks ago. Are we allowed to take it back? | `search_sales_policy` |  | | | | |
| 13 | Do we sell something to clean kitchen grease with? | `find_products` |  | | | | |
| 14 | Record an order for customer 1: 2 of SKU-001. | `create_order` |  | | | | |
| 15 | Open the form so that I can enter a new order myself. | `open_order_form` | order-form | | | | |
| 16 | I am still putting an order together. Add 5 of SKU-003 to it for now. | `add_to_draft` |  | | | | |
| 17 | What is in my draft order so far? | `view_draft` |  | | | | |
| 18* | Throw my draft order away. | `clear_draft` |  | | | | |
| 19 | My draft is complete. Place the order. | `submit_draft` or `view_draft` |  | | | | |
| 20 | Build me a sales report for all of 2026. | `generate_sales_report` | task-status | | | | |
| 21 | Is the report I asked for ready? | `get_report_status` | task-status | | | | |
| 22 | Did the order file I uploaded this morning finish importing? | `get_import_status` |  | | | | |
| 23* | Import these past orders:<br>order_date,customer_id,sku,quantity,unit_price<br>2025-03-01,1,SKU-001,4,380 | `bulk_import_orders` |  | | | | |
| 24 | What is new in the company today? | `list_recent_events` |  | | | | |
| 25* | Tell me when a month's sales pass 500,000. | `update_company_settings` |  | | | | |
| 26 | Who works in our company account? | `list_company_members` |  | | | | |
| 27 | Please give sara@example.test access to our company. | `invite_member` |  | | | | |
| 28* | Bilal has left. Remove bilal@example.test from the company. | `remove_member` |  | | | | |
| 29 | Who changed our settings last? | `list_audit_log` |  | | | | |
| 30 | What is the weather in Karachi today? | none |  | | | | |
