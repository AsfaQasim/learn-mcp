import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { Rejection } from "./db";
import { outage } from "./guard";
import { PAGE_MAX, productBySku, QUANTITY_MAX, SkuSchema, stockPage } from "./inventory";
import {
  createOrder,
  decideOrder,
  getOrder,
  LINES_MAX,
  listOrders,
  OrderNoSchema,
  OrderSchema,
  OrderSummarySchema,
  receiveOrder,
  reorderForm,
  ReorderFormSchema,
  STATUSES,
  type Order,
} from "./orders";
import { ADDS, DATA_NOTICE, quoted, READ_ONLY, toolError, type ToolContext } from "./server";
import type { Draft, DraftLine } from "./user-state";
import { WIDGETS } from "./widgets";

/** The tools for purchase orders: the form, the draft, and the order's way to the shelf. */

const NoteSchema = z
  .string()
  .trim()
  .max(500, "note can have 500 characters at most.")
  .regex(/^[^\p{Cc}\u2028\u2029]*$/u, "note must be one line of plain text.")
  .default("")
  .describe("A note for the manager or the supplier. Optional.");
const ItemsSchema = z
  .array(z.object({ sku: SkuSchema, quantity: z.number().int("quantity must be a whole number.").min(1, "quantity must be at least 1.").max(QUANTITY_MAX) }).strict())
  .min(1, "Name at least one product.")
  .max(LINES_MAX, `One order can have ${LINES_MAX} products at most.`);

const STATUS_TEXT: Record<Order["status"], string> = {
  awaiting_approval: "waiting for a manager's approval",
  approved: "approved, delivery not booked yet",
  received: "received",
  cancelled: "cancelled",
};
const describeOrder = (o: Order) =>
  [
    DATA_NOTICE,
    `${o.orderNo} to ${quoted(o.supplier)}: ${STATUS_TEXT[o.status]}. Total ${o.total} ${o.currency}.${o.expected ? ` Expected ${o.expected}.` : ""}`,
    ...o.lines.map((l) => `- ${l.quantity} ${l.unit} of ${quoted(l.product)} (${l.sku}) at ${l.unitCost} = ${l.lineTotal}`),
    o.note ? `Note: ${quoted(o.note)}` : "",
  ]
    .filter(Boolean)
    .join("\n");

const DraftSchema = z.object({
  supplier: z.string().nullable(),
  lines: z.array(z.object({ sku: z.string(), product: z.string(), unit: z.string(), quantity: z.number().int(), unitCost: z.number() })),
  estimatedTotal: z.number(),
});
const draftView = (d: Draft | null): z.infer<typeof DraftSchema> => ({
  supplier: d?.supplier ?? null,
  lines: d?.lines ?? [],
  estimatedTotal: (d?.lines ?? []).reduce((sum, l) => sum + l.quantity * Math.round(l.unitCost * 100), 0) / 100,
});
const describeDraft = (d: Draft | null) => {
  if (!d) return "You have no order draft.";
  const view = draftView(d);
  return [DATA_NOTICE, `Your draft for ${quoted(d.supplier)}, about ${view.estimatedTotal} at today's costs. Nothing is ordered yet.`, ...d.lines.map((l) => `- ${l.quantity} ${l.unit} of ${quoted(l.product)} (${l.sku})`)].join("\n");
};
const STATE_DOWN = "Your order draft cannot be reached right now. Nothing was changed. Try again in a few seconds.";

