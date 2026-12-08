import { describe, expect, it } from "vitest";
import { QUESTIONS } from "../src/questions";
import { rpc, type ListedTool } from "./mcp";

async function listTools(): Promise<Map<string, ListedTool>> {
  const reply = await rpc(1, "tools/list");
  return new Map((reply.result?.tools ?? []).map((t) => [t.name, t]));
}

describe("tools/list", () => {
  it("lists the step 5 sales tools, the step 6 order tools and list_company_members", async () => {
    const tools = await listTools();
    expect([...tools.keys()].sort()).toEqual([
      "answer_business_question",
      "compare_designs",
      "create_order",
      "describe_schema",
      "get_sales_summary",
      "list_company_members",
      "list_orders",
    ]);
  });

  it("gives every tool a title, a description that says when to use it, and an output schema", async () => {
    for (const tool of (await listTools()).values()) {
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.description, tool.name).toMatch(tool.name === "list_company_members" ? /admins/ : /Use it when|Use it for/);
      expect(tool.outputSchema?.type, tool.name).toBe("object");
    }
  });

  it("marks every tool but create_order read-only; create_order writes, is not destructive and not idempotent", async () => {
    for (const tool of (await listTools()).values()) {
      const expected =
        tool.name === "create_order"
          ? { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
          : { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
      expect(tool.annotations, tool.name).toEqual(expected);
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

    const list = tools.get("list_orders")!.inputSchema as ListedTool["inputSchema"] & { additionalProperties?: boolean };
    expect(list.additionalProperties).toBe(false);
    expect(list.required ?? []).toEqual([]);
    expect(list.properties?.limit).toMatchObject({ type: "integer", minimum: 1, maximum: 50, default: 20 });
    expect(list.properties?.sku).toMatchObject({ type: "string", pattern: "^SKU-[0-9]{3,6}$" });

    const summary = tools.get("get_sales_summary")!.inputSchema;
    expect(summary.required).toEqual(["group_by"]);
    expect(summary.properties?.group_by?.enum).toEqual(["month", "product", "customer"]);

    const create = tools.get("create_order")!.inputSchema as ListedTool["inputSchema"] & { additionalProperties?: boolean };
    expect(create.additionalProperties).toBe(false);
    expect(create.required?.sort()).toEqual(["customer_id", "items"]);
    expect(create.properties?.items).toMatchObject({ type: "array", minItems: 1, maxItems: 20 });

    // No tool takes a string the model can fill freely (where SQL could hide): every string is
    // an enum, a date or a pattern, except list_orders' cursor, which is opaque, capped at 200
    // characters and decoded and validated by the server before use.
    for (const tool of tools.values()) {
      for (const [name, prop] of Object.entries(tool.inputSchema.properties ?? {})) {
        if (prop.type !== "string") continue;
        if (tool.name === "list_orders" && name === "cursor") expect(prop.maxLength).toBe(200);
        else expect(prop.enum ?? prop.format ?? prop.pattern, `${tool.name}.${name}`).toBeTruthy();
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
    expect(reply.result._meta["io.modelcontextprotocol/serverInfo"]?.name).toBe("learn-mcp-step-06");
  });
});
