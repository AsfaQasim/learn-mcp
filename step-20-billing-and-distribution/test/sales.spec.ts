import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { QUESTIONS, type QuestionName } from "../src/questions";
import { newCaller, type Caller } from "./callers";
import { asCaller, callTool, textOf, type Fetcher } from "./mcp";
import { loadTinyCompany, orgOf, seedCompany, withTestDb } from "./pg";
import * as ref from "./reference";

/**
 * The three sales tools, through the real Worker (OAuth, identity, MCP handler)
 * against the run's real Postgres database.
 *
 * Expected values come from two sources that never use the tools' SQL:
 *   - a tiny company whose every answer was worked out by hand, and
 *   - test/reference.ts, which recomputes the answers in TypeScript from the
 *     raw flat spreadsheet rows.
 */

type Rows = Record<string, string | number | null>[];

async function ask(caller: Caller, question: QuestionName, args: Record<string, unknown> = {}) {
  const reply = await callTool(1, "answer_business_question", { question, ...args }, asCaller(caller.accessToken));
  expect(reply.result?.isError, textOf(reply)).toBeFalsy();
  return reply.result?.structuredContent as { rows: Rows; rowCount: number; limited: boolean; columns: string[] };
}

const pick = (rows: Rows, keys: string[]) => rows.map((r) => Object.fromEntries(keys.map((k) => [k, r[k]])));

describe("hand-checked answers on a tiny company", () => {
  let tiny: Caller;
  beforeAll(async () => {
    tiny = await newCaller("tiny");
    await loadTinyCompany(orgOf(tiny));
  });

  // Worked out by hand from test/pg.ts loadTinyCompany:
  //   SO-1 Alpha 2026-01-10: 2 x Green Tea @350 + 1 x Basmati @1000 = 1700
  //   SO-2 Beta  2026-01-20: 3 x Basmati @1000                      = 3000
  //   SO-3 Alpha 2026-02-05: 1 x Green Tea @400                     =  400
  it("monthly_revenue", async () => {
    expect((await ask(tiny, "monthly_revenue")).rows).toEqual([
      { month: "2026-01", orders: 2, revenue: 4700 },
      { month: "2026-02", orders: 1, revenue: 400 },
    ]);
  });

  it("top_products", async () => {
    expect((await ask(tiny, "top_products")).rows).toEqual([
      { sku: "SKU-002", product: "Basmati", category: "Rice", units: 4, revenue: 4000 },
      { sku: "SKU-001", product: "Green Tea", category: "Tea", units: 3, revenue: 1100 },
    ]);
  });

  it("best_customers", async () => {
    expect((await ask(tiny, "best_customers")).rows).toEqual([
      { customer: "Beta Mart", city: "Karachi", orders: 1, revenue: 3000 },
      { customer: "Alpha Store", city: "Lahore", orders: 2, revenue: 2100 },
    ]);
  });

  it("revenue_by_category", async () => {
    expect((await ask(tiny, "revenue_by_category")).rows).toEqual([
      { category: "Rice", products_sold: 1, units: 4, revenue: 4000 },
      { category: "Tea", products_sold: 1, units: 3, revenue: 1100 },
    ]);
  });

  it("revenue_by_city", async () => {
    expect((await ask(tiny, "revenue_by_city")).rows).toEqual([
      { city: "Karachi", customers: 1, orders: 1, revenue: 3000 },
      { city: "Lahore", customers: 1, orders: 2, revenue: 2100 },
    ]);
  });

  it("average_order_value", async () => {
    expect((await ask(tiny, "average_order_value")).rows).toEqual([
      { month: "2026-01", orders: 2, average_order_value: 2350, smallest_order: 1700, largest_order: 3000 },
      { month: "2026-02", orders: 1, average_order_value: 400, smallest_order: 400, largest_order: 400 },
      { month: "all", orders: 3, average_order_value: 1700, smallest_order: 400, largest_order: 3000 },
    ]);
  });

  it("repeat_customers", async () => {
    expect((await ask(tiny, "repeat_customers")).rows).toEqual([
      { customer: "Alpha Store", city: "Lahore", orders: 2, first_order: "2026-01-10", last_order: "2026-02-05", revenue: 2100 },
    ]);
  });

  it("inactive_customers in February", async () => {
    expect((await ask(tiny, "inactive_customers", { from: "2026-02-01", to: "2026-02-28" })).rows).toEqual([
      { customer: "Beta Mart", city: "Karachi", last_order: "2026-01-20", lifetime_orders: 1, lifetime_revenue: 3000 },
    ]);
  });

  it("products_never_sold, ever and in February", async () => {
    expect((await ask(tiny, "products_never_sold")).rows).toEqual([{ sku: "SKU-003", product: "Black Tea", category: "Tea", list_price: 900 }]);
    expect((await ask(tiny, "products_never_sold", { from: "2026-02-01", to: "2026-02-28" })).rows.map((r) => r.sku)).toEqual(["SKU-002", "SKU-003"]);
  });

  it("price_changes keeps the old sale price (the copy on purpose)", async () => {
    expect((await ask(tiny, "price_changes")).rows).toEqual([
      {
        sku: "SKU-001",
        product: "Green Tea",
        list_price: 400,
        lowest_sale_price: 350,
        highest_sale_price: 400,
        lines_at_other_prices: 1,
        last_sale_at_other_price: "2026-01-10",
      },
    ]);
  });

  it("a date window narrows the answer, and limit caps the rows", async () => {
    expect((await ask(tiny, "monthly_revenue", { from: "2026-02-01" })).rows).toEqual([{ month: "2026-02", orders: 1, revenue: 400 }]);
    const one = await ask(tiny, "best_customers", { limit: 1 });
    expect(one.rows).toHaveLength(1);
    expect(one.limited).toBe(true);
  });
});

