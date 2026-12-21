/**
 * OrderForm: the widget for open_order_form.
 *
 * open_order_form only READS: it returns the company's customers and products for the
 * pick lists. Nothing is saved until the user presses "Record order", which calls
 * create_order from inside the widget, through the host. Step 16: create_order then
 * asks the person to confirm the order and its total (in the app's own form, or in this widget),
 * and create_order still validates everything and re-checks the caller's
 * company on the server, exactly as when the model calls it.
 */
import { useCallback, useState } from "react";
import { callTool, formatNumber, formatPKR, isNumber, isObject, isString, resultText, Shell, useToolData, Waiting } from "./shared";

interface Customer {
  customerId: number;
  name: string;
  city: string;
}
interface Product {
  sku: string;
  name: string;
  listPrice: number;
}
interface FormData {
  customers: Customer[];
  products: Product[];
  limits: { itemsMax: number; quantityMax: number };
  truncated: boolean;
}
interface Line {
  sku: string;
  quantity: number;
}
interface Created {
  orderNo: string;
  orderDate: string;
  customer: string;
  total: number;
}

function parseForm(value: unknown): FormData | null {
  if (!isObject(value) || !Array.isArray(value.customers) || !Array.isArray(value.products) || !isObject(value.limits)) return null;
  const customers = value.customers.filter(
    (c): c is Customer => isObject(c) && isNumber(c.customerId) && isString(c.name) && isString(c.city),
  );
  const products = value.products.filter((p): p is Product => isObject(p) && isString(p.sku) && isString(p.name) && isNumber(p.listPrice));
  const { itemsMax, quantityMax } = value.limits;
  if (!isNumber(itemsMax) || !isNumber(quantityMax)) return null;
  return { customers, products, limits: { itemsMax, quantityMax }, truncated: value.truncated === true };
}

function parseCreated(value: unknown): Created | null {
  if (!isObject(value) || !isString(value.orderNo) || !isString(value.orderDate) || !isString(value.customer) || !isNumber(value.total)) return null;
  return { orderNo: value.orderNo, orderDate: value.orderDate, customer: value.customer, total: value.total };
}

/**
 * Step 16: create_order asks before it saves. An app with forms asks the person itself; any other
 * app gets this answer: "NOT DONE YET: this needs the user's confirmation. <summary>" and, on its
 * last line, a token that this form sends back only after the person presses the button.
 */
function confirmationOf(result: Awaited<ReturnType<typeof callTool>>): { summary: string; token: string } | null {
  const text = resultText(result);
  const token = /\n(v1\.\S+)$/.exec(text)?.[1];
  const summary = /^NOT DONE YET: this needs the user's confirmation\. (.*)$/m.exec(text)?.[1];
  return result.isError && token && summary ? { summary, token } : null;
}

