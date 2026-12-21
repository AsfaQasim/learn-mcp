import { beforeAll, describe, expect, it } from "vitest";
import { SECTIONS } from "../../src/dashboard";
import { newCaller, reconnect, type Caller } from "../callers";
import { asCaller, callTool, textOf } from "../mcp";
import { peekClaims } from "../oauth-flow";
import { orgOf, seedCompany, withTestDb } from "../pg";

/**
 * Step 19: EVERY part of the dashboard is scoped to the caller's company, and the personal ones
 * (draft, import, report) to the caller. Two companies sit side by side in the same tables, each
 * with its name in all of its customers and products, so one leaked row is visible.
 */
const ALL = [SECTIONS.slice(0, 5), SECTIONS.slice(5)];

describe("no part of a dashboard crosses a company", () => {
  let A: Caller;
  let B: Caller;

  beforeAll(async () => {
    A = await newCaller("dash-a");
    B = await newCaller("dash-b");
    for (const [caller, mark] of [
      [A, "DASH-A"],
      [B, "DASH-B"],
    ] as const) {
      await seedCompany(orgOf(caller));
      await withTestDb(async (c) => {
        // Row-level security is forced on the owner too, so the company is set as the server does.
        await c.query("BEGIN");
        await c.query("SELECT set_config('app.tenant_id', $1, true)", [orgOf(caller)]);
        await c.query(`UPDATE customers SET name = '${mark} ' || name, city = '${mark} ' || city WHERE org_id = $1`, [orgOf(caller)]);
        await c.query(`UPDATE products SET name = '${mark} ' || name WHERE org_id = $1`, [orgOf(caller)]);
        // Both start with the same sample sales. B sells twice as much, so figures show whose they are.
        if (mark === "DASH-B") await c.query("UPDATE order_items SET quantity = quantity * 2 WHERE org_id = $1", [orgOf(caller)]);
        // An import of the caller's own, stopped for a reason that names the company.
        await c.query(
          `INSERT INTO order_imports (org_id, import_id, created_by, total_rows, status, refused_reason, finished_at)
           VALUES ($1, gen_random_uuid(), $2, 5, 'refused', $3, now())`,
          [orgOf(caller), String(peekClaims(caller.accessToken).sub), `${mark} stopped it`],
        );
        // A published report, which everyone in that company may see.
        await c.query(
          `INSERT INTO sales_reports (org_id, report_id, created_by, from_date, to_date, status, current_step, content, approved_by, published_at)
           VALUES ($1, gen_random_uuid(), 'someone', '2026-01-01', '2026-01-31', 'published', 'done', $2::jsonb, 'someone', now())`,
          [orgOf(caller), JSON.stringify({ totals: { orders: 1, units: 1, revenue: 1 }, months: [], topProducts: [{ key: "SKU-001", label: mark, orders: 1, units: 1, revenue: 1 }], topCustomers: [] })],
        );
        await c.query("COMMIT");
      });
      await callTool(1, "add_to_draft", { customer_id: 1, items: [{ sku: "SKU-001", quantity: 1 }] }, asCaller(caller.accessToken));
    }
  });

  const everything = async (who: { accessToken: string }) => {
    const replies = [];
    for (const sections of ALL) replies.push(await callTool(1, "show_dashboard", { sections }, asCaller(who.accessToken)));
    for (const r of replies) expect(r.result?.isError, textOf(r)).toBeFalsy();
    return replies.flatMap((r) => (r.result?.structuredContent as { sections: { id: string }[] }).sections);
  };

  it("each company sees its own name in the parts that hold names, and never the other's", async () => {
    for (const [who, own, other] of [
      [A, "DASH-A", "DASH-B"],
      [B, "DASH-B", "DASH-A"],
    ] as const) {
      const parts = await everything(who);
      expect(parts).toHaveLength(SECTIONS.length);
      for (const part of parts) expect(JSON.stringify(part), part.id).not.toContain(other);
      const withNames = parts.filter((p) => JSON.stringify(p).includes(own)).map((p) => p.id);
      expect(withNames.sort()).toEqual(["latest_import", "latest_report", "my_draft", "recent_orders", "revenue_by_city", "top_customers", "top_products"].sort());
    }
  });

  it("the key figures and the trend, which hold no names, are the caller's own numbers", async () => {
    type Part = { id: string; cards?: { label: string; value: number }[]; rows?: { key: string; value: number }[] };
    const figures = async (who: Caller) => {
      const parts = (await everything(who)) as Part[];
      const revenue = parts.find((p) => p.id === "kpis")!.cards!.find((c) => c.label === "Revenue")!.value;
      return { revenue, trend: parts.find((p) => p.id === "revenue_trend")!.rows!.map((r) => [r.key, r.value] as const) };
    };
    const [a, b] = [await figures(A), await figures(B)];
    expect(a.revenue).toBeGreaterThan(0);
    expect(b.revenue).toBeCloseTo(a.revenue * 2, 1);
    expect(a.trend.length).toBeGreaterThan(1);
    expect(b.trend.map(([key]) => key)).toEqual(a.trend.map(([key]) => key));
    for (const [i, [key, value]] of a.trend.entries()) expect(b.trend[i]![1], key).toBeCloseTo(value * 2, 1);
  });

  it("has no input for a company or a user, and refuses one that is sent anyway", async () => {
    for (const extra of [{ org_id: orgOf(B) }, { company: "DASH-B" }, { user_id: "someone" }]) {
      const reply = await callTool(1, "show_dashboard", { sections: ["kpis"], ...extra }, asCaller(A.accessToken));
      expect(reply.error ?? reply.result?.isError).toBeTruthy();
    }
  });

  it("signing in again gives the same company's screen", async () => {
    const again = await reconnect(A.email);
    expect(JSON.stringify(await everything(again))).not.toContain("DASH-B");
  });
});
