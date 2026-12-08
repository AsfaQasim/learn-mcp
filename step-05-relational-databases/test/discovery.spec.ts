import { describe, expect, it } from "vitest";
import { QUESTIONS } from "../src/questions";
import { rpc, type ListedTool } from "./mcp";

async function listTools(): Promise<Map<string, ListedTool>> {
  const reply = await rpc(1, "tools/list");
  return new Map((reply.result?.tools ?? []).map((t) => [t.name, t]));
}

describe("tools/list", () => {
  it("lists exactly the three sales tools plus list_company_members, and nothing that writes", async () => {
    const tools = await listTools();
    expect([...tools.keys()].sort()).toEqual(["answer_business_question", "compare_designs", "describe_schema", "list_company_members"]);
  });

  it("gives every tool a title, a description that says when to use it, and an output schema", async () => {
    for (const tool of (await listTools()).values()) {
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.description, tool.name).toMatch(tool.name === "list_company_members" ? /admins/ : /Use it when|Use it for/);
      expect(tool.outputSchema?.type, tool.name).toBe("object");
    }
  });

  it("marks every tool read-only, not destructive, idempotent and closed-world", async () => {
    for (const tool of (await listTools()).values()) {
      expect(tool.annotations, tool.name).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    }
  });

  it("publishes tight input schemas: an enum of ten questions, dates, a capped limit and no free text", async () => {
    const tools = await listTools();

    const answer = tools.get("answer_business_question")!.inputSchema as ListedTool["inputSchema"] & { additionalProperties?: boolean };
    expect(answer.required).toEqual(["question"]);
    expect(answer.additionalProperties).toBe(false);
    expect(answer.properties?.question?.enum).toEqual([...QUESTIONS]);
    expect(QUESTIONS).toHaveLength(10);
    expect(answer.properties?.from).toMatchObject({ type: "string", format: "date" });
    expect(answer.properties?.to).toMatchObject({ type: "string", format: "date" });
    expect(answer.properties?.limit).toMatchObject({ type: "integer", minimum: 1, maximum: 25, default: 10 });

    const compare = tools.get("compare_designs")!.inputSchema;
    expect(compare.required).toEqual(["comparison"]);
    expect(compare.properties?.comparison?.enum).toEqual(["customer_cities", "product_names", "revenue_by_city", "total_revenue"]);

    // No tool takes a string the model can fill freely (where SQL could hide).
    for (const tool of tools.values()) {
      for (const [name, prop] of Object.entries(tool.inputSchema.properties ?? {})) {
        if (prop.type === "string") expect(prop.enum ?? prop.format, `${tool.name}.${name}`).toBeTruthy();
      }
    }
  });
});

describe("server/discover", () => {
  it("advertises tools only, with a fixed list", async () => {
    const reply = await rpc(1, "server/discover");
    expect(reply.result?.capabilities).toEqual({ tools: { listChanged: false } });
  });

  it("identifies itself as this step's server", async () => {
    const reply = (await rpc(1, "server/discover")) as unknown as {
      result: { _meta: Record<string, { name: string }> };
    };
    expect(reply.result._meta["io.modelcontextprotocol/serverInfo"]?.name).toBe("learn-mcp-step-05");
  });
});
