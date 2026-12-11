/**
 * OrdersTable: the widget for list_orders.
 *
 * The host pushes list_orders' result here. "Load more" calls list_orders again from the
 * widget, with the same filters the model used plus the page's nextCursor, so the user
 * can page through orders without another chat turn.
 */
import { useCallback, useState } from "react";
import { callTool, formatNumber, formatPKR, isNumber, isObject, isString, resultText, Shell, useToolData, Waiting } from "./shared";

interface OrderRow {
  orderNo: string;
  orderDate: string;
  customerId: number;
  customer: string;
  city: string;
  lines: number;
  units: number;
  total: number;
}
interface OrderPage {
  orders: OrderRow[];
  nextCursor: string | null;
  matching: { orders: number; revenue: number };
}

function parsePage(value: unknown): OrderPage | null {
  if (!isObject(value) || !Array.isArray(value.orders) || !isObject(value.matching)) return null;
  const orders = value.orders.filter(
    (o): o is OrderRow =>
      isObject(o) && isString(o.orderNo) && isString(o.orderDate) && isNumber(o.customerId) && isString(o.customer) && isNumber(o.total),
  );
  const { orders: count, revenue } = value.matching;
  if (!isNumber(count) || !isNumber(revenue)) return null;
  return { orders, nextCursor: isString(value.nextCursor) ? value.nextCursor : null, matching: { orders: count, revenue } };
}

// Only the filters list_orders accepts are passed back; cursor and limit are set here.
const FILTER_KEYS = ["from", "to", "customer_id", "sku"] as const;

export function OrdersTable() {
  const { app, isConnected, connectError, data, input, problem, setProblem } = useToolData("OrdersTable", parsePage);
  // Rows from "Load more" pages, appended under the first page the host pushed.
  const [extra, setExtra] = useState<OrderRow[]>([]);
  const [cursor, setCursor] = useState<string | null | undefined>(undefined);
  const [loading, setLoading] = useState(false);

  // A fresh result from the host (a new question) starts the list again.
  const [seen, setSeen] = useState<OrderPage | null>(null);
  if (data !== seen) {
    setSeen(data);
    setExtra([]);
    setCursor(undefined);
  }

  const next = cursor === undefined ? data?.nextCursor ?? null : cursor;

  const loadMore = useCallback(async () => {
    if (!app || !next) return;
    setLoading(true);
    try {
      const args: Record<string, unknown> = { cursor: next, limit: 20 };
      for (const key of FILTER_KEYS) if (input?.[key] !== undefined) args[key] = input[key];
      const result = await callTool(app, "list_orders", args);
      const page = result.isError ? null : parsePage(result.structuredContent);
      if (!page) {
        setProblem(resultText(result) || "Could not load more orders.");
        return;
      }
      setExtra((rows) => [...rows, ...page.orders]);
      setCursor(page.nextCursor);
    } catch (error) {
      setProblem(`Could not load more orders: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setLoading(false);
    }
  }, [app, next, input, setProblem]);

  if (!data) return <Waiting connected={isConnected} error={connectError} problem={problem} />;

  const rows = [...data.orders, ...extra];
  return (
    <Shell
      title="Orders"
      subtitle={`${formatNumber(data.matching.orders)} matching orders, ${formatPKR(data.matching.revenue)} in total. Showing ${rows.length}, newest first.`}
    >
      {problem ? <p className="error" role="alert">{problem}</p> : null}
      {rows.length === 0 ? (
        <p className="notice">No orders match these filters.</p>
      ) : (
        <div className="scroll">
          <table>
            <caption className="sr-only">Orders, newest first</caption>
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Date</th>
                <th scope="col">Customer</th>
                <th scope="col">City</th>
                <th scope="col" className="num">Lines</th>
                <th scope="col" className="num">Units</th>
                <th scope="col" className="num">Total (PKR)</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((o) => (
                <tr key={o.orderNo}>
                  <td>{o.orderNo}</td>
                  <td>{o.orderDate}</td>
                  {/* Customer names are company data typed by people: React renders them as text, never HTML. */}
                  <td>
                    {o.customer} <span className="muted">#{o.customerId}</span>
                  </td>
                  <td>{o.city}</td>
                  <td className="num">{o.lines}</td>
                  <td className="num">{o.units}</td>
                  <td className="num">{formatNumber(o.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="row">
        {next ? (
          <button type="button" onClick={loadMore} disabled={loading || !app}>
            {loading ? "Loading…" : "Load more"}
          </button>
        ) : (
          <span className="muted">That is every matching order.</span>
        )}
      </div>
    </Shell>
  );
}

