import { z } from "zod";
import type { Query } from "./db";
import { ITEMS_MAX, QUANTITY_MAX } from "./orders";

/**
 * Step 09: the data behind the OrderForm widget (open_order_form).
 *
 * The form needs pick lists, so the user chooses a real customer and real products
 * instead of typing IDs. Both lists come from the caller's company only: the company
 * ($1) comes from the verified token, and row-level security filters the same rows
 * again. The form never saves anything itself; it calls create_order back through
 * the host, and create_order re-checks the caller's company on that call.
 */

// Small enough for a tool result (a widget payload should stay a few KB to tens of KB),
// big enough for a small distributor. A bigger catalog would need a search box backed by
// a paginated tool, not a longer list.
export const PICK_LIST_MAX = 100;

export const FORM_CUSTOMERS_SQL = `
  SELECT customer_id, name, city
  FROM customers
  WHERE org_id = $1
  ORDER BY name, customer_id
  LIMIT $2`;

export const FORM_PRODUCTS_SQL = `
  SELECT sku, name, list_price::float8 AS list_price
  FROM products
  WHERE org_id = $1
  ORDER BY name, sku
  LIMIT $2`;

export const OrderFormSchema = z.object({
  customers: z.array(z.object({ customerId: z.number().int(), name: z.string(), city: z.string() })),
  products: z.array(z.object({ sku: z.string(), name: z.string(), listPrice: z.number() })),
  limits: z.object({ itemsMax: z.number().int(), quantityMax: z.number().int(), pickListMax: z.number().int() }),
  truncated: z.boolean().describe("True when a pick list was cut at pickListMax."),
});
export type OrderForm = z.infer<typeof OrderFormSchema>;

export async function orderFormOptions(query: Query, orgId: string): Promise<OrderForm> {
  // One row more than we show, to know whether the list was cut.
  const customers = await query<{ customer_id: number; name: string; city: string }>(FORM_CUSTOMERS_SQL, [orgId, PICK_LIST_MAX + 1]);
  const products = await query<{ sku: string; name: string; list_price: number }>(FORM_PRODUCTS_SQL, [orgId, PICK_LIST_MAX + 1]);
  return {
    customers: customers.slice(0, PICK_LIST_MAX).map((c) => ({ customerId: c.customer_id, name: c.name, city: c.city })),
    products: products.slice(0, PICK_LIST_MAX).map((p) => ({ sku: p.sku, name: p.name, listPrice: p.list_price })),
    limits: { itemsMax: ITEMS_MAX, quantityMax: QUANTITY_MAX, pickListMax: PICK_LIST_MAX },
    truncated: customers.length > PICK_LIST_MAX || products.length > PICK_LIST_MAX,
  };
}
