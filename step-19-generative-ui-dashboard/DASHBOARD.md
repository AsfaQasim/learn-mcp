# The dashboard: from a sentence to a screen

There is no menu and no fixed page. The user says what they want to know, the model chooses a tool and the parts of the screen, and the server fills them with the company's live data.

## Who decides what

| Decision | Made by |
| --- | --- |
| What the user wants, and for which dates | the model |
| Which approved parts to show, in which order | the model, from an enum of nine |
| What a part looks like | the widget library, `widgets/ui.tsx` |
| Which numbers it holds | the server, from fixed queries (`src/dashboard.ts`) |
| Which company, which user | the verified token. No tool has an input for either |
| Anything that writes | the user, by a button in the form or a confirmation (`src/guard.ts`) |

In the book's terms (lesson 20.10) this is the **approved parts** kind of screen. The model cannot send HTML, a layout or a number, so a bad instruction in a customer's name can at worst choose the wrong part.

## The library

| Component | Question it answers | Used by |
| --- | --- | --- |
| `KpiCards` | How did we do? | dashboard |
| `BarChart` | Which is biggest? Is it growing? | dashboard, sales-chart |
| `DataTable` | Which ones, with which details? | dashboard, orders-table, report |
| `Form`, with `Field` for each input | What should be entered? | order-form |
| `Report` | Is it done, and what came out? | dashboard, task-status |

The parts that show data take the same props: `title`, `note`, `bare` and their data. All colours come from the host's theme through `styles.css`. A chart also gives its numbers as a list to screen readers.

## Ten intents

| # | The user asks | Tool | Parts or widget | Skill |
| --- | --- | --- | --- | --- |
| 1 | "How did we do last quarter?" | `show_dashboard` | kpis, revenue_trend | |
| 2 | "Just the key figures for June" | `show_dashboard` | kpis | |
| 3 | "Revenue, best products and latest orders on one screen" | `show_dashboard` | kpis, top_products, recent_orders | |
| 4 | "Where do we sell the most?" | `show_dashboard` | revenue_by_city, kpis | |
| 5 | "What is still open on my desk?" | `show_dashboard` | my_draft, latest_import, latest_report | |
| 6 | "Draw sales per month, I want to switch to products" | `get_sales_summary` | sales-chart | |
| 7 | "Page through the orders of customer 3" | `list_orders` | orders-table | |
| 8 | "I want to type in a new order" | `open_order_form`, then the user's button calls `create_order` | order-form | |
| 9 | "Build the full report for 2025" | `generate_sales_report` | task-status | |
| 10 | "Do the monthly review for May" | `show_dashboard`, `list_orders`, then written text | dashboard | monthly-sales-review, company-playbook |

A question with one number as its answer ("what is our average order?") gets a sentence and no screen: `answer_business_question`.

## Where each part comes from

| Part | Source |
| --- | --- |
| kpis, revenue_trend, top_products, top_customers, revenue_by_city, recent_orders | Neon, with the queries of steps 5 and 6 |
| my_draft | the user's own Durable Object (step 11) |
| latest_import | Neon, written by the queue's consumer (step 12). Only the user's own import |
| latest_report | Neon, written by the Workflow (step 13). The user's own, or one published to the company |

All Neon parts of one dashboard are read in one transaction. The draft is read separately: if its object is down, its part says so and the rest of the screen still appears.

## Without widgets

Every result also holds the same screen as text, so an app without MCP Apps can answer the same question.
