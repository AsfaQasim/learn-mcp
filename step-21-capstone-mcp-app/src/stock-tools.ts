import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import {
  addProduct,
  addSupplier,
  dashboard,
  DashboardSchema,
  lastMovements,
  listSuppliers,
  MOVEMENT_KINDS,
  MovementSchema,
  PAGE_DEFAULT,
  PAGE_MAX,
  QUANTITY_MAX,
  recordMovement,
  SECTIONS,
  SkuSchema,
  stockPage,
  StockPageSchema,
  StockRowSchema,
  stockRowOf,
  SupplierSchema,
  type Part,
  type StockRow,
} from "./inventory";
import { openOrderRows } from "./orders";
import { ADDS, DATA_NOTICE, quoted, READ_ONLY, toolError, type ToolContext } from "./server";
import { WIDGETS } from "./widgets";

/** The tools for products, stock and suppliers. */

const line = (what: string, max: number) =>
  z
    .string()
    .trim()
    .max(max, `${what} can have ${max} characters at most.`)
    .regex(/^[^\p{Cc}\u2028\u2029]*$/u, `${what} must be one line of plain text.`);

const describeRow = (r: StockRow) =>
  `${r.sku} | ${quoted(r.product)} | ${r.inStock} ${r.unit} in stock${r.low ? " (LOW)" : ""} | reorder at ${r.reorderPoint} | ${r.onOrder} on order | ${quoted(r.supplier)}`;

function describePart(p: Part): string {
  const body =
    p.kind === "kpis"
      ? p.cards.map((c) => `- ${c.label}: ${c.value}${c.unit ? ` ${c.unit}` : ""}`)
      : p.kind === "chart"
        ? p.rows.map((r) => `- ${quoted(r.label)}: ${r.value} ${p.unit}`)
        : p.rows.map((row) => `- ${p.columns.map((c) => `${c.label}: ${typeof row[c.key] === "string" ? quoted(String(row[c.key])) : String(row[c.key] ?? "none")}`).join(", ")}`);
  return [`${p.title}${p.note ? ` (${p.note})` : ""}`, ...body].join("\n");
}

