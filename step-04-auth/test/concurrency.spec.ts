import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { callTool, defaultScope, textOf } from "./mcp";

/**
 * Proves the server keeps no state between requests and mixes no data up.
 *
 * Each account name has a random UUID in it, so no name is a substring of
 * another and a leak between requests cannot pass by accident.
 */
describe("concurrent requests", () => {
  it("saves 20 notes created at the same time, each with its own ID and account", async () => {
    const accounts = Array.from(
      { length: 20 },
      (_, i) => `Customer-${String(i + 1).padStart(2, "0")}-${crypto.randomUUID()}`,
    );

    const replies = await Promise.all(
      accounts.map((account, i) => callTool(i + 1, "create_note", { account, text: `Note for ${account}` })),
    );

    const ids = new Set<string>();
    replies.forEach((reply, i) => {
      const own = accounts[i]!;
      const note = reply.result?.structuredContent as { id: string; account: string; text: string };
      expect(reply.id).toBe(i + 1);
      expect(reply.result?.isError, textOf(reply)).toBeFalsy();
      expect(note.account).toBe(own);
      expect(note.text).toBe(`Note for ${own}`);
      for (const other of accounts) if (other !== own) expect(JSON.stringify(reply)).not.toContain(other);
      ids.add(note.id);
    });
    expect(ids.size).toBe(20);

    // Every note reached KV, and reading them back at the same time returns each one's own data.
    expect((await env.NOTES.list({ prefix: `${defaultScope()}:note:` })).keys).toHaveLength(20);
    const reads = await Promise.all([...ids].map((id, i) => callTool(100 + i, "get_note", { id })));
    reads.forEach((reply, i) => {
      expect((reply.result?.structuredContent as { id: string }).id).toBe([...ids][i]);
    });
  });

  it("deletes one note while others are read at the same time", async () => {
    const make = (account: string) =>
      callTool(1, "create_note", { account, text: "x" }).then((r) => (r.result?.structuredContent as { id: string }).id);
    const [a, b, c] = await Promise.all([make("A"), make("B"), make("C")]);

    const [delB, getA, getC] = await Promise.all([
      callTool(2, "delete_note", { id: b }),
      callTool(3, "get_note", { id: a }),
      callTool(4, "get_note", { id: c }),
    ]);
    expect(delB.result?.isError).toBeFalsy();
    expect(getA.result?.isError).toBeFalsy();
    expect(getC.result?.isError).toBeFalsy();
    const prefix = `${defaultScope()}:note:`;
    expect((await env.NOTES.list({ prefix })).keys.map((k) => k.name).sort()).toEqual([`${prefix}${a}`, `${prefix}${c}`].sort());
  });
});
