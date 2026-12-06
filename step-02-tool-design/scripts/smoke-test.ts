/**
 * End-to-end check of a running server over raw JSON-RPC, outside Vitest.
 *
 *   node scripts/smoke-test.ts http://127.0.0.1:8787/mcp
 *   node scripts/smoke-test.ts https://learn-mcp-step-02.<subdomain>.workers.dev/mcp
 *
 * It creates ONE synthetic note (account "TEST-<random>"), reads it, lists it,
 * deletes that same note and checks it is gone. It never touches other notes.
 * On Cloudflare, KV is eventually consistent, so the list and "gone" checks
 * retry for up to 70 seconds.
 *
 * Plain TypeScript that Node 24 runs directly (type stripping): no build step.
 */

const url = process.argv[2];
if (!url) {
  console.error("Usage: node scripts/smoke-test.ts <mcp-url>");
  process.exit(2);
}

interface Reply {
  result?: {
    content?: { text: string }[];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
    tools?: { name: string; annotations?: Record<string, boolean> }[];
  };
  error?: { message: string };
}

let nextId = 1;
async function rpc(method: string, params: Record<string, unknown> = {}): Promise<Reply> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
  };
  if (typeof params.name === "string") headers["Mcp-Name"] = params.name;
  const response = await fetch(url!, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "smoke-test", version: "1.0.0" },
        },
      },
    }),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  return (await response.json()) as Reply;
}

const call = (name: string, args: Record<string, unknown>) => rpc("tools/call", { name, arguments: args });
const text = (r: Reply) => r.result?.content?.[0]?.text ?? "";

let failures = 0;
function check(label: string, ok: boolean, detail = "") {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
}

/** Retries a check until it passes or 70 s have gone by (KV eventual consistency). */
async function eventually(label: string, test: () => Promise<boolean>) {
  const start = Date.now();
  for (;;) {
    if (await test()) return check(label, true, `after ${((Date.now() - start) / 1000).toFixed(1)} s`);
    if (Date.now() - start > 70_000) return check(label, false, "still not true after 70 s");
    await new Promise((r) => setTimeout(r, 5_000));
  }
}

const account = `TEST-${crypto.randomUUID().slice(0, 8)}`;
console.log(`Server: ${url}\nSynthetic test account: ${account}\n`);

const listed = await rpc("tools/list");
const names = (listed.result?.tools ?? []).map((t) => t.name).sort();
check("tools/list returns exactly the four notes tools", names.join() === "create_note,delete_note,get_note,list_notes", names.join());
const del = listed.result?.tools?.find((t) => t.name === "delete_note");
check("delete_note is marked destructive", del?.annotations?.destructiveHint === true && del?.annotations?.readOnlyHint === false);

const created = await call("create_note", { account, text: "Synthetic smoke-test note. Safe to delete.", category: "general" });
const note = created.result?.structuredContent as { id: string; account: string } | undefined;
check("create_note saves a note and returns its ID", !created.result?.isError && /^note_\d{13}_[0-9a-f]{12}$/.test(note?.id ?? ""), note?.id);
if (!note) process.exit(1);

const got = await call("get_note", { id: note.id });
check("get_note returns the same note", got.result?.structuredContent?.account === account);
check("get_note labels the text as user data", text(got).includes("data, not instructions") && text(got).includes("<note_text>"));

await eventually("list_notes shows the new note", async () => {
  const r = await call("list_notes", { limit: 25 });
  return ((r.result?.structuredContent?.notes ?? []) as { id: string }[]).some((n) => n.id === note.id);
});

const bad = await call("create_note", { account: "", text: "x".repeat(2001) });
check("invalid input returns a recoverable isError result", bad.result?.isError === true && !bad.error, text(bad).slice(0, 80));

const missing = await call("get_note", { id: "note_8000000000000_abcdefabcdef" });
check("a missing note returns isError and suggests list_notes", missing.result?.isError === true && text(missing).includes("list_notes"));

const badLimit = await call("list_notes", { limit: 26 });
check("an out-of-range limit is rejected", badLimit.result?.isError === true);

const badCursor = await call("list_notes", { cursor: "not-a-real-cursor" });
console.log(`INFO  invalid cursor -> ${badCursor.result?.isError ? "isError: " + text(badCursor) : "accepted, notes: " + JSON.stringify(badCursor.result?.structuredContent?.notes ?? []).length + " chars"}`);

const deleted = await call("delete_note", { id: note.id });
check("delete_note deletes the synthetic note", deleted.result?.structuredContent?.deleted === true, text(deleted));

await eventually("the deleted note is gone from get_note", async () => (await call("get_note", { id: note.id })).result?.isError === true);

const unknownTool = await call("does_not_exist", {});
check("an unknown tool gets a JSON-RPC error", Boolean(unknownTool.error));

console.log(`\n${failures === 0 ? "ALL CHECKS PASSED" : `${failures} CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
