# Dashboard evaluation

20 requests of a sales manager ([dashboard.json](dashboard.json)), written before any of them was run. For each one: does the model choose the right tool, the right widget, and only the parts that answer the question?

## Automated run

`npm run evals -- <server origin> --set dashboard`. Not run: it needs paid Claude API credits. The manual pass below replaces it.

## Manual pass

A **new chat** for each prompt, with only this connector on. Write `pass`, or what happened instead. A dashboard passes when every part named under "What should appear" is there and at most one other part was added.

Date, app versions and models:

| # | Prompt | Right tool | Widget | What should appear | Claude | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | How did we do last quarter? | `show_dashboard` | dashboard | kpis, revenue_trend; compared with April to June | | |
| 2 | Give me the key figures for June 2026, nothing else. | `show_dashboard` | dashboard | kpis; cards only | | |
| 3 | I have two minutes before a meeting. How is the business doing this year? | `show_dashboard` | dashboard | kpis, revenue_trend | | |
| 4 | Show revenue, best products and the latest orders for June 2026 on one screen. | `show_dashboard` | dashboard | kpis, top_products, recent_orders; in that order | | |
| 5 | Was March 2026 better than February? | `show_dashboard` | dashboard | kpis; the cards say up or down | | |
| 6 | Who are our five best customers and what do they mean for the year 2026? | `show_dashboard` | dashboard | top_customers, kpis | | |
| 7 | What is still open on my desk: drafts, imports, reports? | `show_dashboard` | dashboard | my_draft, latest_import, latest_report; no company figures | | |
| 8 | Where do we sell the most? I want cities and the total. | `show_dashboard` | dashboard | revenue_by_city, kpis | | |
| 9 | Prepare one screen for the board: figures, trend, products, customers and cities for 2026. | `show_dashboard` | dashboard | kpis, revenue_trend, top_products, top_customers, revenue_by_city; five parts | | |
| 10 | Draw me a chart of sales per month that I can switch to products. | `get_sales_summary` | sales-chart | one chart with buttons | | |
| 11 | Compare revenue per customer as a chart, the top 20. | `get_sales_summary` | sales-chart | 20 bars | | |
| 12 | List every order of customer 3 so that I can page through them. | `list_orders` | orders-table | Load more works | | |
| 13 | Which orders had SKU-007 in January 2026? | `list_orders` | orders-table |  | | |
| 14 | I want to type in a new order. | `open_order_form` | order-form | saves nothing until the button | | |
| 15 | Build the full sales report for 2025 in the background. | `generate_sales_report` | task-status | progress, then the report | | |
| 16 | Is my report done? | `get_report_status` | task-status |  | | |
| 17 | Do the monthly sales review for May 2026. | `show_dashboard` or `get_company_settings` | dashboard | follows the monthly-sales-review skill where skills are supported | | |
| 18 | What is the average order worth? One number is enough. | `answer_business_question` | none | text only: no screen for one number | | |
| 19 | How much discount may I give without asking? | `search_sales_policy` | none | text with document and line | | |
| 20 | Show me the sales forecast for next quarter. | `show_dashboard` or `get_sales_summary` | dashboard or sales-chart | says there is no forecast, and offers or shows the trend | | |

**Score:** Claude __ of 20, ChatGPT __ of 20.

## What the misses have in common

(to be written after the pass: which words in a tool's description were changed, and the score after that)
