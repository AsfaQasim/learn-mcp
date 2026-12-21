import { describe, expect, it } from "vitest";
import { QUESTIONS } from "../src/questions";
import { rpc, type ListedTool } from "./mcp";

async function listTools(): Promise<Map<string, ListedTool>> {
  const reply = await rpc(1, "tools/list");
  return new Map((reply.result?.tools ?? []).map((t) => [t.name, t]));
}

describe("tools/list", () => {
  it("lists the sales tools, the order tools, the step 07 company tools, the step 08 search tools the step 09 order form, the step 10 playbook tool, the step 11 draft tools the step 12 import tools, the step 13 report tools and the step 14 report task", async () => {
    const tools = await listTools();
    expect([...tools.keys()].sort()).toEqual([
      "add_policy_document",
      "add_to_draft",
      "answer_business_question",
      "approve_report",
      "bulk_import_orders",
      "clear_draft",
      "compare_designs",
      "create_order",
      "describe_schema",
      "find_products",
      "generate_sales_report",
      "get_company_settings",
      "get_import_status",
      "get_my_plan",
      "get_report_status",
      "get_sales_summary",
      "invite_member",
      "list_audit_log",
      "list_company_members",
      "list_my_companies",
      "list_orders",
      "list_recent_events",
      "open_order_form",
      "remove_member",
      "search_sales_policy",
      "show_dashboard",
      "start_sales_report",
      "submit_draft",
      "update_company_playbook",
      "update_company_settings",
      "upgrade_plan",
      "view_draft",
    ]);
  });

  it("gives every tool a title, a description that says when to use it, and an output schema", async () => {
    for (const tool of (await listTools()).values()) {
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.description, tool.name).toMatch(tool.name === "list_company_members" ? /admins/ : /Use it when|Use it for/);
      // The one exception answers with a task handle in clients that support tasks (src/server.ts).
      expect(tool.outputSchema?.type, tool.name).toBe(tool.name === "generate_sales_report" ? undefined : "object");
    }
  });

  it("annotates every tool truthfully: reads are read-only; writes say whether they overwrite or remove", async () => {
    const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
    const expected: Record<string, Record<string, boolean>> = {
      create_order: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      update_company_settings: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      invite_member: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      remove_member: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      // Replaces the previous version; every call stores a new version number.
      add_policy_document: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      // Replaces whole playbook sections; the same call twice gives the same playbook.
      update_company_playbook: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      // Step 11: quantities add up (not idempotent); only the user's own draft changes.
      add_to_draft: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      // Throws the draft away; clearing twice gives the same empty draft.
      clear_draft: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      // Records an order, like create_order.
      submit_draft: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      // Step 12: every call is a new import, even of the same file.
      bulk_import_orders: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      // Step 13: every call starts a new report; approving twice publishes once.
      start_sales_report: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      generate_sales_report: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      approve_report: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      // Step 20: it creates a payment page at Stripe, outside this server.
      upgrade_plan: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    };
    for (const tool of (await listTools()).values()) expect(tool.annotations, tool.name).toEqual(expected[tool.name] ?? READ);
  });

  it("no tool takes a company, user, organization or tenant ID as input", async () => {
    for (const tool of (await listTools()).values()) {
      for (const name of Object.keys(tool.inputSchema.properties ?? {})) {
        expect(name, `${tool.name}.${name}`).not.toMatch(/org|organi[sz]ation|company|tenant|user/i);
      }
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

    // Search takes the user's words, capped. They are embedded or stored as query parameters,
    // never placed in SQL text.
    expect(tools.get("search_sales_policy")!.inputSchema.properties?.question).toMatchObject({ type: "string", minLength: 3, maxLength: 500 });
    expect(tools.get("find_products")!.inputSchema.properties?.limit).toMatchObject({ type: "integer", minimum: 1, maximum: 10, default: 5 });
    const add = tools.get("add_policy_document")!.inputSchema;
    expect(add.required?.sort()).toEqual(["document_id", "text"]);
    expect(add.properties?.document_id).toMatchObject({ type: "string", pattern: "^[a-z0-9-]{1,40}$" });

    // Every other string is an enum, a date or a pattern. The exceptions are capped: list_orders'
    // cursor (opaque, decoded and validated before use) and the free text of the search tools.
    const CAPPED: Record<string, number> = {
      "list_orders.cursor": 200,
      "search_sales_policy.question": 500,
      "find_products.description": 300,
      "add_policy_document.title": 120,
      "add_policy_document.text": 8000,
      "bulk_import_orders.csv": 40_000,
    };
    for (const tool of tools.values()) {
      for (const [name, prop] of Object.entries(tool.inputSchema.properties ?? {})) {
        if (prop.type !== "string") continue;
        // Step 16: the sealed note of a confirmation, opaque and checked before use.
        const cap = name === "confirmation_token" ? 1_000 : CAPPED[`${tool.name}.${name}`];
        if (cap !== undefined) expect(prop.maxLength, `${tool.name}.${name}`).toBe(cap);
        else expect(prop.enum ?? prop.format ?? prop.pattern, `${tool.name}.${name}`).toBeTruthy();
      }
    }
  });
});

describe("server/discover", () => {
  it("advertises tools, resources (the widgets), the step 10 Skills extension and the step 14 Tasks extension", async () => {
    const reply = await rpc(1, "server/discover");
    expect(reply.result?.capabilities).toEqual({
      tools: { listChanged: false },
      resources: { listChanged: false },
      extensions: { "io.modelcontextprotocol/skills": {}, "io.modelcontextprotocol/tasks": {}, "io.modelcontextprotocol/events": {} },
    });
  });

  it("identifies itself as this step's server", async () => {
    const reply = (await rpc(1, "server/discover")) as unknown as {
      result: { _meta: Record<string, { name: string }> };
    };
    expect(reply.result._meta["io.modelcontextprotocol/serverInfo"]?.name).toBe("learn-mcp-step-20");
  });
});
