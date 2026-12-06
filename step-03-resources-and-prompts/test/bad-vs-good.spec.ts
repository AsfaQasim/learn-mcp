import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { registerBadTool } from "../examples/bad-tool";
import { callTool, rpc, textOf, type Fetcher } from "./mcp";

/**
 * Observed differences between the deliberately bad tool (examples/bad-tool.ts)
 * and create_note. The bad tool is registered only on a throwaway server inside
 * this test; the deployed server never has it.
 *
 * This compares what each tool tells the model and what each accepts. It does
 * not measure which tool a model would pick: that is tested by hand in Claude
 * and ChatGPT (see NOTES.md).
 */
const badHandler = createMcpHandler(
  () => {
    const server = new McpServer({ name: "bad-example", version: "0.0.0" });
    registerBadTool(server);
    return server;
  },
  { route: "/mcp" },
);
const bad: Fetcher = (request) => badHandler(request, env, createExecutionContext());

describe("bad tool vs create_note", () => {
  it("the bad tool tells the model almost nothing; create_note tells it what, when and how", async () => {
    const badTool = (await rpc(1, "tools/list", {}, bad)).result?.tools?.[0];
    const good = (await rpc(1, "tools/list")).result?.tools?.find((t) => t.name === "create_note");

    expect(badTool?.name).toBe("save");
    expect(badTool?.description).toBeUndefined();
    expect(badTool?.title).toBeUndefined();
    expect(badTool?.annotations).toBeUndefined();
    expect(badTool?.outputSchema).toBeUndefined();

    expect(good?.description?.length).toBeGreaterThan(100);
    expect(good?.annotations).toBeDefined();
    expect(good?.outputSchema).toBeDefined();
  });

  it("the bad tool accepts nonsense and answers 'ok'; create_note rejects it with a reason", async () => {
    const nonsense = { data: 42, whatever: { nested: true } };

    const badReply = await callTool(1, "save", nonsense, bad);
    expect(badReply.result?.isError).toBeFalsy();
    expect(textOf(badReply)).toBe("ok");
    expect(badReply.result?.structuredContent).toBeUndefined();

    const goodReply = await callTool(1, "create_note", nonsense);
    expect(goodReply.result?.isError).toBe(true);
    expect(textOf(goodReply)).toMatch(/account|text/);
  });
});
