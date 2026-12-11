/**
 * An independent reference: the answers to the business questions computed in
 * plain TypeScript from the RAW flat spreadsheet rows, without any of the
 * migrations' or tools' SQL. If the normalization or a query were wrong, the
 * two would disagree.
 *
 * It applies the same cleaning rules the design documents (split multi-value
 * cells, one spelling per product, a customer's city from their latest order)
 * but implements them separately. Money is counted in paisa (integers), so no
 * floating-point rounding creeps in.
 */

export interface FlatRow {
  order_no: string;
  order_date: string;
  customer_name: string;
  customer_email: string;
  customer_city: string;
  product_name: string;
  category: string;
  quantity: string;
  unit_price: string;
}

interface Line {
  orderNo: string;
  date: string;
  month: string;
  email: string;
  name: string;
  city: string;
  product: string;
  category: string;
  qty: number;
  pricePaisa: number;
}

export const CANONICAL: Record<string, string> = { "Basmati Rice 5 kg": "Basmati Rice 5kg" };

const paisa = (price: string) => Math.round(Number(price.trim()) * 100);
export const rupees = (p: number) => Math.round(p) / 100;

export function linesFrom(rows: FlatRow[]): Line[] {
  const lines: Line[] = [];
  for (const r of rows) {
    const names = r.product_name.split(",");
    const categories = r.category.split(",");
    const qtys = r.quantity.split(",");
    const prices = r.unit_price.split(",");
    names.forEach((raw, idx) => {
      const name = raw.trim();
      lines.push({
        orderNo: r.order_no,
        date: r.order_date,
        month: r.order_date.slice(0, 7),
        email: r.customer_email.trim().toLowerCase(),
        name: r.customer_name.trim(),
        city: r.customer_city.trim(),
        product: CANONICAL[name] ?? name,
        category: categories[idx]!.trim(),
        qty: Number.parseInt(qtys[idx]!.trim(), 10),
        pricePaisa: paisa(prices[idx]!),
      });
    });
  }
  return lines;
}

/** Each customer's name and city from their latest order (date, then order number). */
export function currentCustomers(lines: Line[]): Map<string, { name: string; city: string }> {
  const latest = new Map<string, Line>();
  for (const l of lines) {
    const seen = latest.get(l.email);
    if (!seen || l.date > seen.date || (l.date === seen.date && l.orderNo > seen.orderNo)) latest.set(l.email, l);
  }
  return new Map([...latest].map(([email, l]) => [email, { name: l.name, city: l.city }]));
}

/** Each product's list price: the price on its latest sale. */
export function listPrices(lines: Line[]): Map<string, number> {
  const latest = new Map<string, Line>();
  for (const l of lines) {
    const seen = latest.get(l.product);
    if (!seen || l.date > seen.date || (l.date === seen.date && l.orderNo > seen.orderNo)) latest.set(l.product, l);
  }
  return new Map([...latest].map(([product, l]) => [product, l.pricePaisa]));
}

export const inWindow = (l: Line, from?: string, to?: string) => (!from || l.date >= from) && (!to || l.date <= to);

function group<K>(lines: Line[], key: (l: Line) => K): Map<K, Line[]> {
  const map = new Map<K, Line[]>();
  for (const l of lines) map.set(key(l), [...(map.get(key(l)) ?? []), l]);
  return map;
}

const revenue = (ls: Line[]) => ls.reduce((sum, l) => sum + l.qty * l.pricePaisa, 0);
const units = (ls: Line[]) => ls.reduce((sum, l) => sum + l.qty, 0);
const orderCount = (ls: Line[]) => new Set(ls.map((l) => l.orderNo)).size;

export function monthlyRevenue(lines: Line[]) {
  return [...group(lines, (l) => l.month)]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([month, ls]) => ({ month, orders: orderCount(ls), revenue: rupees(revenue(ls)) }));
}

export function topProducts(lines: Line[]) {
  return [...group(lines, (l) => l.product)]
    .map(([product, ls]) => ({ product, category: ls[0]!.category, units: units(ls), revenue: rupees(revenue(ls)) }))
    .sort((a, b) => b.revenue - a.revenue);
}

