import { beforeAll, describe, expect, it } from "vitest";
import { change, describeDashboard, draftSection, previousPeriod, SECTIONS, type Dashboard } from "../src/dashboard";
import { newCaller, type Caller } from "./callers";
import { asCaller, callTool, textOf } from "./mcp";
import { orgOf, seedCompany } from "./pg";

/**
 * Step 19: show_dashboard fills the parts the model chose, in that order, with the same numbers
 * as the tools it is built from, and refuses anything that is not a choice of approved parts.
 */

describe("the period before", () => {
  it("compares whole months with whole months, and other periods with as many days", () => {
    expect(previousPeriod("2026-06-01", "2026-06-30")).toEqual({ from: "2026-05-01", to: "2026-05-31" });
    expect(previousPeriod("2026-03-01", "2026-03-31")).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    // A quarter, across the new year.
    expect(previousPeriod("2026-01-01", "2026-03-31")).toEqual({ from: "2025-10-01", to: "2025-12-31" });
    expect(previousPeriod("2026-06-08", "2026-06-14")).toEqual({ from: "2026-06-01", to: "2026-06-07" });
    expect(previousPeriod(null, "2026-06-30")).toBeNull();
  });

  it("says a change in words, and nothing when there is nothing to compare with", () => {
    expect(change(150, 100)).toBe("up 50%");
    expect(change(90, 100)).toBe("down 10%");
    expect(change(100, 100)).toBe("no change");
    expect(change(100, 0)).toBeNull();
    expect(change(100, null)).toBeNull();
  });
});

describe("a part that cannot be filled", () => {
  it("says so itself, and leaves the other parts alone", () => {
    const part = draftSection("unavailable");
    expect(part).toMatchObject({ id: "my_draft", kind: "notice" });
    expect(describeDashboard({ from: null, to: null, previous: null, sections: [part] })).toContain("not reachable right now");
  });

  it("the text of a report part has the figures of the widget, for apps that show no widgets", () => {
    const line = (label: string, revenue: number) => ({ key: label, label, orders: 1, units: 2, revenue });
    const summary = { totals: { orders: 3, units: 9, revenue: 1234.5 }, months: [line("January 2026", 1000)], topProducts: [line("Basmati Rice", 800)], topCustomers: [line("Alpha Store", 700)] };
    const report = { reportId: "r-1", from: "2026-01-01", to: "2026-01-31", status: "published", step: "done", ordersRead: 3, expectedOrders: 3, error: null, summary };
    // Cast: only the fields that the text uses matter here.
    const text = describeDashboard({ from: null, to: null, previous: null, sections: [{ id: "latest_report", kind: "report", title: "Latest sales report", note: null, report }] } as unknown as Dashboard);
    for (const part of ["3 orders, 9 units, PKR 1,234.5", "January 2026: PKR 1,000", "Basmati Rice: PKR 800", "Alpha Store: PKR 700"]) expect(text).toContain(part);
  });
});

describe("show_dashboard through the Worker", () => {
  let seller: Caller;
  let empty: Caller;
  beforeAll(async () => {
    seller = await newCaller("dash");
    empty = await newCaller("dash-empty");
    await seedCompany(orgOf(seller));
  });

  const show = async (who: Caller, args: Record<string, unknown>) => {
    const reply = await callTool(1, "show_dashboard", args, asCaller(who.accessToken));
    expect(reply.result?.isError, textOf(reply)).toBeFalsy();
    return { dashboard: reply.result?.structuredContent as unknown as Dashboard, text: textOf(reply) };
  };

  it("returns the chosen parts in the chosen order, and no others", async () => {
    const { dashboard } = await show(seller, { sections: ["recent_orders", "kpis", "top_products"] });
    expect(dashboard.sections.map((s) => [s.id, s.kind])).toEqual([
      ["recent_orders", "table"],
      ["kpis", "kpis"],
      ["top_products", "chart"],
    ]);
  });

  it("its numbers are those of get_sales_summary, for the period and for the one before", async () => {
    const june = { from: "2026-06-01", to: "2026-06-30" };
    const totals = async (window: object) => {
      const reply = await callTool(1, "get_sales_summary", { group_by: "product", limit: 5, ...window }, asCaller(seller.accessToken));
      return reply.result?.structuredContent as { totals: { orders: number; units: number; revenue: number }; rows: { key: string; revenue: number }[] };
    };
    const now = await totals(june);
    const before = await totals({ from: "2026-05-01", to: "2026-05-31" });
    expect(now.totals.orders).toBeGreaterThan(0);

    const { dashboard, text } = await show(seller, { sections: ["kpis", "top_products"], ...june });
    expect(dashboard.previous).toEqual({ from: "2026-05-01", to: "2026-05-31" });
    const [kpis, products] = dashboard.sections;
    if (kpis?.kind !== "kpis" || products?.kind !== "chart") throw new Error("wrong parts");
    expect(kpis.cards.slice(0, 3).map((c) => c.value)).toEqual([now.totals.revenue, now.totals.orders, now.totals.units]);
    expect(kpis.cards.slice(0, 3).map((c) => c.previous)).toEqual([before.totals.revenue, before.totals.orders, before.totals.units]);
    expect(products.rows.map((r) => [r.key, r.value])).toEqual(now.rows.map((r) => [r.key, r.revenue]));
    // The text holds the same screen, for an app without widgets.
    expect(text).toContain("## Key figures");
    expect(text).toContain("compared with 2026-05-01 to 2026-05-31");
  });

  it("shows the user's own draft beside the company's numbers", async () => {
    await callTool(1, "add_to_draft", { customer_id: 1, items: [{ sku: "SKU-003", quantity: 5 }] }, asCaller(seller.accessToken));
    const { dashboard } = await show(seller, { sections: ["my_draft", "latest_import", "latest_report"] });
    const [draft, imported, report] = dashboard.sections;
    expect(draft).toMatchObject({ kind: "table", rows: [{ sku: "SKU-003", quantity: 5 }] });
    expect(imported).toMatchObject({ kind: "notice" });
    expect(report).toMatchObject({ kind: "notice" });
  });

  it("a company without sales gets a calm answer for every part", async () => {
    const first = await show(empty, { sections: SECTIONS.slice(0, 6) });
    const rest = await show(empty, { sections: SECTIONS.slice(6) });
    for (const s of [...first.dashboard.sections, ...rest.dashboard.sections]) expect(s.note, s.id).toBeTruthy();
  });

  it("refuses an unknown part, a repeated one, too many, none, and any extra instruction", async () => {
    for (const args of [
      { sections: ["html"] },
      { sections: ["kpis", "kpis"] },
      { sections: SECTIONS.slice(0, 7) },
      { sections: [] },
      { sections: ["kpis"], html: "<b>hi</b>" },
      { sections: ["kpis"], from: "2026-07-01", to: "2026-06-01" },
    ]) {
      const reply = await callTool(1, "show_dashboard", args, asCaller(seller.accessToken));
      expect(reply.error ?? reply.result?.isError, JSON.stringify(args)).toBeTruthy();
    }
  });
});