export function OrderForm() {
  const { app, isConnected, connectError, data, input, problem } = useToolData("OrderForm", parseForm);
  const [customerId, setCustomerId] = useState<number | null>(null);
  const [lines, setLines] = useState<Line[]>([{ sku: "", quantity: 1 }]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<Created | null>(null);
  const [pending, setPending] = useState<{ summary: string; token: string } | null>(null);

  // The model may open the form for one customer (open_order_form's customer_id).
  const suggested = isNumber(input?.customer_id) ? input.customer_id : null;
  const chosenCustomer = customerId ?? (data?.customers.some((c) => c.customerId === suggested) ? suggested : null);

  const price = (sku: string) => data?.products.find((p) => p.sku === sku)?.listPrice ?? 0;
  const filled = lines.filter((l) => l.sku !== "");
  const estimate = filled.reduce((sum, l) => sum + price(l.sku) * l.quantity, 0);
  const duplicate = new Set(filled.map((l) => l.sku)).size !== filled.length;
  const badQuantity = filled.some((l) => !Number.isInteger(l.quantity) || l.quantity < 1 || l.quantity > (data?.limits.quantityMax ?? 0));
  const canSubmit = !!app && chosenCustomer !== null && filled.length > 0 && !duplicate && !badQuantity && !saving;

  const update = (index: number, change: Partial<Line>) => setLines((all) => all.map((l, i) => (i === index ? { ...l, ...change } : l)));

  const submit = useCallback(async (token?: string) => {
    if (!app || chosenCustomer === null) return;
    setSaving(true);
    setError(null);
    try {
      const result = await callTool(app, "create_order", { customer_id: chosenCustomer, items: filled, ...(token ? { confirmation_token: token } : {}) });
      // The first call only asks. Show the question; the order is saved after the person says yes.
      const question = token ? null : confirmationOf(result);
      setPending(question);
      if (question) return;
      const order = result.isError ? null : parseCreated(result.structuredContent);
      if (!order) {
        // The server's own message, e.g. an unknown SKU: "... Nothing was saved."
        setError(resultText(result) || "The order was not recorded. If your app asked for a confirmation that did not finish, ask in the chat to record it.");
        return;
      }
      setCreated(order);
      // Tell the model quietly, so a later question ("what did I just order?") has the answer.
      // Not every host supports this, and the order is saved either way.
      try {
        await app.updateModelContext({
          content: [{ type: "text", text: `The user recorded order ${order.orderNo} for ${order.customer} (${formatPKR(order.total)}) using the order form.` }],
        });
      } catch {
        /* optional host feature */
      }
    } catch (e) {
      setPending(null);
      setError(`The order was not recorded: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSaving(false);
    }
  }, [app, chosenCustomer, filled]);

  if (!data) return <Waiting connected={isConnected} error={connectError} problem={problem} />;

  if (created) {
    return (
      <Shell title="Order recorded">
        <p className="success" role="status">
          {created.orderNo} for {created.customer}, dated {created.orderDate}, total {formatPKR(created.total)}.
        </p>
        <button
          type="button"
          onClick={() => {
            setCreated(null);
            setLines([{ sku: "", quantity: 1 }]);
          }}
        >
          Enter another order
        </button>
      </Shell>
    );
  }

  if (pending) {
    return (
      <Shell title="Confirm the order">
        <p role="status">{pending.summary}</p>
        <div className="row">
          <button type="button" onClick={() => setPending(null)} disabled={saving}>
            Go back
          </button>
          <button type="button" className="primary" onClick={() => void submit(pending.token)} disabled={saving}>
            {saving ? "Recording…" : "Yes, record this order"}
          </button>
        </div>
      </Shell>
    );
  }

  if (data.customers.length === 0 || data.products.length === 0) {
    return (
      <Shell title="New order">
        <p className="notice">Your company has no {data.customers.length === 0 ? "customers" : "products"} yet, so there is nothing to order.</p>
      </Shell>
    );
  }

  return (
    <Shell title="New order" subtitle="Prices are today's list prices. Nothing is saved until you press Record order and confirm it.">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (canSubmit) void submit();
        }}
      >
        <label htmlFor="customer">Customer</label>
        <select
          id="customer"
          className="grow"
          value={chosenCustomer ?? ""}
          onChange={(e) => setCustomerId(e.target.value ? Number(e.target.value) : null)}
          disabled={saving}
        >
          <option value="">Choose a customer…</option>
          {data.customers.map((c) => (
            <option key={c.customerId} value={c.customerId}>
              {c.name} ({c.city}) #{c.customerId}
            </option>
          ))}
        </select>

        {lines.map((line, i) => (
          <div className="row" key={i}>
            <div className="grow">
              <label htmlFor={`sku-${i}`}>Product {i + 1}</label>
              <select id={`sku-${i}`} value={line.sku} onChange={(e) => update(i, { sku: e.target.value })} disabled={saving} style={{ width: "100%" }}>
                <option value="">Choose a product…</option>
                {data.products.map((p) => (
                  <option key={p.sku} value={p.sku}>
                    {p.name} ({p.sku}) {formatNumber(p.listPrice)}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor={`qty-${i}`}>Quantity</label>
              <input
                id={`qty-${i}`}
                type="number"
                min={1}
                max={data.limits.quantityMax}
                step={1}
                value={line.quantity}
                onChange={(e) => update(i, { quantity: Number(e.target.value) })}
                disabled={saving}
              />
            </div>
            <button
              type="button"
              aria-label={`Remove product ${i + 1}`}
              onClick={() => setLines((all) => (all.length === 1 ? [{ sku: "", quantity: 1 }] : all.filter((_, j) => j !== i)))}
              disabled={saving}
              style={{ alignSelf: "flex-end" }}
            >
              ✕
            </button>
          </div>
        ))}

        <div className="row">
          <button type="button" onClick={() => setLines((all) => [...all, { sku: "", quantity: 1 }])} disabled={saving || lines.length >= data.limits.itemsMax}>
            Add product
          </button>
          <span className="muted grow">Estimated total: {formatPKR(estimate)}</span>
          <button type="submit" className="primary" disabled={!canSubmit}>
            {saving ? "Recording…" : "Record order"}
          </button>
        </div>
        {duplicate ? <p className="error">Each product may appear only once: add the quantities together.</p> : null}
        {badQuantity ? <p className="error">Quantities must be whole numbers from 1 to {data.limits.quantityMax}.</p> : null}
        {data.truncated ? <p className="muted">Only the first customers and products are listed. Ask in the chat to order something not shown.</p> : null}
        {error ? (
          <p className="error" role="alert">
            {error}
          </p>
        ) : null}
      </form>
    </Shell>
  );
}