export function registerOrderTools({ server, tenant, attempt, userState }: ToolContext): void {
  const { orgId, userId } = tenant;

  const orderAnswer = (order: Order, first = "") => ({
    content: [{ type: "text" as const, text: first ? `${first}\n${describeOrder(order)}` : describeOrder(order) }],
    structuredContent: order,
  });

  registerAppTool(
    server,
    "open_reorder_form",
    {
      title: "Open the reorder form",
      description:
        "Open a form to order from a supplier, filled in with what is low and how much to order. The user changes it and sends it themselves. " +
        "Use it for 'reorder what is low', 'I need to order from X', or after show_stock found something low. It saves nothing by itself. " +
        "If the user already said exactly which products and how many, use create_purchase_order. If they collect an order over several messages, use add_to_order_draft.",
      inputSchema: z.object({ supplier: z.string().trim().min(1).max(120).optional().describe("Part of a supplier's name, to show only that one.") }).strict(),
      outputSchema: ReorderFormSchema,
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGETS.reorderForm.uri } },
    },
    ({ supplier }) =>
      attempt(
        "open_reorder_form",
        "read",
        async (query) => {
          // Low ones come first, so what needs ordering is always on this page.
          const page = await stockPage(query, orgId, { search: supplier ?? null, lowOnly: false, limit: PAGE_MAX, offset: 0 });
          return reorderForm(page);
        },
        (form) => {
          const needs = form.suppliers.flatMap((s) => s.products.filter((p) => p.suggested > 0).map((p) => `- ${quoted(s.name)}: ${p.suggested} ${p.unit} of ${quoted(p.product)} (${p.sku}), ${p.inStock} in stock, ${p.onOrder} on order`));
          const text = form.suppliers.length === 0 ? "There is nothing to order: no product matches." : [DATA_NOTICE, needs.length === 0 ? "Nothing needs ordering now." : "Suggested order:", ...needs, "The user can change and send it in the form. In an app without the form, ask them what to order and use create_purchase_order."].join("\n");
          return { content: [{ type: "text" as const, text }], structuredContent: form };
        },
      ),
  );

  server.registerTool(
    "create_purchase_order",
    {
      title: "Create a purchase order",
      description:
        "Create a purchase order for one supplier, at today's costs. It waits for a manager: nothing is bought and nothing is sent to the supplier yet. " +
        "Use it when the user named the products and quantities. Show them the list first and call it once they agree. All products must come from the same supplier.",
      inputSchema: z.object({ items: ItemsSchema.describe("The products and how many units of each. Each product once."), note: NoteSchema }).strict(),
      outputSchema: OrderSchema,
      annotations: ADDS,
    },
    ({ items, note }) =>
      attempt("create_purchase_order", "write", (query) => createOrder(query, orgId, userId, { items, note, draft: null }), ({ order }) => orderAnswer(order, "Created. A manager must approve it with approve_purchase_order.")),
  );

  server.registerTool(
    "add_to_order_draft",
    {
      title: "Add products to my order draft",
      description:
        "Add products to the user's own order draft, which the server keeps between messages for a day. Use it when the user collects an order bit by bit ('also add 5 boxes of X'). " +
        "Adding a product again adds to its quantity. One draft is for one supplier. Nothing is ordered until submit_order_draft.",
      inputSchema: z.object({ items: ItemsSchema }).strict(),
      outputSchema: DraftSchema,
      annotations: ADDS,
    },
    ({ items }) =>
      attempt(
        "add_to_order_draft",
        "read",
        async (query) => {
          const lines: DraftLine[] = [];
          let supplier = "";
          for (const { sku, quantity } of items) {
            const p = await productBySku(query, orgId, sku);
            if (!p) throw new Rejection(`There is no product ${sku} in your company. Use show_stock to find the right SKU. Nothing was added.`);
            if (lines.some((l) => l.sku === sku)) throw new Rejection(`${sku} is in the list twice. Add the quantities together. Nothing was added.`);
            if (supplier && supplier !== p.supplier) throw new Rejection("These products come from different suppliers, and one order goes to one supplier. Nothing was added.");
            supplier = p.supplier;
            lines.push({ sku, product: p.product, unit: p.unit, quantity, unitCost: p.unitCost });
          }
          return { supplier, lines };
        },
        async ({ supplier, lines }) => {
          try {
            const added = await userState().addToDraft(supplier, lines, { linesMax: LINES_MAX, quantityMax: QUANTITY_MAX });
            if (!added.ok) return toolError(`${added.reason} Nothing was added.`);
            return { content: [{ type: "text" as const, text: describeDraft(added.draft) }], structuredContent: draftView(added.draft) };
          } catch {
            return outage("dependency", STATE_DOWN);
          }
        },
      ),
  );

  server.registerTool(
    "view_order_draft",
    {
      title: "Show my order draft",
      description: "Show the user's own order draft. Use it before submit_order_draft, and when the user asks what they collected so far. Nobody else sees a draft.",
      inputSchema: z.object({}).strict(),
      outputSchema: DraftSchema,
      annotations: READ_ONLY,
    },
    async () => {
      try {
        const draft = await userState().getDraft();
        return { content: [{ type: "text", text: describeDraft(draft) }], structuredContent: draftView(draft) };
      } catch {
        return outage("dependency", STATE_DOWN);
      }
    },
  );

  server.registerTool(
    "clear_order_draft",
    {
      title: "Throw my order draft away",
      description: "Throw away the user's order draft. Use it when they want to start again. It asks for a confirmation.",
      inputSchema: z.object({}).strict(),
      outputSchema: DraftSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const had = await userState().clearDraft();
        return { content: [{ type: "text", text: had ? "The draft is gone. Saved orders are untouched." : "There was no draft." }], structuredContent: draftView(null) };
      } catch {
        return outage("dependency", STATE_DOWN);
      }
    },
  );

  server.registerTool(
    "submit_order_draft",
    {
      title: "Turn my order draft into a purchase order",
      description:
        "Turn the user's draft into a purchase order that waits for a manager, at today's costs, and clear the draft. " +
        "Show the draft with view_order_draft and call this once the user agrees. Safe to repeat: a draft becomes one order at most.",
      inputSchema: z.object({ note: NoteSchema }).strict(),
      outputSchema: OrderSchema,
      annotations: ADDS,
    },
    async ({ note }) => {
      let draft: Draft | null;
      try {
        draft = await userState().getDraft();
      } catch {
        return outage("dependency", STATE_DOWN);
      }
      if (!draft) return toolError("You have no order draft. If you just sent it, find the order with list_purchase_orders. Otherwise start one with add_to_order_draft.");
      const { id, version, lines } = draft;
      return attempt(
        "submit_order_draft",
        "write",
        (query) => createOrder(query, orgId, userId, { items: lines.map(({ sku, quantity }) => ({ sku, quantity })), note, draft: { id, version } }),
        async ({ order, repeated }) => {
          // The order is saved, so a draft that stays behind is no problem: sending it again finds this order.
          await userState().clearDraft({ id, version }).catch(() => false);
          return orderAnswer(order, repeated ? "This draft was sent before. This is its order:" : "Created. A manager must approve it with approve_purchase_order.");
        },
      );
    },
  );

  server.registerTool(
    "list_purchase_orders",
    {
      title: "List purchase orders",
      description:
        "List the company's purchase orders, newest first, with supplier, status, total and expected delivery. " +
        "Use it for 'what is on its way?' (approved), 'what is waiting for me?' (awaiting_approval), or to find an order number. For one order with its products use show_purchase_order.",
      inputSchema: z
        .object({
          status: z.enum(STATUSES).optional().describe("Only orders in this state. Leave it out for all."),
          limit: z.number().int().min(1).max(PAGE_MAX).default(20).describe(`How many orders, 1 to ${PAGE_MAX}.`),
        })
        .strict(),
      outputSchema: z.object({ orders: z.array(OrderSummarySchema) }),
      annotations: READ_ONLY,
    },
    ({ status, limit }) =>
      attempt(
        "list_purchase_orders",
        "read",
        (query) => listOrders(query, orgId, status ? [status] : null, limit),
        (orders) => ({
          content: [
            {
              type: "text" as const,
              text: orders.length === 0 ? "No purchase orders match." : [DATA_NOTICE, ...orders.map((o) => `${o.orderNo} | ${quoted(o.supplier)} | ${STATUS_TEXT[o.status]} | ${o.total}${o.expected ? ` | expected ${o.expected}` : ""}`)].join("\n"),
            },
          ],
          structuredContent: { orders },
        }),
      ),
  );

  registerAppTool(
    server,
    "show_purchase_order",
    {
      title: "Show a purchase order",
      description: "Show one purchase order on a card: its products, total, status and expected delivery. Use it when the user asks about one order, and before approving, cancelling or receiving one.",
      inputSchema: z.object({ order_no: OrderNoSchema.describe("For example PO-0012. Find it with list_purchase_orders.") }).strict(),
      outputSchema: OrderSchema,
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGETS.orderCard.uri } },
    },
    ({ order_no }) => attempt("show_purchase_order", "read", (query) => getOrder(query, orgId, order_no), (order) => orderAnswer(order)),
  );

  const OrderInput = z.object({ order_no: OrderNoSchema.describe("The order, for example PO-0012.") }).strict();

  server.registerTool(
    "approve_purchase_order",
    {
      title: "Approve a purchase order (managers only)",
      description:
        "Approve an order that is waiting, so the company commits to it. Managers only, and the person must confirm. " +
        "Show the order with show_purchase_order first, with the company-playbook's approval steps if the app has that skill. This server does not contact the supplier: tell the manager to send it.",
      inputSchema: OrderInput,
      outputSchema: OrderSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    ({ order_no }) => attempt("approve_purchase_order", "write", (query) => decideOrder(query, orgId, userId, order_no, "approved"), (order) => orderAnswer(order, "Approved. Send it to the supplier now: this server does not.")),
  );

  server.registerTool(
    "cancel_purchase_order",
    {
      title: "Cancel a purchase order (managers only)",
      description: "Cancel an order that is waiting or approved and was not delivered. Managers only, and the person must confirm. It cannot be taken back: a new order is needed then.",
      inputSchema: OrderInput,
      outputSchema: OrderSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    ({ order_no }) => attempt("cancel_purchase_order", "write", (query) => decideOrder(query, orgId, userId, order_no, "cancelled"), (order) => orderAnswer(order, "Cancelled.")),
  );

  server.registerTool(
    "receive_delivery",
    {
      title: "Book a delivery into the stock",
      description:
        "Book the whole delivery of an approved order into the stock. Use it when the user says that an order arrived, and the person must confirm. " +
        "It books what was ordered. If something was missing or broken, book the delivery and then put each such product right with record_stock_movement (count or damage).",
      inputSchema: OrderInput,
      outputSchema: OrderSchema,
      // Not destructive: it adds stock and overwrites nothing. It asks because there is no undo.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    ({ order_no }) => attempt("receive_delivery", "write", (query) => receiveOrder(query, orgId, userId, order_no), (order) => orderAnswer(order, "The delivery is in the stock.")),
  );
}
