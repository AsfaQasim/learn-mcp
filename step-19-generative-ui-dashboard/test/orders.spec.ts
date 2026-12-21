import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { DatabaseError, forTenant, type Query } from "../src/db";
import { createOrder, INSERT_ITEMS_SQL } from "../src/orders";
import { newCaller, type Caller } from "./callers";
import { asCaller, callTool, textOf, type RpcReply } from "./mcp";
import { loadTinyCompany, orgOf, seedCompany, withTestDb } from "./pg";

/**
 * The step 6 order tools through the real Worker (OAuth, identity, MCP handler, Hyperdrive
 * binding, connector role, row-level security) against the run's real Postgres database.
 * Expected values come from the owner's own SQL or from answers step 5 already verified.
 */

type Order = { orderNo: string; orderDate: string; customerId: number; customer: string; lines: number; units: number; total: number };
type Page = { orders: Order[]; nextCursor: string | null; matching: { orders: number; revenue: number } };
type Summary = { rows: { key: string; label: string; orders: number; units: number; revenue: number }[]; groups: number; totals: { orders: number; units: number; revenue: number } };

const DEMO_REVENUE = 3_546_895;
const cents = (n: number) => Math.round(n * 100);

async function tool<T>(caller: Caller, name: string, args: Record<string, unknown>): Promise<T> {
  const reply = await callTool(1, name, args, asCaller(caller.accessToken));
  expect(reply.result?.isError, textOf(reply)).toBeFalsy();
  return reply.result?.structuredContent as T;
}

async function toolError(caller: Caller, name: string, args: Record<string, unknown>): Promise<string> {
  const reply: RpcReply = await callTool(1, name, args, asCaller(caller.accessToken));
  // Schema refusals come back as a tool error or as a JSON-RPC error, depending on the SDK path.
  if (reply.error) return reply.error.message;
  expect(reply.result?.isError).toBe(true);
  return textOf(reply);
}

const ownerRows = <R>(sql: string, params: unknown[]) => withTestDb(async (c) => (await c.query(sql, params)).rows as R[]);
const ownerCount = async (sql: string, params: unknown[]) => (await ownerRows<{ n: number }>(sql, params))[0]!.n;

describe("list_orders: filters and cursor pagination", () => {
  let seeded: Caller;
  beforeAll(async () => {
    seeded = await newCaller("orders-read");
    await seedCompany(orgOf(seeded));
  });

  it("the first page has 20 orders, newest first, and totals for ALL matching orders", async () => {
    const page = await tool<Page>(seeded, "list_orders", {});
    expect(page.orders).toHaveLength(20);
    expect(page.matching).toEqual({ orders: 361, revenue: DEMO_REVENUE });
    expect(page.nextCursor).toBeTruthy();
    const dates = page.orders.map((o) => o.orderDate);
    expect([...dates].sort().reverse()).toEqual(dates);
  });

  it("paging with the cursor visits every order exactly once, and the pages add up to the total", async () => {
    const seen: Order[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: Page = await tool<Page>(seeded, "list_orders", { limit: 50, ...(cursor ? { cursor } : {}) });
      seen.push(...page.orders);
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor && pages < 20);
    expect(pages).toBe(8); // 361 orders, 50 a page
    expect(new Set(seen.map((o) => o.orderNo)).size).toBe(361);
    expect(seen.reduce((sum, o) => sum + cents(o.total), 0)).toBe(cents(DEMO_REVENUE));
  });

  it("filters by customer, product and date window match the owner's own counts", async () => {
    const org = orgOf(seeded);
    const byCustomer = await tool<Page>(seeded, "list_orders", { customer_id: 7, limit: 50 });
    expect(byCustomer.matching.orders).toBe(await ownerCount("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND customer_id = 7", [org]));
    expect(byCustomer.orders.every((o) => o.customerId === 7)).toBe(true);

    const bySku = await tool<Page>(seeded, "list_orders", { sku: "SKU-003" });
    expect(bySku.matching.orders).toBe(
      await ownerCount(
        `SELECT count(DISTINCT i.order_id)::int AS n FROM order_items i JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
         WHERE i.org_id = $1 AND p.sku = 'SKU-003'`,
        [org],
      ),
    );

    const june = await tool<Page>(seeded, "list_orders", { from: "2026-06-01", to: "2026-06-30", limit: 50 });
    expect(june.matching.orders).toBe(
      await ownerCount("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_date BETWEEN '2026-06-01' AND '2026-06-30'", [org]),
    );
    expect(june.orders.every((o) => o.orderDate >= "2026-06-01" && o.orderDate <= "2026-06-30")).toBe(true);
  });

  it("refuses a forged cursor, a backwards window and an oversized page with recoverable errors", async () => {
    expect(await toolError(seeded, "list_orders", { cursor: "not-a-cursor" })).toMatch(/cursor is not valid/);
    const forged = btoa(JSON.stringify({ d: "2026-01-01", id: 1, org: "someone-else" }));
    expect(await toolError(seeded, "list_orders", { cursor: forged })).toMatch(/cursor is not valid/);
    expect(await toolError(seeded, "list_orders", { from: "2026-06-30", to: "2026-06-01" })).toMatch(/after the end date/);
    expect(await toolError(seeded, "list_orders", { limit: 500 })).toMatch(/at most 50/);
  });
});

