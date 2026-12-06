import { describe, expect, it } from "vitest";
import { callTool } from "./mcp";

/**
 * Proves the server keeps no state between requests.
 *
 * All 20 calls run at the same time in the same isolate. If an McpServer (or
 * any request data) were shared at module level, a reply could carry another
 * request's name. Each name contains a random UUID, so no name is a substring
 * of another and a leak cannot pass by accident.
 */
describe("stateless server under concurrency", () => {
  it("answers 20 concurrent greet calls, each with its own name", async () => {
    const names = Array.from(
      { length: 20 },
      (_, i) => `Customer-${String(i + 1).padStart(2, "0")}-${crypto.randomUUID()}`,
    );

    const replies = await Promise.all(names.map((name, i) => callTool(i + 1, "greet", { name })));

    expect(replies).toHaveLength(20);
    replies.forEach((reply, i) => {
      const own = names[i]!;
      const text = reply.result?.content?.[0]?.text ?? "";

      // The reply belongs to this request...
      expect(reply.id).toBe(i + 1);
      expect(reply.result?.isError).toBeFalsy();
      expect(text).toBe(`Hello, ${own}! Greetings from Stockroom's MCP server.`);
      expect(reply.result?.structuredContent).toEqual({ greeting: text });

      // ...and contains no other request's name.
      for (const other of names) {
        if (other !== own) expect(text).not.toContain(other);
      }
    });
  });
});