describe("the seeded demo data matches an independent TypeScript reference", () => {
  let seeded: Caller;
  let lines: ReturnType<typeof ref.linesFrom>;

  beforeAll(async () => {
    seeded = await newCaller("seeded");
    const { copied } = await seedCompany(orgOf(seeded));
    expect(copied).toBeGreaterThan(1000);
    // The reference reads the company's RAW spreadsheet rows, nothing normalized.
    const flat = await withTestDb((client) =>
      client.query<ref.FlatRow>(
        `SELECT order_no, to_char(order_date, 'YYYY-MM-DD') AS order_date, customer_name, customer_email, customer_city,
                product_name, category, quantity, unit_price
         FROM staging.flat_sales WHERE org_id = $1`,
        [orgOf(seeded)],
      ),
    );
    lines = ref.linesFrom(flat.rows);
  });

  it("seeding is idempotent: a second run copies nothing", async () => {
    expect((await seedCompany(orgOf(seeded))).copied).toBe(0);
  });

  it("monthly_revenue: every month, order count and revenue", async () => {
    const rows = (await ask(seeded, "monthly_revenue")).rows;
    expect(rows).toEqual(ref.monthlyRevenue(lines));
    expect(rows).toHaveLength(12);
  });

  it("top_products and best_customers (top 10)", async () => {
    expect(pick((await ask(seeded, "top_products")).rows, ["product", "category", "units", "revenue"])).toEqual(ref.topProducts(lines).slice(0, 10));
    expect((await ask(seeded, "best_customers")).rows).toEqual(ref.bestCustomers(lines).slice(0, 10));
  });

  it("revenue_by_category and revenue_by_city (all rows)", async () => {
    expect((await ask(seeded, "revenue_by_category", { limit: 25 })).rows).toEqual(ref.revenueByCategory(lines));
    expect((await ask(seeded, "revenue_by_city", { limit: 25 })).rows).toEqual(ref.revenueByCity(lines));
  });

  it("average_order_value per month and overall", async () => {
    expect((await ask(seeded, "average_order_value")).rows).toEqual(ref.averageOrderValue(lines));
  });

  it("repeat_customers in the last quarter", async () => {
    const from = "2026-09-01";
    const to = "2026-11-30";
    const window = lines.filter((l) => ref.inWindow(l, from, to));
    expect(pick((await ask(seeded, "repeat_customers", { from, to })).rows, ["customer", "orders", "first_order", "last_order", "revenue"])).toEqual(
      ref.repeatCustomers(window, lines).slice(0, 10),
    );
  });

  it("inactive_customers: the five customers who stopped ordering in June", async () => {
    const rows = (await ask(seeded, "inactive_customers", { from: "2026-06-01", to: "2026-11-30", limit: 25 })).rows;
    const expected = ref.inactiveCustomers(lines, "2026-06-01", "2026-11-30");
    expect(expected).toHaveLength(5);
    expect(pick(rows, ["customer", "last_order", "lifetime_orders", "lifetime_revenue"]).sort((a, b) => String(a.customer).localeCompare(String(b.customer)))).toEqual(
      expected.sort((a, b) => a.customer.localeCompare(b.customer)),
    );
  });

  it("products_never_sold: the two catalog products added after normalization, and November's unsold ones", async () => {
    const ever = (await ask(seeded, "products_never_sold")).rows.map((r) => r.product);
    expect(ever.sort()).toEqual(["Dishwashing Liquid 1L", "Olive Oil 500ml"]);

    const november = (await ask(seeded, "products_never_sold", { from: "2026-11-01", to: "2026-11-30", limit: 25 })).rows.map((r) => r.product);
    const soldInNovember = new Set(lines.filter((l) => ref.inWindow(l, "2026-11-01", "2026-11-30")).map((l) => l.product));
    const allProducts = new Set(lines.map((l) => l.product));
    const expected = [...allProducts].filter((p) => !soldInNovember.has(p)).concat(["Dishwashing Liquid 1L", "Olive Oil 500ml"]);
    expect(november.sort()).toEqual(expected.sort());
  });

  it("price_changes: the three price rises, with old sales kept at the old price", async () => {
    const rows = (await ask(seeded, "price_changes")).rows;
    const expected = ref.priceChanges(lines);
    expect(expected.map((p) => p.product).sort()).toEqual(["Basmati Rice 5kg", "Black Tea 950g", "Cooking Oil 1L"]);
    expect(pick(rows, Object.keys(expected[0]!)).sort((a, b) => String(a.product).localeCompare(String(b.product)))).toEqual(
      expected.sort((a, b) => a.product.localeCompare(b.product)),
    );
  });

  it("describe_schema: six tables, org_id in every primary and foreign key", async () => {
    const reply = await callTool(1, "describe_schema", {}, asCaller(seeded.accessToken));
    const info = reply.result?.structuredContent as {
      tables: { table: string; design: string; primaryKey: string[]; foreignKeys: { columns: string[]; references: { table: string; columns: string[] } }[] }[];
    };
    expect(info.tables.map((t) => t.table)).toEqual(["categories", "customers", "products", "orders", "order_items", "staging.flat_sales"]);
    for (const table of info.tables) {
      expect(table.primaryKey[0], table.table).toBe("org_id");
      for (const fk of table.foreignKeys) {
        expect(fk.columns[0], `${table.table} -> ${fk.references.table}`).toBe("org_id");
        expect(fk.references.columns[0]).toBe("org_id");
      }
    }
    const items = info.tables.find((t) => t.table === "order_items")!;
    expect(items.primaryKey).toEqual(["org_id", "order_id", "line_no"]);
    expect(items.foreignKeys.map((f) => f.references.table).sort()).toEqual(["orders", "products"]);
    expect(textOf(reply)).toContain("kept on purpose");
  });

  it("compare_designs: customer_cities finds Ali Traders in two cities, one in the customers table", async () => {
    const reply = await callTool(1, "compare_designs", { comparison: "customer_cities" }, asCaller(seeded.accessToken));
    const result = reply.result?.structuredContent as { flat: { rows: Rows }; normalized: { rows: Rows }; anomalies: Record<string, number> };
    expect(result.flat.rows).toEqual([{ customer: "Ali Traders", cities_in_spreadsheet: "Hyderabad, Karachi", rows: expect.any(Number) }]);
    expect(result.normalized.rows).toEqual([{ customer: "Ali Traders", city: "Karachi" }]);
    expect(result.anomalies).toMatchObject({ multiValueRows: 9, customersWithSeveralCities: 1, productsWithSeveralSpellings: 1, productsSoldAtSeveralPrices: 3 });
    expect(textOf(reply)).toContain("update anomaly");
  });

  it("compare_designs: product_names finds both spellings of the rice", async () => {
    const result = (await callTool(1, "compare_designs", { comparison: "product_names" }, asCaller(seeded.accessToken))).result?.structuredContent as {
      flat: { rows: Rows };
      normalized: { rows: Rows };
    };
    expect(result.flat.rows.map((r) => r.spelling_in_spreadsheet).sort()).toEqual(["Basmati Rice 5 kg", "Basmati Rice 5kg"]);
    expect(result.normalized.rows.map((r) => r.product)).toEqual(["Basmati Rice 5kg"]);
  });

  it("compare_designs: total_revenue shows exactly the revenue hidden in multi-product cells", async () => {
    const result = (await callTool(1, "compare_designs", { comparison: "total_revenue" }, asCaller(seeded.accessToken))).result?.structuredContent as {
      flat: { rows: Rows };
      normalized: { rows: Rows };
    };
    const total = lines.reduce((s, l) => s + l.qty * l.pricePaisa, 0);
    expect(result.normalized.rows[0]).toEqual({ orders: 361, order_lines: lines.length, revenue: ref.rupees(total) });
    const flatRow = result.flat.rows[0]!;
    expect(flatRow.rows_with_lists).toBe(9);
    // Flat revenue = everything except the lines that were typed into list cells.
    const flatData = await withTestDb((client) =>
      client.query<ref.FlatRow>("SELECT * FROM staging.flat_sales WHERE org_id = $1 AND product_name NOT LIKE '%,%'", [orgOf(seeded)]),
    );
    const singleTotal = ref.linesFrom(flatData.rows.map((r) => ({ ...r, order_date: "x" }))).reduce((s, l) => s + l.qty * l.pricePaisa, 0);
    expect(flatRow.revenue).toBe(ref.rupees(singleTotal));
  });

  it("compare_designs: revenue_by_city counts Ali Traders in two cities in the flat design", async () => {
    const result = (await callTool(1, "compare_designs", { comparison: "revenue_by_city" }, asCaller(seeded.accessToken))).result?.structuredContent as {
      flat: { rows: Rows };
      normalized: { rows: Rows };
      differences: string[];
    };
    const flatCustomers = result.flat.rows.reduce((s, r) => s + Number(r.customers), 0);
    const normCustomers = result.normalized.rows.reduce((s, r) => s + Number(r.customers), 0);
    expect(normCustomers).toBe(30);
    expect(flatCustomers).toBe(31);
    expect(result.normalized.rows).toEqual(ref.revenueByCity(lines).map(({ city, customers, revenue }) => ({ city, customers, revenue })).sort((a, b) => a.city.localeCompare(b.city)));
  });
});