describe("get_sales_summary", () => {
  let seeded: Caller;
  beforeAll(async () => {
    seeded = await newCaller("summary");
    await seedCompany(orgOf(seeded));
  });

  it("by month: the same months, orders and revenue as answer_business_question's monthly_revenue", async () => {
    const summary = await tool<Summary>(seeded, "get_sales_summary", { group_by: "month", limit: 36 });
    const monthly = await tool<{ rows: { month: string; orders: number; revenue: number }[] }>(seeded, "answer_business_question", {
      question: "monthly_revenue",
    });
    expect(summary.rows.map((r) => [r.key, r.orders, r.revenue])).toEqual(monthly.rows.map((r) => [r.month, r.orders, r.revenue]));
    expect(summary.totals.revenue).toBe(DEMO_REVENUE);
    expect(summary.totals.orders).toBe(361);
  });

  it("by product and by customer: the same top 10 as top_products and best_customers", async () => {
    const products = await tool<Summary>(seeded, "get_sales_summary", { group_by: "product", limit: 10 });
    const top = await tool<{ rows: { sku: string; revenue: number }[] }>(seeded, "answer_business_question", { question: "top_products", limit: 10 });
    expect(products.rows.map((r) => [r.key, r.revenue])).toEqual(top.rows.map((r) => [r.sku, r.revenue]));
    expect(products.groups).toBe(23); // 25 catalog products, 2 never sold

    const customers = await tool<Summary>(seeded, "get_sales_summary", { group_by: "customer", limit: 10 });
    const best = await tool<{ rows: { revenue: number }[] }>(seeded, "answer_business_question", { question: "best_customers", limit: 10 });
    expect(customers.rows.map((r) => r.revenue)).toEqual(best.rows.map((r) => r.revenue));
    expect(customers.groups).toBe(30);
  });

  it("a window with no sales gives an empty summary, not an error", async () => {
    const empty = await tool<Summary>(seeded, "get_sales_summary", { group_by: "product", from: "2020-01-01", to: "2020-12-31" });
    expect(empty).toMatchObject({ rows: [], groups: 0, totals: { orders: 0, units: 0, revenue: 0 } });
  });
});

