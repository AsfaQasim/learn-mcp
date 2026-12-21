/** OrderCard: the widget for show_purchase_order, and what the reorder form shows after sending. */
import { formatMoney, formatNumber, isNumber, isObject, isString, Shell, useToolData, Waiting } from "./shared";
import { DataTable, type Row } from "./ui";

export interface OrderData {
  orderNo: string;
  supplier: string;
  status: keyof typeof STATUS;
  note: string;
  currency: string;
  total: number;
  expected: string | null;
  lines: Row[];
}

const STATUS = {
  awaiting_approval: "Waiting for a manager's approval",
  approved: "Approved, on its way",
  received: "Received",
  cancelled: "Cancelled",
} as const;

export function parseOrder(v: unknown): OrderData | null {
  if (!isObject(v) || !isString(v.orderNo) || !isString(v.supplier) || !isString(v.currency) || !isNumber(v.total) || !Array.isArray(v.lines)) return null;
  if (!isString(v.status) || !(v.status in STATUS)) return null;
  return {
    orderNo: v.orderNo,
    supplier: v.supplier,
    status: v.status as OrderData["status"],
    note: isString(v.note) ? v.note : "",
    currency: v.currency,
    total: v.total,
    expected: isString(v.expected) ? v.expected : null,
    lines: v.lines.filter(isObject),
  };
}

const COLUMNS = [
  { key: "product", label: "Product", numeric: false },
  { key: "sku", label: "SKU", numeric: false },
  { key: "quantity", label: "Units", numeric: true },
  { key: "unitCost", label: "Cost", numeric: true },
  { key: "lineTotal", label: "Total", numeric: true },
];

export function Order({ order: o }: { order: OrderData }) {
  return (
    <>
      <p role="status" className={o.status === "received" ? "success" : undefined}>
        {STATUS[o.status]}
        {o.expected ? `, expected ${o.expected}` : ""}
      </p>
      <DataTable bare title={`Products of ${o.orderNo}`} columns={COLUMNS} rows={o.lines} />
      <p>
        <strong>{formatMoney(o.total, o.currency)}</strong> for {formatNumber(o.lines.length)} {o.lines.length === 1 ? "product" : "products"}
      </p>
      {o.note ? <p className="notice">Note: {o.note}</p> : null}
      {/* No button: approving commits the company, so the server asks the person for it in the chat. */}
      {o.status === "awaiting_approval" ? <p className="muted">A manager can approve or cancel it in the chat.</p> : null}
    </>
  );
}

export function OrderCard() {
  const { isConnected, connectError, data, problem } = useToolData("OrderCard", parseOrder);
  if (!data) return <Waiting connected={isConnected} error={connectError} problem={problem} />;
  return (
    <Shell title={data.orderNo} subtitle={data.supplier}>
      <Order order={data} />
    </Shell>
  );
}
