# Step 00: Readiness Check — Notes

Fork: https://github.com/AsfaQasim/learn-mcp (local clone at `E:\learn-mcp-ready`)
Date: 2026-12-05

## Tool versions

Verified on 2026-12-05 with the E: drive Node.js first on PATH for the session (`$env:Path = "E:\tools\node-v24.23.0-win-x64;" + $env:Path`).

| Tool | Version | Status |
| --- | --- | --- |
| `node --version` | v24.23.0 (`E:\tools\node-v24.23.0-win-x64\node.exe`) | OK: meets 24.22.1 or later |
| `npm --version` | 11.21.3 | OK |
| `git --version` | 2.51.0.windows.2 | OK |
| `npx wrangler --version` | 4.171.0 | OK |
| `npx cf --version` (from a step folder) | 1.1.0, seen 2026-12-20 | OK: the bootcamp moved from Wrangler to the Cloudflare CLI |
| HTTPS from Node.js | `fetch` to `api.github.com` returned 200, `application/json` | OK |

Limitation: without that PATH line, `node` still resolves to the old system install `C:\Program Files\nodejs` (v24.14.1, below 24.22.1). Until that install is removed, I put the E: drive Node.js first in each terminal session, and Claude Code commands do the same.

## Readiness checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Pending: passes once the `step-00: readiness check` commit and the `step-00-done` tag are visible on my fork | |
| 2. The terminal | Passed. Versions: all four tools print a version, Node.js v24.23.0 from the E: drive. Environment variable: `dev` in the first window, blank in a new window, because `$env:` sets it only for that PowerShell process, not as a saved User or System variable | None needed |
| 3. Reading TypeScript | Passed (all three questions answered correctly without running the code: Zod `.int()` rejects 2.5 before any request; `await` turns the `fetch` Promise into a `Response`; a 404 makes `res.ok` false and returns "Stock service answered 404") | None needed |
| 4. HTTP, JSON and APIs | Pending | |
| 5. SQL basics | Pending | |
| 6. Keeping secrets safe | Pending: `.gitignore` rules confirmed (line 11 `.dev.vars`, line 12 `.dev.vars.*`, line 13 `!.dev.vars.example`; `git check-ignore` confirms `.dev.vars` is ignored and `.dev.vars.example` is not); questions not yet answered | |
| 7. Working with Claude in a Claude project | Pending: partly verified (see below) | |

### Check 7 evidence

| Requirement | Result |
| --- | --- |
| Folder and fork connected, rule against committing or pushing | Verified with a deviation: Claude Code in VS Code opened on the local clone, whose `origin` is my fork. The rule is enforced by deny rules in my Claude Code user settings (`git commit`, `git push`, `git tag`, `gh pr create`), not only by an instruction. |
| Claude proposes a plan before acting; I approve or refuse each command | Partly verified: on 2026-12-05 Claude showed a plan before changing NOTES.md, and I reviewed and approved it (once in chat, once in Plan mode). Approving a permission request, refusing one, and the deny-rule test are still pending. |
| `build-mcp-server` skill started by me, deployment question answered without editing files | Verified: I started the skill, and Claude answered "remote Streamable HTTP server" without editing files. |
| Claude's account of its permissions, folders and accounts matches my settings | Verified: the answer matched `~/.claude/settings.json` and the actual logins. |
| No commit that I did not make | Verified on 2026-12-05: no local commits or tags; `HEAD` is the upstream merge `ad3eb75`. |

## Environment deviations

- **Claude Code in VS Code instead of a Claude project.** I work with the Claude Code extension in VS Code, opened on my local clone. Repo skills load from `.claude/skills/`. The rule against committing is enforced by permission deny rules, and deploy, secret and login commands require my approval (ask rules).
- **Git CLI instead of GitHub Desktop.** My C: drive has very little free space, so I review diffs, commit, tag and push with the Git command line in my own terminal. Claude never commits, tags or pushes.
- **Node.js on the E: drive.** Because of the C: drive space limit, Node.js v24.23.0 is a portable install at `E:\tools\node-v24.23.0-win-x64` (checksum and signature verified), and the npm cache is at `E:\npm-cache`. The old system Node.js still comes first on the default PATH (see the limitation under Tool versions).
- **Fork sync.** On 2026-12-05 my fork on GitHub matched upstream (`62e9a64`), and I fast-forward my local `main` to it with `git pull --ff-only` before committing these notes. The upstream changes did not touch `step-00-readiness-check/` or `.gitignore`.

## Account readiness

| Account or tool | Status on 2026-12-05 |
| --- | --- |
| GitHub (git) | Signed in through Git Credential Manager; `origin` is my fork. |
| GitHub CLI (`gh`) | Token invalid. Not required, because I use the Git CLI. |
| Cloudflare (`wrangler`) | Not logged in. Pending for Step 01: run `npx wrangler login` myself before the first deploy. |
| Neon | Not set up yet. Needed from Step 05. |
| Stripe (test mode) | Not set up yet. Needed in Step 20. |

## Reflection

- **What I learned:** _(to write in my own words)_
- **What was hard and how I got past it:** _(to write in my own words)_
- **What I will learn next on my own:** _(to write in my own words)_
