import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Outcome } from "../src/audit";
import { guardTools, outage } from "../src/guard";
import type { TenantContext } from "../src/tenant";
import { callTool, getDefaultToken } from "./mcp";
import { peekClaims } from "./oauth-flow";
import { orgOf, seed } from "./pg";

/** What one tool call leaves behind. Unit tests of the door first, then the real server. */

const tenant: TenantContext = { orgId: "org-1", userId: "user-1", role: "admin", requestId: "req-1" };
type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ isError?: boolean }>;

/** A tool behind the door, on a stand-in server, with what the audit callback was told. */
function behindTheDoor(run: () => Promise<unknown>, underLimit = true, waitForWrite: () => Promise<number | null> = () => Promise.resolve(null)) {
  const seen: { tool: string; outcome: Outcome; errorType?: string }[] = [];
  let handler: Handler | undefined;
  const server = { registerTool: (_name: string, _config: unknown, h: Handler) => void (handler = h) } as unknown as McpServer;
  guardTools({
    server,
    tenant,
    confirm: () => Promise.resolve({ go: true }),
    underLimit: () => Promise.resolve(underLimit),
    waitForWrite,
    audit: (tool, outcome, _ms, errorType) => void seen.push({ tool, outcome, ...(errorType ? { errorType } : {}) }),
  });
  server.registerTool("show_stock", {}, run as never);
  return { call: () => handler!({}, {} as ServerContext), seen };
}

describe("the door tells every ending apart", () => {
  it("ok, refused, an outage, a crash and the rate limit", async () => {
    const ok = behindTheDoor(async () => ({ content: [] }));
    await ok.call();
    expect(ok.seen).toEqual([{ tool: "show_stock", outcome: "ok" }]);

    const refused = behindTheDoor(async () => ({ isError: true, content: [] }));
    await refused.call();
    expect(refused.seen).toEqual([{ tool: "show_stock", outcome: "refused" }]);

    const down = behindTheDoor(async () => outage("database", "Try again."));
    expect(await down.call()).toEqual({ isError: true, content: [{ type: "text", text: "Try again." }] });
    expect(down.seen).toEqual([{ tool: "show_stock", outcome: "error", errorType: "database" }]);

    const crash = behindTheDoor(() => Promise.reject(new TypeError("a message that may hold data")));
    await expect(crash.call()).rejects.toThrow();
    expect(crash.seen).toEqual([{ tool: "show_stock", outcome: "error", errorType: "TypeError" }]);

    const limited = behindTheDoor(async () => ({ content: [] }), false);
    expect((await limited.call()).isError).toBe(true);
    expect(limited.seen).toEqual([{ tool: "show_stock", outcome: "refused", errorType: "rate_limit" }]);
  });

  it("a change waits for its turn, and is refused when nobody can count", async () => {
    const run = vi.fn(async () => ({ content: [] }));
    const tooMany = behindTheDoor(run, true, () => Promise.resolve(12));
    expect(JSON.stringify(await tooMany.call())).toContain("in 12 seconds");
    const noCounter = behindTheDoor(run, true, () => Promise.reject(new Error("down")));
    expect((await noCounter.call()).isError).toBe(true);
    expect(noCounter.seen).toEqual([{ tool: "show_stock", outcome: "error", errorType: "dependency" }]);
    expect(run).not.toHaveBeenCalled();
  });
});

describe("the real server's log", () => {
  afterEach(() => vi.restoreAllMocks());

  it("writes one JSON line per call, with the IDs to follow it and nothing personal", async () => {
    const token = getDefaultToken()!;
    const orgId = orgOf({ accessToken: token });
    await seed({ accessToken: token }, "grocer");
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => void lines.push(String(line)));

    await callTool(1, "show_stock", {});
    const line = await vi.waitUntil(() => lines.find((l) => l.includes('"tool_call"')), { timeout: 20_000, interval: 250 });
    expect(JSON.parse(line)).toEqual({
      event: "tool_call",
      tool: "show_stock",
      outcome: "ok",
      durationMs: expect.any(Number),
      orgId,
      userId: String(peekClaims(token).sub),
      requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    // The supplier's name was in the answer. It is in no log line.
    expect(lines.join("\n")).not.toContain("Margalla Dairy");
  });
});
