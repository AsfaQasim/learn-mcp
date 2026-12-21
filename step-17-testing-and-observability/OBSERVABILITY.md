# Observability: where to look when something breaks

Every tool call leaves three traces of itself: a log line, a span in a trace, and a row in the company's audit log. All three carry the same **request ID**, and so does all the background work that the call starts.

## Start here

| The report | Look at | Then |
| --- | --- | --- |
| "The tool says done, but nothing was saved" | The audit log: `list_audit_log`, as that company's admin | Take the request ID, and search the logs for it |
| "It is slow" | The trace of one slow call: which span is long? | A long `db` span: was the database asleep (first call after a pause)? A long `ai.embed`: Workers AI |
| "The app says it is not allowed" | The log line of the call. `refused` means that a rule said no | `errorType: "scope"` means the connection lacks the scope (403); `invalid_input` or `unknown_tool` means the SDK refused the call before any tool ran. No line at all means the token itself was refused: look for a 401 |
| "My import or report never finished" | Logs with the request ID: `import_batch`, `sales_report` | `outcome: "retry"` again and again: the database. `refused_removed` or `refused_demoted`: the person lost the right |
| "An event did not arrive" | Logs: `event_publish`, `event_deliver` | `error` has the reason: `timeout`, `http_5xx`, `given_up`. The event is still there for `events/poll` |
| "Everything fails" | `db_error`, `tenant_resolution_failed` and `user_state_error` in the last minutes | Neon and Cloudflare status pages |

## The log line of a tool call

```json
{ "event": "tool_call", "tool": "create_order", "outcome": "ok", "durationMs": 214, "orgId": "...", "userId": "...", "requestId": "..." }
```

`outcome` is `ok`, `refused` (a rule or the input said no), `needs_confirmation` or `error`. An `error` also has `errorType`, such as `database`. So does a call that was refused before any tool ran: `scope`, `invalid_input` or `unknown_tool`. Those lines are in the logs only, not in the audit log.

Never in a log, a span or the audit log: arguments, results, names, email addresses, tokens, connection strings. IDs only.

## The spans

| Span | What it covers | Attributes |
| --- | --- | --- |
| `tool <name>` | One tool call, from the door to the answer | `outcome`, `request_id` |
| `db <operation>` | One transaction: connect, set the company, queries, commit | `db.mode`, `tenant.tier`, `request_id` |
| `queue import_batch` | One message of a bulk import | `attempts`, `outcome`, `request_id` |
| `queue event_publish`, `queue event_deliver` | One message on the events queue | `attempts`, `outcome`, `request_id` |
| `queue send` | Handing messages to a queue | `messages`, `request_id` |
| `workflow status` | Asking the engine how a report run is doing | `request_id` |
| `workflow create`, `workflow send_event`, `workflow terminate` | Starting a report run, sending it an answer or an approval, stopping it | `request_id` |
| `workflow step: <name>` | One try of one step of a report run | `request_id` |
| `ai.embed` | One question turned into an embedding | `request_id` |

Cloudflare adds its own spans inside these, for requests, KV, D1, Durable Objects and queues.

A queue message and a Workflow step start a trace of their own. Cloudflare does not join it to the trace of the tool call, so use the request ID: it travels in the tenant envelope, and every span and log line has it.

## Commands

Claude can run these, and you approve them. Run them in this folder, so that the right account is used.

```bash
npx cf observability tail --worker learn-mcp-step-17     # live, while you reproduce the problem
npx cf o11y telemetry query --help                       # stored logs and traces
```

In the dashboard: **Workers & Pages**, then `learn-mcp-step-17`, then **Observability**. On the free plan, logs are kept for three days.

## What to count

- **Errors per tool:** `outcome = error`, grouped by `tool`.
- **Refusals per tool:** a sudden rise after a release often means that a description or a schema changed.
- **Duration:** the slowest five percent per tool. The database sleeps after five minutes without use, so the first call of the day is always slow.
- **`audit_write_failed`:** should be zero. If it is not, the audit log has a gap, and this log line holds the same facts.
