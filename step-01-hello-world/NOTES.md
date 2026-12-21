**Live MCP URL:** https://learn-mcp-step-01.asfaqasim145.workers.dev/mcp

# Step 01 Notes: Hello World MCP Server

## Done when

_PENDING (learner): one "Done when" sentence, in my own words._

## What I built

A minimal, stateless remote MCP server for Stockroom, deployed to Cloudflare Workers as `learn-mcp-step-01`, serving Streamable HTTP at `/mcp` with no auth. It has two tools:

| Tool | Input | Returns |
| --- | --- | --- |
| `greet` | `name` (required string, 1 to 100 characters, trimmed) | A friendly greeting, as text and as `structuredContent { greeting }` |
| `get_time` | `timezone` (optional IANA name, up to 64 characters; UTC when left out) | The current time as text and as `structuredContent { timezone, iso, local }`. An unknown timezone returns a recoverable `isError: true` message |

Both tools are marked read-only (`readOnlyHint: true`, `destructiveHint: false`, `openWorldHint: false`). `greet` is idempotent; `get_time` is not, because its answer changes every second.

### Files

| File | Purpose |
| --- | --- |
| `src/index.ts` | Worker entry point. Creates the `createMcpHandler` handler once at module level and calls it from `fetch` |
| `src/server.ts` | `createServer()`, the factory that builds a fresh `McpServer` and registers both tools on every request |
| `cloudflare.config.ts`, `vite.config.ts` | Typed Worker name, entry point and UTC compatibility date; Cloudflare Vite build |
| `tsconfig.json`, `test/tsconfig.json` | Strict TypeScript 7, type-check only (`noEmit`), `moduleResolution: "bundler"`, `isolatedModules` |
| `vitest.config.ts` | Runs the tests inside the Workers runtime with `@cloudflare/vitest-plugin` |
| `test/mcp.ts` | Test helper that sends raw stateless JSON-RPC requests to `/mcp` |
| `test/tools.spec.ts` | Tool discovery, valid and invalid inputs, default and custom timezones |
| `test/concurrency.spec.ts` | 20 concurrent `greet` calls, each checked for its own name |

### Key choices

- **SDK versions.** `agents@0.35.0` with `@modelcontextprotocol/server@2.4.0`, the exact version `agents` lists as its peer dependency. Cloudflare's handler docs still show `2.3.1`, so I followed the peer dependency, as AGENTS.md says.
- **Handler once, server per request.** The handler holds only routing configuration, so it is safe to share across requests. The `McpServer` is built inside the factory for every request, and no request data is kept in module scope.
- **`z.object(...)` schemas.** SDK v2 deprecates bare shapes such as `{ name: z.string() }`.
- **Recoverable errors.** Bad input returns `isError: true` with a message that tells the model how to fix the call, instead of throwing.

## How to run it

All commands run from `step-01-hello-world/`, with Node 24.22.1 or later (I used 24.23.0).

```powershell
npm install          # install the pinned dependencies
npm run typecheck    # cf workers types && tsc && tsc -p test
npm test             # Vitest in the Workers runtime
npm run dev          # Vite prints the local URL (5173 in the latest run); append /mcp
npm run deploy       # cf deploy; only after explicit production approval
```

### Testing both tools by hand

- **MCP Inspector (web UI):** with `npm run dev` running, start `npx @modelcontextprotocol/inspector`, choose Streamable HTTP and the printed local URL plus `/mcp` (for example `http://localhost:5173/mcp`), connect, list the tools, then call `greet` with a name and `get_time` with and without `Asia/Karachi`.
- **MCP Inspector (CLI), from a Bash shell:**
  ```bash
  npx @modelcontextprotocol/inspector --cli <url> --method tools/list
  npx @modelcontextprotocol/inspector --cli <url> --method tools/call --tool-name greet --tool-arg name=Asfa
  npx @modelcontextprotocol/inspector --cli <url> --method tools/call --tool-name get_time --tool-arg timezone=Asia/Karachi
  ```
- **Raw JSON-RPC with curl** (a stateless 2026-07-28 request, with no session and no `initialize`):
  ```bash
  curl -s -X POST <url> -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' \
    -H 'MCP-Protocol-Version: 2026-07-28' -H 'Mcp-Method: tools/call' -H 'Mcp-Name: greet' \
    -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"greet","arguments":{"name":"Asfa"},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{},"io.modelcontextprotocol/clientInfo":{"name":"curl","version":"1"}}}}'
  ```

## Verification results

All results below come from real runs. Nothing is estimated.

### Current local cf scaffold (2026-12-17)

| Check | Result |
| --- | --- |
| `npm run typecheck` | Passed: `cf workers types`, Worker TypeScript and test TypeScript; saved in `../.coordinator/test-logs/step01-cf-typecheck-rerun.log` |
| `npm run build` | Passed: Cloudflare Vite build completed; `../.coordinator/test-logs/step01-cf-build.log` |
| `npm test` | Passed: 2 files, 14/14 tests in the Workers runtime; `../.coordinator/test-logs/step01-cf-tests.log` |
| Local MCP Inspector | `tools/list` returned `greet` and `get_time`; both calls returned structured results through `cf dev` at `localhost:5173/mcp`; `../.coordinator/test-logs/step01-inspector-*.log` |

This cf build was deployed on 2026-12-21 as version `3e6743e1-2b01-477d-a827-3ea64714e025`; the live `tools/list` returned `greet` and `get_time`. The live and client results below were recorded on the earlier Wrangler deployment.

### Local (2026-12-05)