describe("tenant isolation: each company reads only its own sales", () => {
  it("a company with no data gets empty answers, never the demo company's or another company's", async () => {
    const seeded = await newCaller("iso-a");
    const empty = await newCaller("iso-b");
    await seedCompany(orgOf(seeded));

    // All at once, like the test below: one by one, the plan check on every call takes this past the time limit.
    const answers = await Promise.all(QUESTIONS.map((question) => ask(empty, question)));
    QUESTIONS.forEach((question, i) => expect(answers[i]!.rows, question).toEqual([]));
    const compare = await callTool(1, "compare_designs", { comparison: "customer_cities" }, asCaller(empty.accessToken));
    expect(compare.result?.isError).toBe(true);
    expect(textOf(compare)).toContain("no flat spreadsheet");
    expect(JSON.stringify(compare)).not.toContain("Ali Traders");
  });

  it("two loaded companies never see each other's rows", async () => {
    const tiny = await newCaller("iso-tiny");
    const demo = await newCaller("iso-demo");
    await loadTinyCompany(orgOf(tiny));
    await seedCompany(orgOf(demo));

    const tinyAll = JSON.stringify(await Promise.all(QUESTIONS.map((q) => ask(tiny, q, { limit: 25 }))));
    const demoAll = JSON.stringify(await Promise.all(QUESTIONS.map((q) => ask(demo, q, { limit: 25 }))));
    // Exact JSON string values: the demo catalog has "Green Tea 30 bags", which is not the tiny company's "Green Tea".
    for (const name of ["Ali Traders", "Karachi Foods", "Basmati Rice 5kg"]) expect(tinyAll).not.toContain(`"${name}"`);
    for (const name of ["Alpha Store", "Beta Mart", "Green Tea"]) expect(demoAll).not.toContain(`"${name}"`);
    expect(tinyAll).toContain('"Alpha Store"');
    expect(demoAll).toContain('"Ali Traders"');
  });

  it("a company or user named in the arguments, headers or URL is refused or ignored", async () => {
    const victim = await newCaller("victim");
    const attacker = await newCaller("attacker");
    await loadTinyCompany(orgOf(victim));

    const spoofing: Fetcher = (request) => {
      const r = new Request(request);
      r.headers.set("x-org-id", orgOf(victim));
      return asCaller(attacker.accessToken)(new Request(`${request.url}?orgId=${orgOf(victim)}`, r));
    };
    const reply = await callTool(1, "answer_business_question", { question: "best_customers", orgId: orgOf(victim) }, spoofing);
    // The strict schema refuses unknown arguments outright.
    expect(reply.result?.isError ?? reply.error).toBeTruthy();
    expect(JSON.stringify(reply)).not.toContain("Alpha Store");

    const viaHeaders = await callTool(2, "answer_business_question", { question: "best_customers" }, spoofing);
    expect((viaHeaders.result?.structuredContent as { rows: Rows }).rows).toEqual([]);
  });
});

