import { createMcpHandler } from "agents/mcp/server";
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { createServer } from "../src/server";
import { callTool, getDefaultToken, listen, rpc, unitOptions, type Fetcher } from "./mcp";

/**
 * notifications/resources/list_changed, observed the way a client sees it: open
 * a subscriptions/listen stream on the Worker, change the notes with the tools
 * in separate MCP requests, and read what arrives on the stream.
 *
 * These tests call the Worker's own fetch (src/index.ts, with its real
 * handler.notify wiring) directly. They do not use exports.default.fetch,
 * because the test runner gives each of those calls its own request context,
 * and workerd then refuses to let one request write to a stream another request
 * opened ("Cannot perform I/O on behalf of a different request"). Over real
 * HTTP against `npm run dev` the same flow delivers both notifications; that is
 * checked with curl and with scripts/smoke-test.ts (see NOTES.md).
 *
 * All requests here share one isolate and its in-memory event bus. On
 * Cloudflare, a stream and a create can land on different isolates; see
 * NOTES.md for why that is acceptable in this step.
 */

// The test builds plain Requests; the Worker's type expects incoming-request cf
// fields that it never reads.
const direct: Fetcher = (request) => {
  const authed = new Request(request);
  authed.headers.set("Authorization", `Bearer ${getDefaultToken()}`);
  return worker.fetch(authed as Parameters<typeof worker.fetch>[0], env, createExecutionContext());
};

async function createNote(args: Record<string, unknown>) {
  const reply = await callTool(1, "create_note", args, direct);
  expect(reply.result?.isError, JSON.stringify(reply)).toBeFalsy();
  return reply.result?.structuredContent as { id: string };
}

const SUBSCRIPTION_ID = "io.modelcontextprotocol/subscriptionId";
const QUIET_MS = 500;

describe("subscriptions/listen and resource list-changed notifications", () => {
  it("acknowledges first, honouring only resource list changes", async () => {
    const stream = await listen("sub-ack", { resourcesListChanged: true, toolsListChanged: true, promptsListChanged: true }, direct);
    try {
      expect(stream.contentType).toContain("text/event-stream");
      const ack = await stream.next();
      expect(ack?.method).toBe("notifications/subscriptions/acknowledged");
      // The tools and the prompt never change at runtime, so the server does not
      // advertise listChanged for them and drops them from what it agrees to send.
      expect(ack?.params?.notifications).toEqual({ resourcesListChanged: true });
      expect(ack?.params?._meta?.[SUBSCRIPTION_ID]).toBe("sub-ack");
    } finally {
      await stream.close();
    }
  });

  it("notifies after create_note and after delete_note", async () => {
    const stream = await listen("sub-1", { resourcesListChanged: true }, direct);
    try {
      expect((await stream.next())?.method).toBe("notifications/subscriptions/acknowledged");

      const note = await createNote({ account: "Lahore Traders", text: "Notification test." });
      const afterCreate = await stream.next();
      expect(afterCreate?.method).toBe("notifications/resources/list_changed");
      expect(afterCreate?.params?._meta?.[SUBSCRIPTION_ID]).toBe("sub-1");

      expect((await callTool(2, "delete_note", { id: note.id }, direct)).result?.isError).toBeFalsy();
      expect((await stream.next())?.method).toBe("notifications/resources/list_changed");

      // Exactly one notification per change.
      expect(await stream.next(QUIET_MS)).toBeNull();
    } finally {
      await stream.close();
    }
  });

  it("sends nothing for reads, failed creates and deletes of missing notes", async () => {
    const note = await createNote({ account: "Existing", text: "Already here." });
    const stream = await listen("sub-quiet", { resourcesListChanged: true }, direct);
    try {
      await stream.next(); // the acknowledgement

      await callTool(1, "list_notes", {}, direct);
      await callTool(2, "get_note", { id: note.id }, direct);
      await rpc(3, "resources/list", {}, direct);
      await rpc(4, "resources/read", { uri: `note://${note.id}` }, direct);
      await rpc(5, "prompts/get", { name: "summarize_notes" }, direct);
      expect((await callTool(6, "create_note", { account: "", text: "" }, direct)).result?.isError).toBe(true);
      expect((await callTool(7, "delete_note", { id: "note_8000000000000_abcdefabcdef" }, direct)).result?.isError).toBe(true);

      expect(await stream.next(QUIET_MS)).toBeNull();
    } finally {
      await stream.close();
    }
  });

  it("ends a stream that asked only for changes this server never sends, and tells it nothing more", async () => {
    // Only toolsListChanged is asked for, and tools never change here, so the
    // server agrees to send nothing: the SDK acknowledges with an empty filter,
    // then ends the subscription gracefully with its JSON-RPC result.
    const stream = await listen("sub-tools-only", { toolsListChanged: true }, direct);
    try {
      const ack = await stream.next();
      expect(ack?.method).toBe("notifications/subscriptions/acknowledged");
      expect(ack?.params?.notifications).toEqual({});
      const end = (await stream.next()) as { id?: string; result?: { resultType?: string } } | null;
      expect(end).toMatchObject({ id: "sub-tools-only", result: { resultType: "complete" } });

      await createNote({ account: "Unwatched", text: "No one asked." });
      expect(await stream.next(QUIET_MS)).toBeNull();
    } finally {
      await stream.close();
    }
  });

  it("reaches every open stream that asked", async () => {
    const a = await listen("sub-a", { resourcesListChanged: true }, direct);
    const b = await listen("sub-b", { resourcesListChanged: true }, direct);
    try {
      await a.next();
      await b.next();
      await createNote({ account: "Broadcast", text: "Two listeners." });
      expect((await a.next())?.params?._meta?.[SUBSCRIPTION_ID]).toBe("sub-a");
      expect((await b.next())?.params?._meta?.[SUBSCRIPTION_ID]).toBe("sub-b");
    } finally {
      await a.close();
      await b.close();
    }
  });

  it("a closed stream receives nothing more, and later tool calls still work", async () => {
    const stream = await listen("sub-closed", { resourcesListChanged: true }, direct);
    await stream.next();
    await stream.close();

    // The create must still succeed with no listener left.
    const note = await createNote({ account: "After Close", text: "Nobody is listening." });
    expect(note.id).toMatch(/^note_/);
  });
});

describe("a notification failure never fails a tool call", () => {
  it("create_note and delete_note still succeed when the notifier throws", async () => {
    let calls = 0;
    const handler = createMcpHandler(
      () =>
        createServer(env.NOTES, {
          ...unitOptions(),
          onNotesChanged: () => {
            calls++;
            throw new Error("bus down");
          },
        }),
      { route: "/mcp" },
    );
    const fetcher: Fetcher = (request) => handler(request, env, createExecutionContext());

    const created = await callTool(1, "create_note", { account: "Resilient", text: "Saved anyway." }, fetcher);
    expect(created.result?.isError).toBeFalsy();
    const id = (created.result?.structuredContent as { id: string }).id;
    const deleted = await callTool(2, "delete_note", { id }, fetcher);
    expect(deleted.result?.isError).toBeFalsy();
    expect(calls).toBe(2);
  });
});
