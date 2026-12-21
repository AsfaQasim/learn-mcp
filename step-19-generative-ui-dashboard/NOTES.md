Live URL: PENDING (not deployed yet).

# Step 19 notes: an intent-driven sales dashboard

Status (21 December 2026): built and tested, **not deployed**. The typecheck, the architecture check and every test file pass, on this PC and in CI on GitHub (commit c3f276a). The 20 prompts have not been tried in a client yet.

## What this step adds

- **`show_dashboard`**: one read-only tool that builds a screen from one to six parts the model chooses. [DASHBOARD.md](DASHBOARD.md) has the design, the ten intents and the source of each part.
- **A widget library** (`widgets/ui.tsx`): KPI cards, table, bar chart, form field and report, with the same props and one theme. The four widgets of the earlier steps now use it too.
- **The monthly-sales-review skill, version 1.1.0**: it gets its screen with one call instead of four.
- **[evals/DASHBOARD-RESULTS.md](evals/DASHBOARD-RESULTS.md)**: 20 prompts with the right tool, widget and parts, to fill in by hand.

## How to run it

```bash
cd step-19-generative-ui-dashboard
npm install
# .dev.vars (from .dev.vars.example) and .env.neon (from .env.neon.example), both git-ignored
npm run neon:migrate -- dev        # migrations on the development branch
npm run neon:connector -- dev      # a password for the role the Worker uses
npm run typecheck
npm test                           # makes its own database on the development branch and drops it
npm run check:architecture         # the boundaries in ARCHITECTURE.md
npm run eval:retrieval             # the retrieval question set with the test embedder
npm run db:migrate:local           # the local sign-in database
npm run dev                        # the Worker on this computer, at /mcp
```

Production and staging, only with approval: `npm run neon:migrate -- prod --confirm-production` first, then `npm run deploy:staging`, the checks in [RELEASE.md](RELEASE.md), and `npm run deploy:production`.

## Choices

- **One new tool, not one for each widget.** Nine tools that differ only in the picture would make the model's choice harder. One tool with a list of parts lets it combine them.
- **No new SQL.** Each part calls a query that the tests of steps 5 to 13 already cover, so the dashboard opens no new way to the data.
- **At most six parts.** More than that stops being an answer to a question.
- **No forecast.** The server has recorded sales only. The tool says so, so the model does not invent one.
- **The period before is fixed by a rule** and not chosen by the model: whole months are compared with as many whole months, other periods with as many days.

## Tests

- `test/dashboard.spec.ts`: the parts and their order, the same numbers as `get_sales_summary`, an empty company, a draft that cannot be reached, and everything the tool must refuse.
- `test/tenancy/dashboard-isolation.spec.ts`: all nine parts for two companies in the same tables. The dashboard is also in the cross-tenant suite, on both tiers.

Results: every test file passes, on this PC and in CI on GitHub (commit `20b494b`, 21 December 2026).

## Deployment

As in step 18 the code has a staging and a production mode. For this step only production is needed: a Neon branch `step-19` from `step-18`, a D1 database, a KV namespace, the queues and two Hyperdrive configurations (caching off). The IDs in `environments.ts` are placeholders until then.

## Where generative UI helps, and where a fixed UI is better

A first version from building it. The learner corrects it after the 20 prompts.

- **It helps** when a question needs two or three views together, when the period changes every time, and for people who ask once a month and would never learn a menu.
- **A fixed screen is better** for work repeated all day, like entering orders, where every field should be in the same place (so the order form is fixed), for numbers that must look the same for everyone, like a board report (so the published report is fixed), and for anything that cannot be undone.

## To do by the learner

1. Run the 20 prompts in Claude and ChatGPT, fill in `evals/DASHBOARD-RESULTS.md`, and correct the section above with what you saw.
2. Save `claude.png` and `chatgpt.png`, each showing two intents that gave two different screens.

## Reflection (to be written by the learner)

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