describe("no arbitrary SQL, and tight inputs", () => {
  const bad = async (args: Record<string, unknown>, tool = "answer_business_question") => {
    const reply = await callTool(1, tool, args);
    expect(reply.result?.isError ?? reply.error, JSON.stringify(args)).toBeTruthy();
    return reply;
  };

  it("refuses SQL in place of a question name, and any extra field such as sql", async () => {
    await bad({ question: "SELECT * FROM customers" });
    await bad({ question: "monthly_revenue; DROP TABLE orders" });
    await bad({ question: "monthly_revenue", sql: "SELECT * FROM customers" });
    await bad({ comparison: "customer_cities", table: "customers" }, "compare_designs");
    await bad({ table: "customers" }, "describe_schema");
  });

  it("refuses injection through the date and limit parameters", async () => {
    await bad({ question: "monthly_revenue", from: "2026-01-01' OR '1'='1" });
    await bad({ question: "monthly_revenue", to: "2026-02-30" });
    await bad({ question: "top_products", limit: 26 });
    await bad({ question: "top_products", limit: "10; DROP TABLE orders" });
  });

  it("explains a window that runs backwards", async () => {
    const reply = await bad({ question: "monthly_revenue", from: "2026-06-01", to: "2026-01-01" });
    expect(textOf(reply)).toContain("after the end date");
  });

  it("the database still holds its data after all of that", async () => {
    const count = await withTestDb((client) => client.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = 'demo-stockroom'"));
    expect(count.rows[0]?.n).toBe(361);
  });
});

describe("a database outage gives a clear, recoverable error and leaks nothing", () => {
  it("returns a retry message without the connection string, host or password", async () => {
    const caller = await newCaller("outage");
    const secretPassword = "pw-should-never-leak-12345";
    const broken = createApp({
      ...env,
      HYPERDRIVE: { ...env.HYPERDRIVE, connectionString: `postgresql://someone:${secretPassword}@127.0.0.1:9/neondb` },
    });
    const fetcher: Fetcher = (request) => {
      const r = new Request(request);
      r.headers.set("Authorization", `Bearer ${caller.accessToken}`);
      return broken.fetch(r, createExecutionContext());
    };
    const logs: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(" ")));
    let response: Response;
    try {
      // The tenant router cannot read the company's tier, so the request fails closed
      // before any tool runs: 503 with a retry message.
      response = await fetcher(
        new Request("http://localhost:8787/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }),
      );
    } finally {
      spy.mockRestore();
    }
    const body = await response.text();
    expect(response.status).toBe(503);
    expect(body).toContain("Try again");
    for (const text of [body, ...logs]) {
      expect(text).not.toContain(secretPassword);
      expect(text).not.toContain(env.TEST_DATABASE_URL);
    }
    expect(logs.some((l) => l.includes('"event":"tenant_resolution_failed"'))).toBe(true);
  });
});
