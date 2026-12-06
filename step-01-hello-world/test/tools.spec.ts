import { describe, expect, it } from "vitest";
import { callTool, rpc } from "./mcp";

describe("tools/list", () => {
  it("lists exactly greet and get_time, both read-only", async () => {
    const reply = await rpc(1, "tools/list");
    const tools = reply.result?.tools ?? [];

    expect(tools.map((t) => t.name).sort()).toEqual(["get_time", "greet"]);
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.destructiveHint).toBe(false);
    }
  });
});

describe("greet", () => {
  it("greets the given name in text and structured content", async () => {
    const reply = await callTool(1, "greet", { name: "Ayesha" });

    expect(reply.result?.isError).toBeFalsy();
    expect(reply.result?.content?.[0]?.text).toBe(
      "Hello, Ayesha! Greetings from Stockroom's MCP server.",
    );
    expect(reply.result?.structuredContent).toEqual({
      greeting: "Hello, Ayesha! Greetings from Stockroom's MCP server.",
    });
  });

  it("trims surrounding spaces from the name", async () => {
    const reply = await callTool(1, "greet", { name: "  Bilal  " });
    expect(reply.result?.content?.[0]?.text).toContain("Hello, Bilal!");
  });

  it.each([
    ["a missing name", {}],
    ["a blank name", { name: "   " }],
    ["a name that is not a string", { name: 42 }],
    ["a name longer than 100 characters", { name: "x".repeat(101) }],
  ])("returns a recoverable error for %s", async (_label, args) => {
    const reply = await callTool(1, "greet", args);

    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content?.[0]?.text).toMatch(/Input validation error/);
  });
});

describe("get_time", () => {
  it("returns the current time in the requested IANA timezone", async () => {
    const before = Date.now();
    const reply = await callTool(1, "get_time", { timezone: "Asia/Karachi" });
    const result = reply.result?.structuredContent as { timezone: string; iso: string; local: string };

    expect(reply.result?.isError).toBeFalsy();
    expect(result.timezone).toBe("Asia/Karachi");
    expect(result.local).toContain("GMT+5");
    // The time is real: within a minute of the test's own clock.
    expect(Math.abs(Date.parse(result.iso) - before)).toBeLessThan(60_000);
  });

  it("defaults to UTC when no timezone is given", async () => {
    const reply = await callTool(1, "get_time", {});
    const result = reply.result?.structuredContent as { timezone: string };

    expect(reply.result?.isError).toBeFalsy();
    expect(result.timezone).toBe("UTC");
  });

  it("accepts a timezone in any letter case and returns its canonical name", async () => {
    const reply = await callTool(1, "get_time", { timezone: "america/new_york" });
    const result = reply.result?.structuredContent as { timezone: string };
    expect(result.timezone).toBe("America/New_York");
  });

  it("returns a recoverable error for an unknown timezone", async () => {
    const reply = await callTool(1, "get_time", { timezone: "Mars/Olympus_Mons" });

    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content?.[0]?.text).toContain('Unknown timezone "Mars/Olympus_Mons"');
    expect(reply.result?.structuredContent).toBeUndefined();
  });

  it("rejects a timezone that is not a string", async () => {
    const reply = await callTool(1, "get_time", { timezone: 5 });
    expect(reply.result?.isError).toBe(true);
  });
});

describe("protocol edges", () => {
  it("answers an unknown tool with a JSON-RPC error", async () => {
    const reply = await callTool(1, "does_not_exist", {});
    expect(reply.error?.message).toContain("not found");
  });
});
