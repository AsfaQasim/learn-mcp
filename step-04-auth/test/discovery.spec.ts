import { describe, expect, it } from "vitest";
import { rpc, type ListedTool } from "./mcp";

async function listTools(): Promise<Map<string, ListedTool>> {
  const reply = await rpc(1, "tools/list");
  return new Map((reply.result?.tools ?? []).map((t) => [t.name, t]));
}

describe("tools/list", () => {
  it("lists exactly the four notes tools plus list_company_members, and nothing else", async () => {
    const tools = await listTools();
    expect([...tools.keys()].sort()).toEqual(["create_note", "delete_note", "get_note", "list_company_members", "list_notes"]);
  });

  it("gives every tool a title, a description in the user's words, and an output schema", async () => {
    for (const tool of (await listTools()).values()) {
      expect(tool.title, tool.name).toBeTruthy();
      if (tool.name === "list_company_members") {
        expect(tool.description, tool.name).toMatch(/admins/);
      } else {
        expect(tool.description, tool.name).toMatch(/customer account/);
        expect(tool.description, tool.name).toMatch(/\bnotes?\b/);
      }
      expect(tool.outputSchema?.type, tool.name).toBe("object");
    }
  });

  it("marks the two read tools read-only and not destructive", async () => {
    const tools = await listTools();
    for (const name of ["list_notes", "get_note"]) {
      expect(tools.get(name)?.annotations, name).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    }
  });

  it("marks create_note as a write that is neither destructive nor idempotent", async () => {
    expect((await listTools()).get("create_note")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
  });

  it("marks delete_note destructive, so the host can ask before calling it", async () => {
    expect((await listTools()).get("delete_note")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  it("publishes tight input schemas: required fields, limits, enums and an ID pattern", async () => {
    const tools = await listTools();

    const create = tools.get("create_note")!.inputSchema;
    expect(create.required?.sort()).toEqual(["account", "text"]);
    expect(create.properties?.account).toMatchObject({ type: "string", minLength: 1, maxLength: 100 });
    expect(create.properties?.text).toMatchObject({ type: "string", minLength: 1, maxLength: 2000 });
    expect(create.properties?.category).toMatchObject({
      enum: ["call", "meeting", "follow_up", "order", "general"],
      default: "general",
    });

    for (const name of ["get_note", "delete_note"]) {
      const schema = tools.get(name)!.inputSchema;
      expect(schema.required, name).toEqual(["id"]);
      expect(schema.properties?.id?.pattern, name).toBe("^note_\\d{13}_[0-9a-f]{12}$");
    }

    const list = tools.get("list_notes")!.inputSchema;
    expect(list.required ?? []).toEqual([]);
    expect(list.properties?.limit).toMatchObject({ type: "integer", minimum: 1, maximum: 25, default: 10 });
  });
});

describe("server/discover", () => {
  it("advertises tools, resources and prompts, with listChanged only for resources", async () => {
    const reply = await rpc(1, "server/discover");
    expect(reply.result?.capabilities).toEqual({
      tools: { listChanged: false },
      resources: { listChanged: true },
      prompts: { listChanged: false },
    });
  });

  it("identifies itself as this step's server", async () => {
    const reply = (await rpc(1, "server/discover")) as unknown as {
      result: { _meta: Record<string, { name: string }> };
    };
    expect(reply.result._meta["io.modelcontextprotocol/serverInfo"]?.name).toBe("learn-mcp-step-04");
  });
});
