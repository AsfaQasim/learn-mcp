# Verification: Stockroom Inventory

**Status: PENDING.** Levels 1 and 2 have run. Levels 3 and 4 need the deployed server and the learner's own answers, so this package is not complete, and the step must not be tagged with it as it stands. The guide is [Agentic Application Verification](../docs/agentic-app-verification.md).

Commit checked so far: `20b494b` (21 December 2026). Before tagging, rerun every level on the commit that will be tagged and replace this line.

| Level | What ran | Result | Evidence |
| --- | --- | --- | --- |
| 1. Source code | Architecture check and typecheck, in CI | pass | [step-21 release](https://github.com/AsfaQasim/learn-mcp/actions/runs/50739861057) |
| 2. Automated tests | The whole Vitest suite on real Postgres, cross-tenant tests included | pass | the same CI run |
| 2. Evals | 25 prompts in claude.ai, Claude Desktop and ChatGPT | PENDING | `evals/RESULTS.md` |
| 3. Browser | An agent drives a real browser against **staging**, as test users only | PENDING | `verification/browser/` |
| 4. Domain | `npm run oracle` compares the server with `verification/oracle.md` | PENDING (learner fills in the answers first) | `verification/comparison.md` |

## Two decisions of mine

- **Browser driver, and why:** PENDING (learner). The options: Claude in Chrome or the Claude app's own browser (nothing to install, uses your Claude plan), Chrome DevTools for agents (free, an extra MCP server), Playwright (free, a script you keep and rerun, installs a browser).
- **Oracle cases and match rule, and why these matter to Stockroom:** PENDING (learner)

## What failed and what I changed

- Level 2, 21 December 2026: the test for the limit on all calls failed on GitHub at commit `c3f276a`, because it could start late in a one-minute window. The test now starts in a new minute, with the same limit, and passes. The server did not change.
- Levels 3 and 4: PENDING

## What this does not prove

- Nothing yet about the live server, the widgets on a screen, or whether the business answers are right (levels 3 and 4 have not run).
- The tests use sample data and a handful of companies, not real customers or real volumes.
- To add after levels 3 and 4: PENDING
