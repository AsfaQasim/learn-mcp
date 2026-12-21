# Business oracle: Stockroom Inventory

> **PENDING (learner).** The cases must come from the **client's acceptance tests** (`CLIENT.md`, section 5), which need the client interview first. The rows below are examples that Claude suggests, so that the talk has a starting point and the comparison can be tried out. Replace them with the client's, write the acceptance test's number in **From**, and work out every answer yourself from the sample rows. Claude has not worked out any answer.

## The match rule

Proposed: money exact to the cent, stock counts exact, names exact except for capital letters. Decision: PENDING (learner)

## Cases

**A** is the manager of company A (the grocer sample). **B** is the manager of company B (the pharmacy sample). Write the answer as a plain number, a name, or `refused`.

| # | Asked as | Question | Call | Read | Answer | How I got it |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | A | How many of our products are low? | `show_stock {}` | low |  |  |
| 2 | A | How many packs of LENTIL-001 are on the shelf? | `get_product {"sku":"LENTIL-001"}` | product.inStock |  |  |
| 3 | A | What is the total of the order PO-0002? | `show_purchase_order {"order_no":"PO-0002"}` | total |  |  |
| 4 | A | Which supplier brings the order PO-0001? | `show_purchase_order {"order_no":"PO-0001"}` | supplier |  |  |
| 5 | A | Ranking: which low product has the least on the shelf? | `show_stock {"low_only":true}` | products.0.sku |  |  |
| 6 | A | Edge: is a product that stands exactly at its reorder point low? Use a product of your choice | `get_product {"sku":"MILK-001"}` | product.low |  |  |
| 7 | A | Empty result: how many products match "chocolate"? | `show_stock {"search":"chocolate"}` | total |  |  |
| 8 | B | How many of our products are low, asked by the pharmacy? | `show_stock {}` | low |  |  |
| 9 | B | Other company: the pharmacy asks for the grocer's YOGURT-500 | `get_product {"sku":"YOGURT-500"}` | product.inStock |  |  |
| 10 | B | Other company: the pharmacy approves the grocer's order PO-0002 | `approve_purchase_order {"order_no":"PO-0002"}` | status |  |  |

The sample rows are in `scripts/lib/seed.ts` (`SAMPLES`). Put them in a spreadsheet and work it out there: stock = opening stock minus sold.

## Compare

```bash
npm run oracle -- <staging origin> --seed staging
```

It writes `verification/comparison.md`. If every case matches on the first run, add one that must fail, check that it is reported, and take it out again.
