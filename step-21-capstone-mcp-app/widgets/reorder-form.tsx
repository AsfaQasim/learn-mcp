/**
 * ReorderForm: the widget for open_reorder_form. The form is filled in with what is low, and the
 * user decides. "Create order" calls create_purchase_order through the host, and the server checks
 * everything again. The order then waits for a manager.
 */
import { useState } from "react";
import { callTool, formatMoney, isNumber, isObject, isString, resultText, Shell, useToolData, Waiting } from "./shared";
import { Order, parseOrder, type OrderData } from "./order-card";
import { Field } from "./ui";

interface Product {
  sku: string;
  product: string;
  unit: string;
  unitCost: number;
  inStock: number;
  onOrder: number;
  suggested: number;
}
interface Supplier {
  name: string;
  leadTimeDays: number;
  products: Product[];
}
interface FormData {
  currency: string;
  suppliers: Supplier[];
  linesMax: number;
  quantityMax: number;
  truncated: boolean;
}

const isProduct = (p: unknown): p is Product =>
  isObject(p) && isString(p.sku) && isString(p.product) && isString(p.unit) && isNumber(p.unitCost) && isNumber(p.inStock) && isNumber(p.onOrder) && isNumber(p.suggested);

function parse(v: unknown): FormData | null {
  if (!isObject(v) || !isString(v.currency) || !Array.isArray(v.suppliers) || !isObject(v.limits)) return null;
  const { linesMax, quantityMax } = v.limits;
  if (!isNumber(linesMax) || !isNumber(quantityMax)) return null;
  const suppliers = v.suppliers.flatMap((s) => (isObject(s) && isString(s.name) && isNumber(s.leadTimeDays) && Array.isArray(s.products) ? [{ name: s.name, leadTimeDays: s.leadTimeDays, products: s.products.filter(isProduct) }] : []));
  return { currency: v.currency, suppliers, linesMax, quantityMax, truncated: v.truncated === true };
}

export function ReorderForm() {
  const { app, isConnected, connectError, data, problem } = useToolData("ReorderForm", parse);
  const [supplierName, setSupplierName] = useState<string | null>(null);
  // What the user typed, by SKU. Anything else is the server's suggestion.
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<OrderData | null>(null);

  if (!data) return <Waiting connected={isConnected} error={connectError} problem={problem} />;
  if (created) {
    return (
      <Shell title={`${created.orderNo} created`} subtitle={created.supplier}>
        <Order order={created} />
      </Shell>
    );
  }
  const supplier = data.suppliers.find((s) => s.name === supplierName) ?? data.suppliers[0];
  if (!supplier) {
    return (
      <Shell title="Reorder">
        <p className="notice">There are no products to order.</p>
      </Shell>
    );
  }

  const quantityOf = (p: Product) => (typed[p.sku] === undefined ? p.suggested : Number(typed[p.sku] || 0));
  const items = supplier.products.map((p) => ({ sku: p.sku, quantity: quantityOf(p) })).filter((i) => i.quantity !== 0);
  const wrong = items.some((i) => !Number.isInteger(i.quantity) || i.quantity < 1 || i.quantity > data.quantityMax);
  const total = supplier.products.reduce((sum, p) => sum + quantityOf(p) * p.unitCost, 0);
  const tooMany = items.length > data.linesMax;

  const send = async () => {
    if (!app) return;
    setSaving(true);
    setError(null);
    try {
      const result = await callTool(app, "create_purchase_order", { items, note });
      const order = result.isError ? null : parseOrder(result.structuredContent);
      if (!order) {
        setError(resultText(result) || "The order was not created.");
        return;
      }
      setCreated(order);
      // So the model knows about it in the next message. Not every app supports this.
      await app.updateModelContext({ content: [{ type: "text", text: `The user created ${order.orderNo} with the reorder form. It waits for a manager's approval.` }] }).catch(() => {});
    } catch {
      setError("There was no answer. Look at the list of purchase orders before you send it again: it may have been created.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Shell title="Reorder" subtitle="Filled in with what is low. Set 0 for what you do not want.">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <Field id="supplier" label="Supplier">
          <select id="supplier" value={supplier.name} onChange={(e) => setSupplierName(e.target.value)} disabled={saving}>
            {data.suppliers.map((s) => (
              <option key={s.name} value={s.name}>
                {`${s.name} (${s.leadTimeDays} days, ${s.products.filter((p) => p.suggested > 0).length} low)`}
              </option>
            ))}
          </select>
        </Field>
        {supplier.products.map((p) => (
          <div className="row" key={p.sku}>
            <span className="grow">
              {p.product} <span className="muted">{`${p.sku}, ${p.inStock} ${p.unit} in stock, ${p.onOrder} on order`}</span>
            </span>
            <input type="number" min={0} max={data.quantityMax} step={1} aria-label={`Units of ${p.product}`} value={typed[p.sku] ?? p.suggested} onChange={(e) => setTyped((all) => ({ ...all, [p.sku]: e.target.value }))} disabled={saving} />
          </div>
        ))}
        <Field id="note" label="Note (optional)">
          <input id="note" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} disabled={saving} style={{ width: "100%" }} />
        </Field>
        <div className="row">
          <span className="grow">{`About ${formatMoney(total, data.currency)}`}</span>
          <button type="submit" className="primary" disabled={!app || saving || items.length === 0 || wrong || tooMany}>
            {saving ? "Creating…" : "Create order"}
          </button>
        </div>
        {wrong ? <p className="error">{`Units must be whole numbers from 0 to ${data.quantityMax}.`}</p> : null}
        {tooMany ? <p className="error">{`One order can have ${data.linesMax} products at most.`}</p> : null}
        {data.truncated ? <p className="muted">Not every product is listed. Ask in the chat for a supplier or a product that is missing.</p> : null}
        {error ? <p className="error" role="alert">{error}</p> : null}
      </form>
    </Shell>
  );
}
