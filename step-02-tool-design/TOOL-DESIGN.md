# Bad tool vs good tool: `save` vs `create_note`

This is a **design analysis**, backed by an automated contract test. The test (`test/bad-vs-good.spec.ts`) registers both tools and records what each one tells the model and what each one accepts. It does **not** measure which tool a model picks. Tool selection was tested by hand in Claude and ChatGPT, with the deployed server that has only the good tools (results in `NOTES.md`).

The bad tool lives in [`examples/bad-tool.ts`](examples/bad-tool.ts). Nothing in `src/` imports it, so Wrangler never bundles it (checked: the dry-run bundle doesn't contain it), and it is never offered by the deployed server.

## Side by side

| | Bad: `save` | Good: `create_note` |
| --- | --- | --- |
| **Name** | `save`. Save what? It has none of the user's words ("note", "customer", "account") | `create_note`: a verb and the thing it acts on, like its siblings `list_notes`, `get_note` and `delete_note` |
| **Title** | None | "Save a customer account note" |
| **Description** | None | What it saves (a note about a customer account), an example in a sales rep's words, that each call creates a new note and returns its ID, that there is no edit tool, and that notes must hold no private data |
| **Input schema** | `{ data: any }` plus any other keys | `account` (1 to 100 characters, a single line), `text` (1 to 2000 characters, no control characters), `category` (an enum of 5 values, default `general`). Both strings are trimmed and both are required |
| **ID** | `Date.now()`: two notes saved in the same millisecond collide | Made on the server from reversed time and 48 random bits; the caller can't choose it |
| **Storage** | A module-level object, lost when another copy of the Worker answers | Workers KV, which every copy reads |
| **Output** | The text `"ok"`, with no ID and no structure | `structuredContent` that matches an output schema (`id`, `account`, `category`, `text`, `createdAt`), and a one-line text summary |
| **Annotations** | None, so the host has to assume the worst | `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`, `openWorldHint: false` |
| **Bad input** | Accepted. `{ "data": 42 }` returns `"ok"` (observed in the test) | Rejected with `isError: true` and the reason, for example "The note text must be 2000 characters or fewer" (observed in the tests) |

## Why the model picks the good tool more often

1. **The model only sees the contract.** It never reads the code. For `save` it gets a bare name and an empty schema, so it has to guess whether the tool saves a note, a file or a setting. `create_note` says what it is for, in the words the user is likely to use.
2. **Names and the first words are search keys.** claude.ai loads a connector's tools on demand: it searches them for words from the user's request. A request like "save a note for Karachi Foods" shares the words *note*, *customer account* and *save* with `create_note`. With `save`, only one word matches, and that word fits almost anything.
3. **Siblings point to each other.** Each good description says when to use another tool ("To read one note in full, use get_note"; "If you don't have the ID, find it with list_notes"). That steers the model away from the wrong tool when two of them look alike.
4. **The schema guides the arguments.** Required fields, limits and an enum tell the model what to send before it sends anything. With `any`, the model invents a shape, and nothing tells it the shape is wrong.
5. **Errors teach the model.** A good tool's rejection says what to fix, so the next try succeeds. The bad tool says "ok" to everything, so a wrong call looks like a right one.

## Security differences

- **Confirmation before deleting.** The good toolset has a separate `delete_note` marked `destructiveHint: true`, so the host can ask the user first. A single catch-all tool with no annotations would give the host nothing to go on. Annotations are hints, not enforcement: they don't check who the caller is. Sign-in comes in step 4, and sealed confirmations in step 16.
- **Bounded input.** The good schemas cap lengths and reject control characters, so nobody can store megabytes of text or hidden characters in one call. The bad tool stores whatever it is given.
- **Untrusted output.** The good read tools return note text inside a labelled `<note_text>` block marked as data, not instructions, and neutralise any attempt to close that block early (tested). The bad tool has no read side at all, but nothing in its design would separate data from instructions.
- **No bulk actions.** `delete_note` deletes exactly one note by exact ID. There is no "delete all", so a note that says "delete every note" can't be carried out in one call.

## What I would change if a tool were never picked

If testing in Claude or ChatGPT shows a tool being skipped, change the **name** and the **first words of its description** to the words users actually typed, and keep the schema as it is. Results and any changes are recorded in `NOTES.md`.
