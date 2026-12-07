import { createMcpHandler } from "agents/mcp/server";
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createServer } from "../src/server";
import { callTool, createNote, defaultScope, textOf, unitOptions, type Fetcher } from "./mcp";

const VALID_LOOKING_ID = "note_8000000000000_abcdefabcdef";

describe("invalid input returns a recoverable error, not a crash", () => {
  it.each([
    ["a missing account", { text: "Hello" }],
    ["a missing text", { account: "Karachi Foods" }],
    ["an empty account", { account: "", text: "Hello" }],
    ["a blank text", { account: "Karachi Foods", text: "    " }],
    ["an account longer than 100 characters", { account: "x".repeat(101), text: "Hello" }],
    ["a text longer than 2000 characters", { account: "Karachi Foods", text: "x".repeat(2001) }],
    ["an account with a line break", { account: "Karachi\nFoods", text: "Hello" }],
    ["a text with control characters", { account: "Karachi Foods", text: "Hi\u0007there" }],
    ["a category outside the list", { account: "Karachi Foods", text: "Hello", category: "gossip" }],
    ["a number instead of text", { account: "Karachi Foods", text: 42 }],
  ])("create_note rejects %s and saves nothing", async (_label, args) => {
    const reply = await callTool(1, "create_note", args);

    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toMatch(/Input validation error/);
    expect(reply.result?.structuredContent).toBeUndefined();
    expect((await env.NOTES.list({ prefix: `${defaultScope()}:` })).keys).toHaveLength(0);
  });

  it("accepts the limits exactly: 100-character account and 2000-character text", async () => {
    const note = await createNote({ account: "a".repeat(100), text: "t".repeat(2000) });
    expect(note.account).toHaveLength(100);
    expect(note.text).toHaveLength(2000);
  });

  it("explains the text limit in words the model can act on", async () => {
    const reply = await callTool(1, "create_note", { account: "Karachi Foods", text: "x".repeat(2001) });
    expect(textOf(reply)).toContain("2000 characters or fewer");
  });

  it.each(["get_note", "delete_note"])("%s rejects malformed IDs and points to list_notes", async (tool) => {
    for (const id of ["", "123", "note_1", "../note:x", "note_8000000000000_ABCDEFABCDEF", "x".repeat(500)]) {
      const reply = await callTool(1, tool, { id });
      expect(reply.result?.isError, id).toBe(true);
      expect(textOf(reply), id).toContain("list_notes");
    }
    const missing = await callTool(2, tool, {});
    expect(missing.result?.isError).toBe(true);
  });

  it.each([
    [{ limit: 0 }],
    [{ limit: 26 }],
    [{ limit: 2.5 }],
    [{ limit: "10" }],
    [{ cursor: "c".repeat(1101) }],
  ])("list_notes rejects bad pagination arguments %j", async (args) => {
    const reply = await callTool(1, "list_notes", args);
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toMatch(/Input validation error/);
  });
});

describe("missing and damaged notes", () => {
  it("get_note says no note has the ID and suggests list_notes", async () => {
    const reply = await callTool(1, "get_note", { id: VALID_LOOKING_ID });
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toContain(`No note has the ID ${VALID_LOOKING_ID}`);
    expect(textOf(reply)).toContain("Use list_notes");
  });

  it("delete_note on a missing note says nothing was deleted and leaves other notes alone", async () => {
    const keep = await createNote({ account: "Keep Me", text: "Still here." });
    const reply = await callTool(1, "delete_note", { id: VALID_LOOKING_ID });

    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("nothing was deleted");
    expect((await callTool(2, "get_note", { id: keep.id })).result?.structuredContent).toEqual(keep);
  });

  it("deleting the same note twice reports the second call clearly", async () => {
    const note = await createNote({ account: "Twice", text: "Delete me twice." });
    expect((await callTool(1, "delete_note", { id: note.id })).result?.isError).toBeFalsy();
    const again = await callTool(2, "delete_note", { id: note.id });
    expect(again.result?.isError).toBe(true);
    expect(textOf(again)).toContain("nothing was deleted");
  });

  it("a damaged stored note gives a clear error, and can still be deleted", async () => {
    await env.NOTES.put(`${defaultScope()}:note:${VALID_LOOKING_ID}`, "{not json");

    const got = await callTool(1, "get_note", { id: VALID_LOOKING_ID });
    expect(got.result?.isError).toBe(true);
    expect(textOf(got)).toContain("could not be read");

    const deleted = await callTool(2, "delete_note", { id: VALID_LOOKING_ID });
    expect(deleted.result?.structuredContent).toEqual({ deleted: true, id: VALID_LOOKING_ID, account: null });
    expect(await env.NOTES.get(`${defaultScope()}:note:${VALID_LOOKING_ID}`)).toBeNull();
  });

  it("list_notes leaves out keys it did not write", async () => {
    await env.NOTES.put("note:something-else", "x");
    await createNote({ account: "Real", text: "A real note." });
    const reply = await callTool(1, "list_notes", {});
    const notes = (reply.result?.structuredContent as { notes: { account: string }[] }).notes;
    expect(notes.map((n) => n.account)).toEqual(["Real"]);
  });

  it("an invalid cursor asks the model to start again from the first page", async () => {
    const reply = await callTool(1, "list_notes", { cursor: "not-a-real-cursor" });
    // Local KV may treat an unknown cursor as the end of the list instead of failing.
    if (reply.result?.isError) {
      expect(textOf(reply)).toContain("without a cursor");
    } else {
      expect(reply.result?.structuredContent).toMatchObject({ notes: expect.any(Array) });
    }
  });
});

describe("when KV itself fails", () => {
  // A KV binding whose every call fails, with an internal detail in the error.
  const brokenKv = new Proxy(
    {},
    { get: () => () => Promise.reject(new Error("internal: kv-cluster-7 token=abc123")) },
  ) as unknown as KVNamespace;
  const handler = createMcpHandler(() => createServer(brokenKv, unitOptions()), { route: "/mcp" });
  const broken: Fetcher = (request) => handler(request, env, createExecutionContext());

  it.each([
    ["list_notes", {}],
    ["get_note", { id: VALID_LOOKING_ID }],
    ["create_note", { account: "A", text: "B" }],
    ["delete_note", { id: VALID_LOOKING_ID }],
  ])("%s returns a recoverable error without internal details", async (tool, args) => {
    const reply = await callTool(1, tool, args, broken);

    expect(reply.error).toBeUndefined();
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("not available right now");
    expect(JSON.stringify(reply)).not.toMatch(/kv-cluster|token|abc123|at .*\.ts/);
  });
});