| Check | Result |
| --- | --- |
| `npm install` | 193 packages; no invalid peer dependencies (the only "unmet" entries are optional binaries for other platforms) |
| `npm run typecheck` | Pass |
| `npm test` | 14 of 14 tests pass, in 3 runs in a row |
| 20 concurrent `greet` calls (Vitest) | Pass: every reply has its own JSON-RPC id and its own UUID-based name, and contains no other request's name |
| Raw JSON-RPC (curl, 11 checks) | Both tools listed; valid calls correct; missing, blank and wrong-type names, an unknown timezone and an unknown tool all return clear errors; `GET /mcp` returns 405 |
| MCP Inspector CLI 2.17.0 | `tools/list`, `greet`, `get_time` (Asia/Karachi, default UTC and an invalid timezone) all as expected |

### Live (2026-12-06, version `1c889243-c0db-4b04-90f9-e20231e39b55`)

| Check | Result |
| --- | --- |
| `wrangler deploy` | Uploaded 1,234.74 KiB (213.46 KiB gzip), startup time 57 ms, free plan, no bindings |
| Raw JSON-RPC (curl, the same 11 checks) | Same results as local. Example: `get_time` returned "It is Sunday, December 6, 2026 at 9:33:28 AM GMT+5 (Asia/Karachi)." |
| MCP Inspector CLI 2.17.0 | `tools/list`, `greet`, `get_time` with and without a timezone: all correct |
| Legacy client (no protocol header) | `tools/list` answered over SSE with both tools |
| 20 concurrent `greet` calls over the internet | 20 of 20 correct, no cross-request names |

The deployed code is the same working tree that passed the local tests: I checked the source file checksums before deploying.

### Clients

| Client | Result |
| --- | --- |
| Claude (claude.ai, Free plan, 2026-12-06) | Verified. I added the custom connector with "No sign-in" (Claude listed it as "Asfaqasim145 MCP"). Prompt: "Use the Stockroom MCP connector and call the greet tool with the name Asfa…". Claude showed "Loaded tools, used Asfaqasim145 MCP integration" and returned the server's exact text, "Hello, Asfa! Greetings from Stockroom's MCP server." See `claude.png`, cropped from my full screenshot to remove private details |
| ChatGPT (web, Free plan, 2026-12-06) | Verified. I created a custom MCP server plugin named "Stockroom MCP" with "No authentication" and called it from a chat. ChatGPT showed the tool-call row "Greeted Asfa" and the tool's structured result `{"greeting": "Hello, Asfa! Greetings from Stockroom's MCP server."}`, the server's exact `structuredContent`. See `chatgpt.png`, cropped from my full screenshot to remove private details |

## What the concurrency test proves (and what it does not)

I broke the server on purpose, twice, to check that the 20-call test catches real leaks. Afterwards I restored the files and checked their checksums.

1. **Request data in module scope** (a module-level `lastName` variable set by `greet`): the test **failed**. The reply to Customer-01 contained Customer-20's name. So the test catches the leak the step warns about.
2. **One shared `McpServer` for every request** (`createMcpHandler(() => shared)`): the test **still passed**. With SDK 2.4.0, the handler gives each request its own transport, and `greet` keeps no state, so no name leaked in this small server.

I still build the server inside the factory, because Cloudflare's docs say not to share one global server instance. From step 4, each request's auth and user context reaches the tools through the factory, and a server shared across requests is created before any request exists, so it cannot hold that context safely.

## Known limitations

- No authentication yet (added in step 4). Anyone with the URL can call the two tools, which read nothing private.
- `get_time` uses the Workers runtime clock, which advances during I/O rather than continuously inside one request. Accuracy is to the second, which is enough here.
- The tests run one file at a time (`fileParallelism: false`) with a 30-second timeout, because of memory pressure on my machine (see Troubleshooting).

## Troubleshooting

- **Node "heap out of memory" or "Workers runtime crashed" during `npm test`.** The machine's commit memory was almost used up (Chrome, Illustrator and other apps). Closing them helps. The Vitest config runs one test file at a time and allows 30 seconds for the first, cold request.
- **First test times out at 5 seconds.** The first request loads the MCP SDK and Zod into a fresh runtime, which took about 3 seconds and longer while the machine was paging. Fixed with `testTimeout: 30_000`.
- **Tests get HTTP 403 "Missing Host header".** The handler rejects requests without a `Host` header (DNS-rebinding protection). Real clients always send one, but an in-process `exports.default.fetch` does not, so `test/mcp.ts` sets it.
- **`git fetch`/`ls-remote` fail with "Out of memory, malloc failed".** My global Git config sets `http.postBuffer` to 500 MB. I override it for one command with `git -c http.postBuffer=1048576 ...` instead of changing the global setting.
- **A hand-written `tools/call` returns error -32020 "the request headers and body disagree".** A 2026-07-28 request must repeat the tool name in an `Mcp-Name` header that matches `params.name` (and the method in `Mcp-Method`). Real clients do this for you.
- **Inspector CLI ignores `--method` in PowerShell.** PowerShell's `npx` shim did not pass the flags on. Run the CLI from a Bash shell.
- **`npm install` warns that install scripts did not run** (esbuild, workerd). Their platform binaries still installed and work: `wrangler --version`, `esbuild` and `workerd --version` all ran.

## Workflow deviations

- I use the Git command line instead of GitHub Desktop (disk space). I still review, commit, tag and push by hand, and Claude never commits or pushes.
- I build in Claude Code in VS Code rather than in a Claude project thread.
- MCP Inspector is pinned to 2.17.0, because 2.18.0 had been published less than a day before.
- `worker-configuration.d.ts` (652 KB, generated) is not committed. Run `npm run typecheck` after cloning: its first command, `wrangler types`, regenerates the file.

## Practice questions

_PENDING (learner, optional, without AI): `Practice: 1 ?, 2 ?, …`_

## Reflection

_PENDING (learner, in my own words):_

- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:
