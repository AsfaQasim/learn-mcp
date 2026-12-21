import { beforeAll, describe, expect, it } from "vitest";
import { WIDGETS } from "../src/widgets";
import { newCaller, type Caller } from "./callers";
import { asCaller, callTool, rpc, textOf } from "./mcp";
import { orgOf, seedCompany, withTestDb } from "./pg";

/**
 * Step 09: the MCP Apps widgets through the real Worker.
 *   - the six ui:// resources are listed and read with the MCP Apps MIME type
 *   - each page is self-contained (no outside script or stylesheet) and portable (no
 *     client-specific API), and names its widget for the shared bundle
 *   - each widget tool links to a resource that exists, in both the standard and legacy keys
 *   - open_order_form reads only, and the widget's submit path (create_order) works
 */

const MIME = "text/html;profile=mcp-app";
const LINKS: Record<string, string> = {
  list_orders: WIDGETS.ordersTable.uri,
  get_sales_summary: WIDGETS.salesChart.uri,
  open_order_form: WIDGETS.orderForm.uri,
  show_dashboard: WIDGETS.dashboard.uri,
  get_my_plan: WIDGETS.planCard.uri,
  generate_sales_report: WIDGETS.taskStatus.uri,
  get_report_status: WIDGETS.taskStatus.uri,
};

type ToolWithMeta = { name: string; _meta?: { ui?: { resourceUri?: string }; "ui/resourceUri"?: string } };
type Form = {
  customers: { customerId: number; name: string; city: string }[];
  products: { sku: string; name: string; listPrice: number }[];
  limits: { itemsMax: number; quantityMax: number; pickListMax: number };
  truncated: boolean;
};

describe("ui:// resources", () => {
  it("lists exactly the six widgets, with the MCP Apps MIME type", async () => {
    const reply = await rpc(1, "resources/list");
    const listed = reply.result?.resources ?? [];
    expect(listed.map((r) => r.uri).sort()).toEqual(Object.values(WIDGETS).map((w) => w.uri).sort());
    for (const r of listed) expect(r.mimeType, r.uri).toBe(MIME);
  });

  it("serves each widget as one self-contained, portable HTML page that names its widget", async () => {
    for (const widget of Object.values(WIDGETS)) {
      const reply = await rpc(1, "resources/read", { uri: widget.uri });
      const content = reply.result?.contents?.[0];
      expect(content?.uri).toBe(widget.uri);
      expect(content?.mimeType).toBe(MIME);
      const html = content?.text ?? "";
      expect(html.startsWith("<!doctype html>"), widget.uri).toBe(true);
      expect(html).toContain(`data-widget="${widget.file}"`);
      // Everything is inline: the iframe's CSP would block an outside script or stylesheet.
      expect(html).not.toMatch(/<script[^>]+src=/i);
      expect(html).not.toMatch(/<link[^>]+href=/i);
      expect(html).not.toMatch(/@import/i);
      // Standard MCP Apps only: nothing ChatGPT-only.
      expect(html).not.toContain("window.openai");
    }
  });

  it("refuses a ui:// URI it does not serve", async () => {
    const reply = await rpc(1, "resources/read", { uri: "ui://stockroom/other-company.html" });
    expect(reply.error ?? reply.result?.isError).toBeTruthy();
  });
});

describe("tools link to their widgets", () => {
  it("the order, summary, form and report tools point at a listed widget, in the standard and the legacy key", async () => {
    const tools = ((await rpc(1, "tools/list")).result?.tools ?? []) as unknown as ToolWithMeta[];
    const listed = new Set(((await rpc(2, "resources/list")).result?.resources ?? []).map((r) => r.uri));
    for (const [name, uri] of Object.entries(LINKS)) {
      const tool = tools.find((t) => t.name === name);
      expect(tool?._meta?.ui?.resourceUri, name).toBe(uri);
      expect(tool?._meta?.["ui/resourceUri"], name).toBe(uri);
      expect(listed.has(uri), uri).toBe(true);
    }
    // Every other tool stays text-only.
    for (const tool of tools) if (!(tool.name in LINKS)) expect(tool._meta?.ui?.resourceUri, tool.name).toBeUndefined();
  });
});

describe("open_order_form and the form's submit path", () => {
  let seller: Caller;
  let org: string;
  beforeAll(async () => {
    seller = await newCaller("order-form");
    org = orgOf(seller);
    await seedCompany(org);
  });

  const orderCount = () =>
    withTestDb(async (c) => (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [org])).rows[0]!.n);

  it("returns the company's customers and products for the pick lists, and saves nothing", async () => {
    const before = await orderCount();
    const reply = await callTool(1, "open_order_form", {}, asCaller(seller.accessToken));
    expect(reply.result?.isError, textOf(reply)).toBeFalsy();
    const form = reply.result?.structuredContent as Form;
    expect(form.customers.length).toBeGreaterThan(0);
    expect(form.products.length).toBeGreaterThan(0);
    expect(form.customers.length).toBeLessThanOrEqual(form.limits.pickListMax);
    for (const p of form.products) expect(p.sku).toMatch(/^SKU-\d{3,}$/);
    // The text is the fallback for hosts without MCP Apps: it says nothing was saved.
    expect(textOf(reply)).toContain("Nothing has been saved yet");
    expect(await orderCount()).toBe(before);
  });

  it("the widget's submit (create_order with a picked customer and product) records exactly one order", async () => {
    const form = (await callTool(1, "open_order_form", {}, asCaller(seller.accessToken))).result?.structuredContent as Form;
    const before = await orderCount();
    const customer = form.customers[0]!;
    const product = form.products[0]!;
    const reply = await callTool(
      2,
      "create_order",
      { customer_id: customer.customerId, items: [{ sku: product.sku, quantity: 2 }] },
      asCaller(seller.accessToken),
    );
    expect(reply.result?.isError, textOf(reply)).toBeFalsy();
    const order = reply.result?.structuredContent as { orderNo: string; customerId: number; total: number };
    expect(order.customerId).toBe(customer.customerId);
    expect(order.total).toBeCloseTo(product.listPrice * 2, 2);
    expect(await orderCount()).toBe(before + 1);
  });

  it("a duplicate SKU from a tampered form is refused and saves nothing", async () => {
    const form = (await callTool(1, "open_order_form", {}, asCaller(seller.accessToken))).result?.structuredContent as Form;
    const before = await orderCount();
    const sku = form.products[0]!.sku;
    const reply = await callTool(
      2,
      "create_order",
      { customer_id: form.customers[0]!.customerId, items: [{ sku, quantity: 1 }, { sku, quantity: 1 }] },
      asCaller(seller.accessToken),
    );
    expect(reply.error ?? reply.result?.isError).toBeTruthy();
    expect(await orderCount()).toBe(before);
  });
});
