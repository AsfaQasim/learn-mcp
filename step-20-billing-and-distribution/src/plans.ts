import type { Query } from "./db";
import { REPORT_MAX_YEARS } from "./reports";
import { billingData, type TenantContext, type TenantEnv } from "./tenant";

/**
 * Plans (step 20): what each one allows, and what each piece of work costs.
 *
 * The price list is the `plans` table in Neon, and a company's plan is its row in company_plans
 * (no row: Free). Only Stripe's webhook changes that row (src/billing.ts).
 *
 * Usage is counted in units, because the calls do not cost the same: reading a page of orders is
 * one short query, and a report reads every order of every month it covers.
 */

export interface Plan {
  id: string;
  name: string;
  priceUsd: number;
  monthlyUnits: number;
  /** The longest period of one sales report, in months. */
  reportMonthsMax: number;
  /** The most orders in one import. */
  importRowsMax: number;
}
export interface CompanyPlan extends Plan {
  customerId: string | null;
  subscriptionId: string | null;
}

interface PlanRow {
  plan_id: string;
  name: string;
  price_usd: number;
  monthly_units: number;
  report_months_max: number;
  import_rows_max: number;
}
const planOf = (r: PlanRow): Plan => ({
  id: r.plan_id,
  name: r.name,
  priceUsd: r.price_usd,
  monthlyUnits: r.monthly_units,
  reportMonthsMax: r.report_months_max,
  importRowsMax: r.import_rows_max,
});

const COMPANY_PLAN_SQL = "SELECT plan_id, customer_id, subscription_id FROM company_plans WHERE org_id = $1";
const PLANS_SQL = `
  SELECT plan_id, name, price_usd::float8 AS price_usd, monthly_units, report_months_max, import_rows_max
  FROM plans ORDER BY position`;

/** Every plan, cheapest first. */
export async function listPlans(query: Query): Promise<Plan[]> {
  return (await query<PlanRow>(PLANS_SQL)).map(planOf);
}

export async function readCompanyPlan(query: Query, orgId: string): Promise<CompanyPlan> {
  const [own] = await query<{ plan_id: string; customer_id: string | null; subscription_id: string | null }>(COMPANY_PLAN_SQL, [orgId]);
  const plan = (await listPlans(query)).find((p) => p.id === (own?.plan_id ?? "free"));
  if (!plan) throw new Error("the price list is empty");
  return { ...plan, customerId: own?.customer_id ?? null, subscriptionId: own?.subscription_id ?? null };
}

/** The company's plan right now. Requests ask on every call, and background work asks again. */
export const companyPlan = (env: Pick<TenantEnv, "HYPERDRIVE">, ctx: Pick<TenantContext, "orgId">): Promise<CompanyPlan> =>
  billingData(env, ctx).run("company_plan", "read", (query) => readCompanyPlan(query, ctx.orgId));

// ------------------------------------------------------------------- the costs

/** An action that takes at least this share of a month's units is confirmed first. */
export const LARGE_SHARE = 0.2;
const UNITS_PER_REPORT_MONTH = 5;
const IMPORT_ROWS_PER_UNIT = 10;

/** How many months a period lasts, started ones included: 1 for a day, 12 for a year. */
export function monthsIn(from: string, to: string): number {
  const at = (d: string) => Number(d.slice(0, 4)) * 12 + Number(d.slice(5, 7));
  return Math.max(1, at(to) - at(from) + (to.slice(8) >= from.slice(8) ? 1 : 0));
}
const rowsIn = (csv: unknown) => Math.max(1, String(csv).trim().split(/\r?\n/).length - 1);

type Args = Record<string, unknown>;
/** start_sales_report takes a year, generate_sales_report two dates. */
const periodOf = (args: Args) => (args.year === undefined ? { from: String(args.from), to: String(args.to) } : { from: `${args.year}-01-01`, to: `${args.year}-12-31` });
const reportUnits = (args: Args) => {
  const { from, to } = periodOf(args);
  return monthsIn(from, to) * UNITS_PER_REPORT_MONTH;
};

const UNITS: Record<string, (args: Args) => number> = {
  // Never counted: a company that is out of units must still see why, and be able to change it.
  get_my_plan: () => 0,
  upgrade_plan: () => 0,
  start_sales_report: reportUnits,
  generate_sales_report: reportUnits,
  bulk_import_orders: ({ csv }) => Math.ceil(rowsIn(csv) / IMPORT_ROWS_PER_UNIT),
};

/** What a call costs. Every tool that is not in the table costs one unit. */
export const unitsFor = (tool: string, args: Args): number => UNITS[tool]?.(args) ?? 1;
/** Tools that may need a "yes" because of their cost, so their input has a confirmation_token. */
export const canBeLarge = (tool: string): boolean => UNITS[tool] === reportUnits;

// --------------------------------------------------------- what a plan covers

/** Null when the plan covers this report, else the reason in words for the user. */
export function reportNotCovered(plan: Plan, period: { from: string; to: string }): string | null {
  const months = monthsIn(period.from, period.to);
  // No plan covers it. The tool says so itself, and an upgrade would not help.
  if (months > REPORT_MAX_YEARS * 12) return null;
  return months <= plan.reportMonthsMax ? null : `The ${plan.name} plan covers reports of up to ${plan.reportMonthsMax} months, and this one covers ${months}.`;
}
export const importNotCovered = (plan: Plan, rows: number): string | null =>
  rows <= plan.importRowsMax ? null : `The ${plan.name} plan covers imports of up to ${plan.importRowsMax} orders, and this one has ${rows}.`;

export function callNotCovered(plan: Plan, tool: string, args: Args): string | null {
  if (canBeLarge(tool)) return reportNotCovered(plan, periodOf(args));
  if (tool === "bulk_import_orders") return importNotCovered(plan, rowsIn(args.csv));
  return null;
}