describe("create_order: validated, transactional, scoped to the caller's company", () => {
  let buyer: Caller;
  let org: string;
  beforeAll(async () => {
    buyer = await newCaller("orders-write");
    org = orgOf(buyer);
    await seedCompany(org);
  });

  const orderCount = () => ownerCount("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [org]);

  it("records the order and its lines at today's list price, with the next order number", async () => {
    const [price3, price5] = await ownerRows<{ list_price: string }>(
      "SELECT list_price::text FROM products WHERE org_id = $1 AND sku = ANY($2) ORDER BY sku",
      [org, ["SKU-003", "SKU-005"]],
    );
    const before = await orderCount();
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(" ")));
    let order: { orderNo: string; customerId: number; customer: string; items: { sku: string; quantity: number; unitPrice: number; lineTotal: number }[]; total: number };
    try {
      order = await tool(buyer, "create_order", { customer_id: 4, items: [{ sku: "SKU-003", quantity: 2 }, { sku: "SKU-005", quantity: 5 }] });
    } finally {
      spy.mockRestore();
    }
    expect(order.orderNo).toBe("SO-10362"); // the demo data ends at SO-10361
    expect(order.items.map((i) => [i.sku, i.quantity, i.unitPrice])).toEqual([
      ["SKU-003", 2, Number(price3!.list_price)],
      ["SKU-005", 5, Number(price5!.list_price)],
    ]);
    expect(cents(order.total)).toBe(2 * cents(Number(price3!.list_price)) + 5 * cents(Number(price5!.list_price)));
    expect(await orderCount()).toBe(before + 1);
    // The log line has the order number, line count and request ID only (step 17 ties every line to
    // its request): no customer name, no amount.
    const line = logs.find((l) => l.includes("order_created"));
    const logged = JSON.parse(line ?? "{}") as Record<string, unknown>;
    expect(Object.keys(logged).sort()).toEqual(["event", "lines", "orderNo", "requestId"]);
    expect(logged).toMatchObject({ event: "order_created", orderNo: "SO-10362", lines: 2 });
    expect(logged.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(logs.join("\n")).not.toContain(order.customer);

    // It is the newest order now, and it keeps its price when the catalog price changes later.
    const first = await tool<Page>(buyer, "list_orders", { limit: 1 });
    expect(first.orders[0]?.orderNo).toBe("SO-10362");
    await withTestDb((c) => c.query("UPDATE products SET list_price = list_price + 100 WHERE org_id = $1 AND sku = 'SKU-003'", [org]));
    const kept = await ownerRows<{ unit_price: string }>(
      `SELECT i.unit_price::text FROM order_items i JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
       WHERE o.org_id = $1 AND o.order_no = 'SO-10362' AND i.line_no = 1`,
      [org],
    );
    expect(Number(kept[0]!.unit_price)).toBe(Number(price3!.list_price));
  });

  it("refuses bad input with a clear message and saves nothing", async () => {
    const before = await orderCount();
    expect(await toolError(buyer, "create_order", { customer_id: 4, items: [] })).toMatch(/at least one item/);
    expect(await toolError(buyer, "create_order", { customer_id: 4, items: [{ sku: "SKU-003", quantity: 0 }] })).toMatch(/at least 1/);
    expect(await toolError(buyer, "create_order", { customer_id: 4, items: [{ sku: "SKU-003", quantity: 1 }, { sku: "SKU-003", quantity: 2 }] })).toMatch(
      /only once/,
    );
    expect(await toolError(buyer, "create_order", { customer_id: 4, items: [{ sku: "'; DROP TABLE orders; --", quantity: 1 }] })).toMatch(/SKU-/);
    const tooMany = Array.from({ length: 21 }, (_, i) => ({ sku: `SKU-${String(i + 1).padStart(3, "0")}`, quantity: 1 }));
    expect(await toolError(buyer, "create_order", { customer_id: 4, items: tooMany })).toMatch(/at most 20/);
    expect(await toolError(buyer, "create_order", { customer_id: 4, items: [{ sku: "SKU-003", quantity: 1 }], org_id: "another-company" })).toBeTruthy();
    expect(await toolError(buyer, "create_order", { customer_id: 4, items: [{ sku: "SKU-999", quantity: 1 }] })).toMatch(
      /SKU-999 was not found in your company\. .*Nothing was saved\./,
    );
    expect(await orderCount()).toBe(before);
  });

  it("another company's customer or product gets exactly the same 'not found' as one that does not exist", async () => {
    const tiny = await newCaller("orders-tiny");
    await loadTinyCompany(orgOf(tiny)); // customers 1-2 and SKU-001..003 only
    const item = [{ sku: "SKU-001", quantity: 1 }];
    // Customer 30 exists in other companies (the demo and the seeded ones); 99999 exists nowhere.
    const elsewhere = await toolError(tiny, "create_order", { customer_id: 30, items: item });
    const nowhere = await toolError(tiny, "create_order", { customer_id: 99999, items: item });
    expect(elsewhere.replace("30", "N")).toBe(nowhere.replace("99999", "N"));
    // SKU-020 exists in other companies; SKU-998 exists nowhere.
    const skuElsewhere = await toolError(tiny, "create_order", { customer_id: 1, items: [{ sku: "SKU-020", quantity: 1 }] });
    const skuNowhere = await toolError(tiny, "create_order", { customer_id: 1, items: [{ sku: "SKU-998", quantity: 1 }] });
    expect(skuElsewhere.replace("SKU-020", "X")).toBe(skuNowhere.replace("SKU-998", "X"));
    expect(await ownerCount("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgOf(tiny)])).toBe(3);
  });

  it("rolls back the whole order when a line fails after the header was inserted", async () => {
    const before = await orderCount();
    const last = await ownerRows<{ no: string }>("SELECT max(order_no) AS no FROM orders WHERE org_id = $1", [org]);
    // Fault injection: the lines statement is swapped for one that breaks a CHECK constraint
    // (quantity 0), AFTER the order header has been inserted in the same transaction.
    const error = await forTenant(env.TEST_APP_URL, { orgId: org }, "create_order", "write", (query) => {
      const faulty: Query = (sql, params) =>
        sql === INSERT_ITEMS_SQL
          ? query("INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, 1, 1, 0, 1)", params?.slice(0, 2))
          : query(sql, params);
      return createOrder(faulty, org, 4, [{ sku: "SKU-003", quantity: 1 }]);
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DatabaseError);
    expect((error as DatabaseError).code).toBe("23514"); // check_violation
    // Nothing stayed behind: no header without lines, and the next number is still free.
    expect(await orderCount()).toBe(before);
    expect((await ownerRows<{ no: string }>("SELECT max(order_no) AS no FROM orders WHERE org_id = $1", [org]))[0]?.no).toBe(last[0]?.no);
  });

  it("concurrent orders get different numbers (one writer per company at a time)", async () => {
    const before = await orderCount();
    const results = await Promise.all(
      [1, 2, 3].map(() => tool<{ orderNo: string }>(buyer, "create_order", { customer_id: 9, items: [{ sku: "SKU-001", quantity: 1 }] })),
    );
    const numbers = results.map((r) => r.orderNo);
    expect(new Set(numbers).size).toBe(3);
    expect(await orderCount()).toBe(before + 3);
  });
});
