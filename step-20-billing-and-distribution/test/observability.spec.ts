import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Outcome } from "../src/audit";
import { guardTools, outage } from "../src/guard";
import type { CompanyPlan } from "../src/plans";
import type { TenantContext } from "../src/tenant";
import { callTool, getDefaultToken } from "./mcp";
import { peekClaims } from "./oauth-flow";
import { loadTinyCompany, orgOf } from "./pg";

/** Step 17: what one tool call leaves behind. Unit tests of the door first, then the real server. */

const tenant: TenantContext = { orgId: "org-1", userId: "user-1", role: "admin", tier: "shared", requestId: "req-1" };
type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ isError?: boolean }>;

/** A tool behind the door, on a stand-in server, with what the audit callback was told. */
function behindTheDoor(run: () => Promise<unknown>, underLimit = true) {
  const seen: { tool: string; outcome: Outcome; errorType?: string }[] = [];
  let handler: Handler | undefined;
  const server = { registerTool: (_name: string, _config: unknown, h: Handler) => void (handler = h) } as unknown as McpServer;
  guardTools({
    server,
    tenant,
    confirm: () => Promise.resolve({ go: true }),
    underLimit: () => Promise.resolve(underLimit),
    // Step 20: a plan with room, so the endings below are about the tool.
    billing: {
      plan: () => Promise.resolve({ planId: "team", name: "Team", monthlyUnits: 1000, reportMonthsMax: 60, importRowsMax: 500 } as unknown as CompanyPlan),
      usage: {
        read: () => Promise.resolve({ used: 0, resetsOn: "2027-01-01" }),
        take: () => Promise.resolve({ allowed: true, used: 1, resetsOn: "2027-01-01" }),
        giveBack: () => Promise.resolve(),
      },
      howToUpgrade: () => "",
    },
    audit: (tool, outcome, _ms, errorType) => void seen.push({ tool, outcome, ...(errorType ? { errorType } : {}) }),
  });
  server.registerTool("list_orders", {}, run as never);
  return { call: () => handler!({}, {} as ServerContext), seen };
}

describe("the door tells every ending apart", () => {
  it("ok, refused, an outage, a crash and the rate limit", async () => {
    const ok = behindTheDoor(async () => ({ content: [] }));
    await ok.call();
    expect(ok.seen).toEqual([{ tool: "list_orders", outcome: "ok" }]);

    const refused = behindTheDoor(async () => ({ isError: true, content: [] }));
    await refused.call();
    expect(refused.seen).toEqual([{ tool: "list_orders", outcome: "refused" }]);

    const down = behindTheDoor(async () => outage("database", "Try again."));
    expect(await down.call()).toEqual({ isError: true, content: [{ type: "text", text: "Try again." }] });
    expect(down.seen).toEqual([{ tool: "list_orders", outcome: "error", errorType: "database" }]);

    const crash = behindTheDoor(() => Promise.reject(new TypeError("a message that may hold data")));
    await expect(crash.call()).rejects.toThrow();
    expect(crash.seen).toEqual([{ tool: "list_orders", outcome: "error", errorType: "TypeError" }]);

    const limited = behindTheDoor(async () => ({ content: [] }), false);
    expect((await limited.call()).isError).toBe(true);
    expect(limited.seen).toEqual([{ tool: "list_orders", outcome: "refused", errorType: "rate_limit" }]);
  });
});

describe("the real server's log", () => {
  afterEach(() => vi.restoreAllMocks());

  it("writes one JSON line per call, with the IDs to follow it and nothing personal", async () => {
    const token = getDefaultToken()!;
    const orgId = orgOf({ accessToken: token });
    await loadTinyCompany(orgId);
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => void lines.push(String(line)));

    await callTool(1, "list_orders", { customer_id: 1 });
    const line = await vi.waitUntil(() => lines.find((l) => l.includes('"tool_call"')), { timeout: 20_000, interval: 250 });
    expect(JSON.parse(line)).toEqual({
      event: "tool_call",
      tool: "list_orders",
      outcome: "ok",
      durationMs: expect.any(Number),
      orgId,
      userId: String(peekClaims(token).sub),
      requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    // The customer's name was in the answer. It is in no log line.
    expect(lines.join("\n")).not.toContain("Alpha Store");
  });

  it("also logs a call that was refused before any tool ran, without repeating its text", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => void lines.push(String(line)));
    const logged = () => lines.filter((l) => l.includes('"tool_call"')).map((l) => JSON.parse(l) as Record<string, unknown>);

    await callTool(1, "list_orders", { limit: "a secret value" });
    await callTool(2, "no_such_tool_made_up", {});
    await vi.waitUntil(() => logged().length >= 2, { timeout: 20_000, interval: 250 });
    expect(logged().map(({ tool, outcome, errorType }) => ({ tool, outcome, errorType }))).toEqual([
      { tool: "list_orders", outcome: "refused", errorType: "invalid_input" },
      { tool: "unknown", outcome: "refused", errorType: "unknown_tool" },
    ]);
    expect(lines.join("\n")).not.toMatch(/a secret value|no_such_tool_made_up/);

    // A call that works is logged once, by the door, and not a second time here.
    lines.length = 0;
    await callTool(3, "list_my_companies", {});
    await vi.waitUntil(() => logged().length > 0, { timeout: 20_000, interval: 250 });
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(logged()).toEqual([expect.objectContaining({ tool: "list_my_companies", outcome: "ok" })]);
  });
});