export function registerStockTools({ server, tenant, attempt }: ToolContext): void {
  const { orgId, userId } = tenant;

  registerAppTool(
    server,
    "show_stock",
    {
      title: "Show the stock table",
      description:
        "Show the company's products with their stock, reorder point and units on order, in a table with a search box. Low ones come first. " +
        "Use it for 'what do we have?', 'how many X are left?', 'what is low?' (low_only), or to find a product's SKU. " +
        "For one product's history use get_product. To order what is low use open_reorder_form. For an overview with figures use show_inventory_dashboard.",
      inputSchema: z
        .object({
          search: line("search", 60).min(1).optional().describe("Part of a product name, SKU or supplier name."),
          low_only: z.boolean().default(false).describe("true: only products at or under their reorder point."),
          limit: z.number().int().min(1).max(PAGE_MAX).default(PAGE_DEFAULT).describe(`Products on one page, 1 to ${PAGE_MAX}.`),
          offset: z.number().int().min(0).max(100_000).default(0).describe("0 for the first page, then nextOffset of the page before."),
        })
        .strict(),
      outputSchema: StockPageSchema,
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGETS.stockTable.uri } },
    },
    ({ search, low_only, limit, offset }) =>
      attempt(
        "show_stock",
        "read",
        (query) => stockPage(query, orgId, { search: search ?? null, lowOnly: low_only, limit, offset }),
        (page) => ({
          content: [
            {
              type: "text" as const,
              text:
                page.products.length === 0
                  ? "No products match. If the company has no products yet, a manager can add them with add_supplier and add_product."
                  : [`${page.total} product${page.total === 1 ? "" : "s"} match, ${page.low} of them low. This page shows ${page.products.length}.`, DATA_NOTICE, ...page.products.map(describeRow), page.nextOffset === null ? "That is the last page." : `More: call again with offset ${page.nextOffset}.`].join("\n"),
            },
          ],
          structuredContent: page,
        }),
      ),
  );

  server.registerTool(
    "get_product",
    {
      title: "Show one product and its history",
      description:
        "Show one product, found by its SKU, with its last ten stock movements: sales, deliveries, damage, returns and counts. " +
        "Use it for 'why is X so low?' or 'when did X last arrive?'. If only the name is known, find the SKU with show_stock first.",
      inputSchema: z.object({ sku: SkuSchema.describe("The product's SKU, for example TEA-001.") }).strict(),
      outputSchema: z.object({ product: StockRowSchema, movements: z.array(MovementSchema) }),
      annotations: READ_ONLY,
    },
    ({ sku }) =>
      attempt(
        "get_product",
        "read",
        async (query) => ({ product: await stockRowOf(query, orgId, sku), movements: await lastMovements(query, orgId, sku) }),
        ({ product, movements }) => {
          if (!product) return toolError(`There is no product ${sku} in your company. Use show_stock to find the right SKU.`);
          const lines = movements.map((m) => `- ${m.at} ${m.kind} ${m.quantity > 0 ? "+" : ""}${m.quantity}${m.orderNo ? ` (${m.orderNo})` : ""}${m.note ? ` ${quoted(m.note)}` : ""}`);
          return {
            content: [{ type: "text" as const, text: [DATA_NOTICE, describeRow(product), movements.length === 0 ? "No movements yet." : `Last movements, newest first (UTC):`, ...lines].join("\n") }],
            structuredContent: { product, movements },
          };
        },
      ),
  );

  server.registerTool(
    "record_stock_movement",
    {
      title: "Record a stock movement",
      description:
        "Change one product's stock: units sold, damaged, or returned by a customer, or the result of a count. " +
        "Use it when the user says that stock left, came back, broke or was counted. " +
        "For sale, damage and return, quantity is how many units moved. For count, it is how many are on the shelf now, and the server books the difference. " +
        "Not for deliveries of a purchase order: use receive_delivery. The stock cannot go below zero. A wrong entry is put right with a count.",
      inputSchema: z
        .object({
          sku: SkuSchema.describe("The product's SKU."),
          kind: z.enum(MOVEMENT_KINDS).describe("sale and damage take units away, return adds them, count sets the stock."),
          quantity: z.number().int("quantity must be a whole number.").min(0).max(QUANTITY_MAX).describe("Units moved, at least 1; for count, the units on the shelf."),
          note: line("note", 300).default("").describe("Why, in the user's words. Optional."),
        })
        .strict(),
      outputSchema: z.object({ product: StockRowSchema, before: z.number().int() }),
      annotations: ADDS,
    },
    ({ sku, kind, quantity, note }) =>
      attempt(
        "record_stock_movement",
        "write",
        (query) => recordMovement(query, orgId, userId, { sku, kind, quantity, note }),
        (result) => ({
          content: [{ type: "text" as const, text: `Recorded (${kind}). ${result.product.sku} went from ${result.before} to ${result.product.inStock} ${result.product.unit}.${result.product.low ? " It is at or under its reorder point now: offer open_reorder_form." : ""}` }],
          structuredContent: result,
        }),
      ),
  );

  server.registerTool(
    "list_suppliers",
    {
      title: "List suppliers",
      description:
        "List the company's suppliers with their delivery time, terms and number of products. " +
        "Use it for 'who supplies us?', 'how long does X take?', 'what are X's terms?', and to find the supplier number for add_product.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({ suppliers: z.array(SupplierSchema) }),
      annotations: READ_ONLY,
    },
    () =>
      attempt(
        "list_suppliers",
        "read",
        (query) => listSuppliers(query, orgId),
        (suppliers) => ({
          content: [
            {
              type: "text" as const,
              text:
                suppliers.length === 0
                  ? "No suppliers yet. A manager can add one with add_supplier."
                  : [DATA_NOTICE, ...suppliers.map((s) => `${s.supplierId} | ${quoted(s.name)} | ${s.email ?? "no email"} | ${s.leadTimeDays} days | ${s.products} products | terms: ${quoted(s.terms)}`)].join("\n"),
            },
          ],
          structuredContent: { suppliers },
        }),
      ),
  );

  server.registerTool(
    "add_supplier",
    {
      title: "Add a supplier (managers only)",
      description: "Add a supplier to the company. Managers only. Use it when a manager names a new supplier. Products are added to it with add_product.",
      inputSchema: z
        .object({
          name: line("name", 120).min(1, "name cannot be empty."),
          email: z.email().max(254).optional().describe("Where orders are sent. Optional: this server sends nothing itself."),
          lead_time_days: z.number().int().min(0).max(365).default(7).describe("Days from order to delivery."),
          terms: line("terms", 500).default("").describe("Payment, delivery and return terms, in one line."),
        })
        .strict(),
      outputSchema: SupplierSchema,
      annotations: ADDS,
    },
    ({ name, email, lead_time_days, terms }) =>
      attempt(
        "add_supplier",
        "write",
        (query) => addSupplier(query, orgId, { name, email: email ?? null, leadTimeDays: lead_time_days, terms }),
        (supplier) => ({ content: [{ type: "text" as const, text: `Added supplier ${supplier.supplierId}, ${quoted(supplier.name)}. Add its products with add_product.` }], structuredContent: supplier }),
      ),
  );

  server.registerTool(
    "add_product",
    {
      title: "Add a product (managers only)",
      description:
        "Add a product to the company's catalogue, with its supplier, cost and reorder rule, and the stock on the shelf today. Managers only. " +
        "Find the supplier number with list_suppliers first. Ask the user for the cost and the reorder point if they did not say: do not invent them.",
      inputSchema: z
        .object({
          sku: SkuSchema,
          name: line("name", 120).min(1, "name cannot be empty."),
          supplier_number: z.number().int().min(1).describe("From list_suppliers."),
          unit_cost: z.number().min(0).max(9_999_999).multipleOf(0.01, "unit_cost can have two decimals.").describe("What the supplier charges for one unit, in the company's currency."),
          reorder_point: z.number().int().min(0).max(QUANTITY_MAX).describe("Order again when the stock is at or under this."),
          reorder_quantity: z.number().int().min(1).max(QUANTITY_MAX).describe("How many to order then."),
          unit: line("unit", 20).min(1).default("pcs").describe("For example pcs, box or kg."),
          opening_stock: z.number().int().min(0).max(QUANTITY_MAX).default(0).describe("Units on the shelf today."),
        })
        .strict(),
      outputSchema: StockRowSchema,
      annotations: ADDS,
    },
    (a) =>
      attempt(
        "add_product",
        "write",
        (query) =>
          addProduct(query, orgId, userId, { sku: a.sku, name: a.name, unit: a.unit, supplierId: a.supplier_number, unitCost: a.unit_cost, reorderPoint: a.reorder_point, reorderQuantity: a.reorder_quantity, openingStock: a.opening_stock }),
        (product) => ({ content: [{ type: "text" as const, text: `Added. ${describeRow(product)}` }], structuredContent: product }),
      ),
  );

  registerAppTool(
    server,
    "show_inventory_dashboard",
    {
      title: "Show an inventory dashboard",
      description:
        "Build one screen from the parts that answer the user's question, in the order you give them: " +
        "key_figures (stock value, products, low, out of stock), low_stock (table), value_by_supplier (bar chart), open_orders (orders waiting for approval or delivery), recent_movements (what moved lately). " +
        "Use it for an overview ('how is the stockroom doing?', 'what needs my attention today?': key_figures, low_stock, open_orders) and for questions about stock value. " +
        "Choose only the parts that the question needs. For one list use show_stock or list_purchase_orders. It shows today's state: it has no forecast.",
      inputSchema: z
        .object({
          sections: z
            .array(z.enum(SECTIONS))
            .min(1, "Choose at least one part.")
            .max(4, "Choose four parts at most: more is no longer an answer.")
            .refine((s) => new Set(s).size === s.length, "Each part only once.")
            .describe("The parts, the most important first."),
        })
        .strict(),
      outputSchema: DashboardSchema,
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGETS.dashboard.uri } },
    },
    ({ sections }) =>
      attempt(
        "show_inventory_dashboard",
        "read",
        (query) => dashboard(query, orgId, sections, () => openOrderRows(query, orgId)),
        (parts) => ({ content: [{ type: "text" as const, text: [DATA_NOTICE, ...parts.map(describePart)].join("\n\n") }], structuredContent: { sections: parts } }),
      ),
  );
}
