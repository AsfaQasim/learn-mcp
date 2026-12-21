import { describe, expect, it } from "vitest";
import { POLICY } from "../src/guard";
import { WIDGETS } from "../src/widgets";
import { rpc } from "./mcp";

/** What the model and the app see before any call: tools, widgets and skills. */

const tools = async () => (await rpc(1, "tools/list")).result!.tools!;

describe("tools/list", () => {
  it("has exactly the tools of POLICY, each described for the model", async () => {
    const all = await tools();
    expect(all.map((t) => t.name).sort()).toEqual(Object.keys(POLICY).sort());
    for (const t of all) {
      expect(t.name.length).toBeLessThanOrEqual(64);
      expect(t.title, t.name).toBeTruthy();
      expect(t.description!.length, t.name).toBeGreaterThan(60);
      expect(t.outputSchema, t.name).toBeDefined();
      expect((t.inputSchema as { additionalProperties?: unknown }).additionalProperties, t.name).toBe(false);
      for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) expect(typeof t.annotations?.[hint], `${t.name} ${hint}`).toBe("boolean");
      expect(t.annotations!.openWorldHint, t.name).toBe(false);
      if (POLICY[t.name]!.access === "admin") expect(t.description + t.title!, t.name).toMatch(/managers only/i);
    }
    expect(all.filter((t) => t.annotations!.destructiveHint).map((t) => t.name).sort()).toEqual(["cancel_purchase_order", "clear_order_draft", "remove_member", "update_company_playbook", "update_company_settings"]);
  });

  it("every destructive tool asks, and no reading tool does", async () => {
    for (const t of await tools()) {
      const asks = t.inputSchema.properties?.confirmation_token !== undefined;
      expect(asks, t.name).toBe(POLICY[t.name]!.ask !== undefined);
      if (t.annotations?.destructiveHint) expect(asks, t.name).toBe(true);
      if (t.annotations?.readOnlyHint) expect(asks, t.name).toBe(false);
    }
  });
});

describe("the four screens", () => {
  it("each belongs to one tool, and is one page that loads nothing from outside", async () => {
    const linked = Object.fromEntries((await tools()).flatMap((t) => {
      const uri = (t as { _meta?: { ui?: { resourceUri?: string } } })._meta?.ui?.resourceUri;
      return uri ? [[t.name, uri]] : [];
    }));
    expect(linked).toEqual({ show_stock: WIDGETS.stockTable.uri, open_reorder_form: WIDGETS.reorderForm.uri, show_purchase_order: WIDGETS.orderCard.uri, show_inventory_dashboard: WIDGETS.dashboard.uri });
    for (const uri of Object.values(linked)) {
      const page = (await rpc(1, "resources/read", { uri })).result!.contents![0]!;
      expect(page.mimeType).toBe("text/html;profile=mcp-app");
      expect(page.text).toMatch(/<body data-widget="[a-z-]+">/);
      expect(page.text).not.toMatch(/<(script|link|img|iframe)[^>]+(src|href)=/);
      // The same page for everyone: data comes with the tool result only.
      expect(page.text).not.toContain("org_id");
    }
  });
});

describe("skills", () => {
  it("lists the shared skill and the company's playbook, for this caller only", async () => {
    const listed = (await rpc(1, "skills/list")).result as unknown as { skills: { uri: string }[]; cacheScope: string };
    expect(listed.skills.map((s) => s.uri).sort()).toEqual(["skill://stockroom/company-playbook/SKILL.md", "skill://stockroom/weekly-reorder-review/SKILL.md"]);
    expect(listed.cacheScope).toBe("private");
    const review = (await rpc(2, "resources/read", { uri: "skill://stockroom/weekly-reorder-review/SKILL.md" })).result!.contents![0]!.text!;
    // Every tool that the skill names exists.
    for (const [, name] of review.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)) {
      if (!["key_figures", "low_stock", "open_orders"].includes(name!)) expect(Object.keys(POLICY)).toContain(name);
    }
  });
});