export function bestCustomers(lines: Line[]) {
  const current = currentCustomers(lines);
  return [...group(lines, (l) => l.email)]
    .map(([email, ls]) => ({ customer: current.get(email)!.name, city: current.get(email)!.city, orders: orderCount(ls), revenue: rupees(revenue(ls)) }))
    .sort((a, b) => b.revenue - a.revenue);
}

export function revenueByCategory(lines: Line[]) {
  return [...group(lines, (l) => l.category)]
    .map(([category, ls]) => ({ category, products_sold: new Set(ls.map((l) => l.product)).size, units: units(ls), revenue: rupees(revenue(ls)) }))
    .sort((a, b) => b.revenue - a.revenue);
}

export function revenueByCity(lines: Line[], allLines: Line[] = lines) {
  const current = currentCustomers(allLines);
  return [...group(lines, (l) => current.get(l.email)!.city)]
    .map(([city, ls]) => ({ city, customers: new Set(ls.map((l) => l.email)).size, orders: orderCount(ls), revenue: rupees(revenue(ls)) }))
    .sort((a, b) => b.revenue - a.revenue);
}

export function averageOrderValue(lines: Line[]) {
  const totals = [...group(lines, (l) => l.orderNo)].map(([, ls]) => ({ month: ls[0]!.month, total: revenue(ls) }));
  const stats = (ts: { total: number }[]) => ({
    orders: ts.length,
    average_order_value: rupees(Math.round(ts.reduce((s, t) => s + t.total, 0) / ts.length)),
    smallest_order: rupees(Math.min(...ts.map((t) => t.total))),
    largest_order: rupees(Math.max(...ts.map((t) => t.total))),
  });
  const months = [...group(lines, (l) => l.month).keys()].sort();
  return [
    ...months.map((month) => ({ month, ...stats(totals.filter((t) => t.month === month)) })),
    { month: "all", ...stats(totals) },
  ];
}

export function repeatCustomers(lines: Line[], allLines: Line[] = lines) {
  const current = currentCustomers(allLines);
  return [...group(lines, (l) => l.email)]
    .filter(([, ls]) => orderCount(ls) >= 2)
    .map(([email, ls]) => ({
      customer: current.get(email)!.name,
      orders: orderCount(ls),
      first_order: ls.map((l) => l.date).sort()[0]!,
      last_order: ls.map((l) => l.date).sort().at(-1)!,
      revenue: rupees(revenue(ls)),
    }))
    .sort((a, b) => b.orders - a.orders || b.revenue - a.revenue);
}

/** Customers with an order before `from` and none from `from` to `to`. */
export function inactiveCustomers(lines: Line[], from: string, to: string) {
  const current = currentCustomers(lines);
  return [...group(lines, (l) => l.email)]
    .filter(([, ls]) => ls.some((l) => l.date < from) && !ls.some((l) => l.date >= from && l.date <= to))
    .map(([email, ls]) => {
      const before = ls.filter((l) => l.date < from);
      return {
        customer: current.get(email)!.name,
        last_order: before.map((l) => l.date).sort().at(-1)!,
        lifetime_orders: orderCount(before),
        lifetime_revenue: rupees(revenue(before)),
      };
    });
}

/** Products from the spreadsheet that were sold at a price other than their list price. */
export function priceChanges(lines: Line[]) {
  const prices = listPrices(lines);
  return [...group(lines, (l) => l.product)]
    .map(([product, ls]) => {
      const list = prices.get(product)!;
      const other = ls.filter((l) => l.pricePaisa !== list);
      return {
        product,
        list_price: rupees(list),
        lowest_sale_price: rupees(Math.min(...ls.map((l) => l.pricePaisa))),
        highest_sale_price: rupees(Math.max(...ls.map((l) => l.pricePaisa))),
        lines_at_other_prices: other.length,
        last_sale_at_other_price: other.map((l) => l.date).sort().at(-1) ?? null,
      };
    })
    .filter((p) => p.lines_at_other_prices > 0);
}
