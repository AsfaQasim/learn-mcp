# Business oracle: step 18

Business questions about the sample sales, each with an answer that **I worked out another way**: my own SQL on the Neon branch, or a spreadsheet of the seed rows. Never from this server, its code or its tests.

> The questions are Claude's suggestions. **PENDING (learner):** choose the cases that matter to Stockroom (keep at least ten, change any of them), decide the match rule, and fill in **Answer** and **How I got it**. Claude has not worked out any answer.

## The match rule

Proposed: money exact to the cent, counts exact, names exact except for capital letters. Decision: PENDING (learner)

## Cases

**A** is the test user of company A, which holds the sample sales. **B** is the test user of company B, which has none. Write the answer as a plain number, a name, or `refused`. *Read* is the place in the tool's structured result that `npm run oracle` compares.

| # | Asked as | Question | Call | Read | Answer | How I got it |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | A | Money total: what were our sales in October 2026? | `get_sales_summary {"group_by":"month","from":"2026-10-01","to":"2026-10-31"}` | totals.revenue |  |  |
| 2 | A | Money total: what were our sales in all the orders we have? | `get_sales_summary {"group_by":"month","limit":36}` | totals.revenue |  |  |
| 3 | A | Ranking: which customer spent the most in 2026? | `answer_business_question {"question":"best_customers","from":"2026-01-01","to":"2026-12-31"}` | rows.0.customer |  |  |
| 4 | A | Ranking: which product earned the most in the third quarter of 2026? | `answer_business_question {"question":"top_products","from":"2026-07-01","to":"2026-09-30"}` | rows.0.product |  |  |
| 5 | A | Ranking: which city brought in the most money? | `answer_business_question {"question":"revenue_by_city"}` | rows.0.city |  |  |
| 6 | A | Count: how many orders did customer 3 place in January 2026? | `list_orders {"customer_id":3,"from":"2026-01-01","to":"2026-01-31"}` | matching.orders |  |  |
| 7 | A | Date edge: how many orders are dated exactly 31 January 2026? | `list_orders {"from":"2026-01-31","to":"2026-01-31"}` | matching.orders |  |  |
| 8 | A | Date edge: what were the sales of February 2026, its last day included? | `get_sales_summary {"group_by":"month","from":"2026-02-01","to":"2026-02-28"}` | totals.revenue |  |  |
| 9 | A | Price at the time of sale: what did the products earn at the price paid, in September 2026? Prices changed that day | `get_sales_summary {"group_by":"product","from":"2026-09-01","to":"2026-09-30"}` | totals.revenue |  |  |
| 10 | A | Empty result: how many orders were there in January 2024? | `list_orders {"from":"2024-01-01","to":"2024-01-31"}` | matching.orders |  |  |
| 11 | B | Other company: what were the sales in October 2026, asked by company B? | `get_sales_summary {"group_by":"month","from":"2026-10-01","to":"2026-10-31"}` | totals.revenue |  |  |
| 12 | B | Other company: B records an order for company A's customer 4 | `create_order {"customer_id":4,"items":[{"sku":"SKU-003","quantity":1}]}` | orderNo |  |  |

## How to work out an answer

Open the Neon Console, the SQL Editor, branch `shared-dev`, database `stockroom`. The sample sales belong to the company `demo-stockroom`, and the test companies get a copy of the same rows. Write **your own** query on `orders` and `order_items`, for example starting from this one, and keep it in the last column or below the table:

```sql
SELECT count(*) FROM orders WHERE org_id = 'demo-stockroom' AND order_date = DATE '2026-01-31';
```

## Compare

```bash
npm run oracle -- <server origin> --seed staging
```

It writes `verification/comparison.md`. Before each release, run it on **staging**. If every case matches on the first run, add one that must fail (for example a wrong total), check that it is reported as a mismatch, note that in `VERIFICATION.md`, and take it out again.
