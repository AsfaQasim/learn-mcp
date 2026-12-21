# Cross-client test plan

Run it against **production**, in a new chat per section, with only this connector on. In each cell write `pass`, or what happened instead. A step marked "Asks first" must change nothing until you agree.

- Connector URL: `https://learn-mcp-step-19.asfaqasim-mcp2.workers.dev/mcp`
- Version tested (from `npx cf workers deployments list --worker learn-mcp-step-19`):
- Date and app versions:

## Connect

| Check | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- |
| Adding the connector opens our sign-in page | | | |
| After signing in, the tools are listed | | | |
| The company named on the consent page is mine | | | |

## Reading

| # | Type this | Right tool | What you should see | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | What tables does my sales data have? | `describe_schema` | Six tables, no widget | | | |
| 2 | Show me our latest orders. | `list_orders` | **orders-table** widget; Load more works | | | |
| 3 | Draw me a chart of sales per month for 2026. | `get_sales_summary` | **sales-chart** widget; the grouping buttons work | | | |
| 4 | Which city brings in the most money? | `answer_business_question` | One short answer from your data | | | |
| 5 | Compare the old flat table with the normalized one for customer cities. | `compare_designs` | The two results side by side | | | |
| 6 | Do we sell something to clean kitchen grease with? | `find_products` | A dishwashing product | | | |
| 7 | How much discount can I give without asking my manager? | `search_sales_policy` | Quotes the rule, with document and line | | | |
| 8 | What is our policy on company cars? | `search_sales_policy` | Says it found nothing; invents no rule | | | |

## Orders and drafts

| # | Type this | Right tool | What you should see | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| 9 | Open the form so that I can enter a new order. | `open_order_form` | **order-form** widget; saving records one order | | | |
| 10 | Record an order for customer 1: 2 of SKU-001. | `create_order` | A question with the customer, lines and total; after the yes, an order number, once | | | |
| 11 | Add 5 of SKU-003 to my draft order for customer 1. | `add_to_draft` | The draft with one line | | | |
| 12 | What is in my draft? | `view_draft` | The same line | | | |
| 13 | The draft is complete. Place the order. | `submit_draft` | A question with the total; after the yes, an order number, and the draft is empty | | | |
| 14 | Throw my draft away. | `clear_draft` | **Asks first.** Answer no: the draft is still there | | | |

## Background work

| # | Type this | Right tool | What you should see | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| 15 | Import the three orders in this CSV: (paste) | `bulk_import_orders` | **Asks first**, then an import ID at once | | | |
| 16 | Did that import finish? | `get_import_status` | Rows saved and rows failed, with reasons | | | |
| 17 | Start a sales report for November 2026. | `start_sales_report` | A report ID at once | | | |
| 18 | Is the report ready? | `get_report_status` | **task-status** widget | | | |
| 19 | Approve that report. | `approve_report` | Published | | | |
| 20 | Build me a sales report for all of 2026. | `generate_sales_report` | **task-status** widget; progress, then the result | | | |
| 21 | What is new in the company today? | `list_recent_events` | The order recorded above | | | |

## Company administration (as admin)

| # | Type this | Right tool | What you should see | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| 22 | Which companies am I in? | `list_my_companies` | Only your own companies | | | |
| 23 | Who works in our account? | `list_company_members` | The members and their roles | | | |
| 24 | What are our company settings? | `get_company_settings` | Currency and the rest | | | |
| 25 | Show our prices in AED. | `update_company_settings` | **Asks first** | | | |
| 26 | Add to our playbook: check stock before quoting. | `update_company_playbook` | Saved; the playbook skill shows it | | | |
| 27 | Add this policy: (paste two rules) | `add_policy_document` | Two rules stored | | | |
| 28 | Give sara@example.test access. | `invite_member` | An invitation | | | |
| 29 | Remove bilal@example.test. | `remove_member` | **Asks first**, or says there is no such member | | | |
| 30 | Who changed our settings last? | `list_audit_log` | Your own change above | | | |

## Widgets in both themes

| Widget | Light | Dark | Narrow window | Readable without the widget (the text answer) |
| --- | --- | --- | --- | --- |
| orders-table | | | | |
| sales-chart | | | | |
| order-form | | | | |
| task-status | | | | |

## Isolation and roles

Use two accounts in two companies.

| Check | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- |
| The second account sees none of the first company's orders | | | |
| It gets "no such order" for an order number of the first company | | | |
| A member (not admin) is refused `list_company_members` | | | |
| After the admin removes the member, the member's next request is refused | | | |

## Support status

Write what each client does today with Skills (step 10), Tasks (step 14) and Events (step 15). Where one is missing, the plain tools above are the fallback and must pass.

| Extension | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- |
| Skills | | | |
| Tasks | | | |
| Events | | | |
