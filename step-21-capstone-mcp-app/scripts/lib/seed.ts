import type { Client } from "pg";

/**
 * Two sample companies, so that a leak between them is easy to see: no product, supplier or price is
 * the same. Rows go in as the owner, with the company set, so row-level security checks them too.
 */

interface Sample {
  suppliers: [id: number, name: string, email: string, leadDays: number, terms: string][];
  /** id, SKU, name, unit, supplier, cost, reorder point, reorder quantity, opening stock, sold since */
  products: [number, string, string, string, number, number, number, number, number, number][];
  orders: { id: number; supplier: number; status: "awaiting_approval" | "approved"; daysAgo: number; note: string; lines: [product: number, quantity: number][] }[];
}

export const SAMPLES: Record<"grocer" | "pharmacy", Sample> = {
  grocer: {
    suppliers: [
      [1, "Punjab Dry Foods", "orders@punjab-dry.example", 5, "Pay in 30 days. Returns within 7 days, unopened."],
      [2, "Margalla Dairy", "sales@margalla-dairy.example", 1, "Cash on delivery. No returns."],
      [3, "Indus Drinks", "hello@indus-drinks.example", 3, "Pay in 15 days. Broken bottles are credited."],
    ],
    products: [
      [1, "RICE-005", "Basmati rice 5 kg", "bag", 1, 1850, 20, 60, 48, 33],
      [2, "FLOUR-010", "Wheat flour 10 kg", "bag", 1, 1320, 25, 80, 70, 22],
      [3, "LENTIL-001", "Red lentils 1 kg", "pack", 1, 340, 30, 100, 90, 41],
      [4, "MILK-001", "Full cream milk 1 l", "carton", 2, 265, 40, 120, 110, 84],
      [5, "YOGURT-500", "Plain yogurt 500 g", "tub", 2, 180, 24, 60, 50, 50],
      [6, "BUTTER-200", "Salted butter 200 g", "pack", 2, 520, 15, 40, 36, 9],
      [7, "JUICE-001", "Mango juice 1 l", "bottle", 3, 310, 30, 72, 80, 55],
      [8, "WATER-006", "Spring water 1.5 l, 6 bottles", "pack", 3, 390, 35, 90, 140, 62],
    ],
    orders: [
      { id: 1, supplier: 2, status: "approved", daysAgo: 3, note: "Deliver before 8 in the morning.", lines: [[4, 120]] },
      { id: 2, supplier: 1, status: "awaiting_approval", daysAgo: 0, note: "", lines: [[1, 60], [3, 50]] },
    ],
  },
  pharmacy: {
    suppliers: [
      [1, "Karwan Medical Supply", "desk@karwan-medical.example", 2, "Pay in 45 days. Cold chain items cannot be returned."],
      [2, "Cliffside Hygiene", "team@cliffside.example", 6, "Prepaid. Free delivery over 50,000."],
    ],
    products: [
      [1, "GLOVE-M100", "Nitrile gloves M, 100", "box", 1, 1450, 30, 100, 64, 38],
      [2, "MASK-050", "Surgical masks, 50", "box", 1, 620, 50, 200, 180, 71],
      [3, "THERMO-01", "Digital thermometer", "pcs", 1, 780, 10, 25, 14, 6],
      [4, "SANIT-500", "Hand sanitiser 500 ml", "bottle", 2, 410, 40, 120, 95, 60],
      [5, "WIPES-080", "Alcohol wipes, 80", "pack", 2, 295, 60, 150, 130, 44],
    ],
    orders: [{ id: 1, supplier: 1, status: "awaiting_approval", daysAgo: 0, note: "Needed for the clinic contract.", lines: [[3, 25]] }],
  },
};

export type SampleName = keyof typeof SAMPLES;

/** Fills an EMPTY company with one sample. A company that has products already is left alone. */
export async function seedCompany(client: Client, orgId: string, name: SampleName): Promise<{ products: number }> {
  const sample = SAMPLES[name];
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const { rows } = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM products WHERE org_id = $1", [orgId]);
    if (rows[0]!.n > 0) {
      await client.query("ROLLBACK");
      return { products: 0 };
    }
    for (const s of sample.suppliers) await client.query("INSERT INTO suppliers (org_id, supplier_id, name, email, lead_time_days, terms) VALUES ($1, $2, $3, $4, $5, $6)", [orgId, ...s]);
    for (const [id, sku, product, unit, supplier, cost, point, quantity, opening, sold] of sample.products) {
      await client.query("INSERT INTO products (org_id, product_id, sku, name, unit, supplier_id, unit_cost, reorder_point, reorder_quantity) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)", [orgId, id, sku, product, unit, supplier, cost, point, quantity]);
      await client.query("INSERT INTO stock_movements (org_id, product_id, quantity, kind, created_by, created_at) VALUES ($1, $2, $3, 'opening', 'sample', now() - interval '30 days'), ($1, $2, $4, 'sale', 'sample', now() - interval '1 day')", [orgId, id, opening, -sold]);
    }
    for (const o of sample.orders) {
      const at = `${o.daysAgo} days`;
      await client.query(
        "INSERT INTO purchase_orders (org_id, po_id, supplier_id, status, note, created_by, created_at, decided_by, decided_at) VALUES ($1, $2, $3, $4, $5, 'sample', now() - $6::interval, $7, CASE WHEN $7::text IS NULL THEN NULL ELSE now() - $6::interval END)",
        [orgId, o.id, o.supplier, o.status, o.note, at, o.status === "approved" ? "sample" : null],
      );
      for (const [product, quantity] of o.lines) {
        await client.query("INSERT INTO purchase_order_lines (org_id, po_id, product_id, quantity, unit_cost) SELECT $1, $2, $3, $4, unit_cost FROM products WHERE org_id = $1 AND product_id = $3", [orgId, o.id, product, quantity]);
      }
    }
    await client.query("COMMIT");
    return { products: sample.products.length };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}
