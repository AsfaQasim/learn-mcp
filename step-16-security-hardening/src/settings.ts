import { z } from "zod";
import { tenantKey, type TenantContext, type TenantData } from "./tenant";

/**
 * Per-company settings: each company's own rules without per-company code (lesson 19.11).
 *
 * Neon (company_settings, row-level security) is the source of truth, in the company's own
 * database (shared or dedicated, through the tenant router). Workers KV caches them under
 * org:<orgId>:settings for a few minutes; an update deletes the cache entry at once, so the
 * company's next read sees the new values. The key always starts with the company, so two
 * companies can never share an entry.
 */

export const CURRENCIES = ["PKR", "USD", "AED", "SAR", "GBP", "EUR"] as const;
const CACHE_TTL_SECONDS = 300;

export const SettingsSchema = z.object({
  currency: z.enum(CURRENCIES).describe("The currency the company reports in."),
  fiscalYearStartMonth: z.number().int().min(1).max(12).describe("The month the company's fiscal year starts (1 = January, 7 = July)."),
  salesThreshold: z.number().min(0).describe("An order total at or above this is a large order the company wants to watch."),
  monthlySalesThreshold: z
    .number()
    .positive()
    .nullable()
    .describe("When a month's sales reach this total, subscribers get the event sales.threshold_reached. null: off."),
  updatedAt: z.string().nullable().describe("When an admin last changed them; null while the company uses the defaults."),
});
export type Settings = z.infer<typeof SettingsSchema>;

export const DEFAULT_SETTINGS: Settings = { currency: "PKR", fiscalYearStartMonth: 7, salesThreshold: 0, monthlySalesThreshold: null, updatedAt: null };

export interface SettingsResult {
  settings: Settings;
  /** Where the company's data lives, so a user can confirm the routing (shared or dedicated). */
  tier: TenantContext["tier"];
  /** The database that answered (current_database()), or the cached name. */
  database: string;
  source: "cache" | "database";
}

export const SETTINGS_SELECT_SQL = `
  SELECT currency, fiscal_year_start_month, sales_threshold::float8 AS sales_threshold,
         monthly_sales_threshold::float8 AS monthly_sales_threshold,
         to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at,
         current_database() AS database
  FROM company_settings WHERE org_id = $1`;

// Missing fields keep their current value (COALESCE): an update changes only what it names.
// The monthly threshold can also be turned off: 0 is stored as NULL (no event).
const UPSERT_SQL = `
  INSERT INTO company_settings AS s (org_id, currency, fiscal_year_start_month, sales_threshold, monthly_sales_threshold, updated_at, updated_by)
  VALUES ($1, coalesce($2, 'PKR'), coalesce($3, 7), coalesce($4, 0), nullif($6::numeric, 0), now(), $5)
  ON CONFLICT (org_id) DO UPDATE SET
    currency                = coalesce($2, s.currency),
    fiscal_year_start_month = coalesce($3, s.fiscal_year_start_month),
    sales_threshold         = coalesce($4, s.sales_threshold),
    monthly_sales_threshold = CASE WHEN $6::numeric IS NULL THEN s.monthly_sales_threshold ELSE nullif($6::numeric, 0) END,
    updated_at              = now(),
    updated_by              = $5
  WHERE s.org_id = $1
  RETURNING currency, fiscal_year_start_month, sales_threshold::float8 AS sales_threshold,
            monthly_sales_threshold::float8 AS monthly_sales_threshold,
            to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at,
            current_database() AS database`;

interface Row {
  currency: Settings["currency"];
  fiscal_year_start_month: number;
  sales_threshold: number;
  monthly_sales_threshold: number | null;
  updated_at: string;
  database: string;
}

const fromRow = (r: Row): Settings => ({
  currency: r.currency,
  fiscalYearStartMonth: r.fiscal_year_start_month,
  salesThreshold: r.sales_threshold,
  monthlySalesThreshold: r.monthly_sales_threshold,
  updatedAt: r.updated_at,
});

const CachedSchema = z.object({ settings: SettingsSchema, database: z.string() });

export async function getSettings(data: TenantData, kv: KVNamespace, ctx: TenantContext): Promise<SettingsResult> {
  const key = tenantKey(ctx, "settings");
  const cached = CachedSchema.safeParse(await kv.get(key, "json"));
  if (cached.success) return { ...cached.data, tier: ctx.tier, source: "cache" };

  const { settings, database } = await data.run("get_company_settings", "read", async (query) => {
    const [row] = await query<Row>(SETTINGS_SELECT_SQL, [ctx.orgId]);
    if (row) return { settings: fromRow(row), database: row.database };
    const [db] = await query<{ database: string }>("SELECT current_database() AS database");
    return { settings: DEFAULT_SETTINGS, database: db?.database ?? "unknown" };
  });
  await kv.put(key, JSON.stringify({ settings, database }), { expirationTtl: CACHE_TTL_SECONDS });
  return { settings, database, tier: ctx.tier, source: "database" };
}

export interface SettingsPatch {
  currency?: Settings["currency"];
  fiscalYearStartMonth?: number;
  salesThreshold?: number;
  /** 0 turns the monthly event off. */
  monthlySalesThreshold?: number;
}

export async function updateSettings(data: TenantData, kv: KVNamespace, ctx: TenantContext, patch: SettingsPatch): Promise<SettingsResult> {
  const row = await data.run("update_company_settings", "write", async (query) => {
    const [r] = await query<Row>(UPSERT_SQL, [
      ctx.orgId,
      patch.currency ?? null,
      patch.fiscalYearStartMonth ?? null,
      patch.salesThreshold ?? null,
      ctx.userId,
      patch.monthlySalesThreshold ?? null,
    ]);
    if (!r) throw new Error("settings upsert returned no row");
    return r;
  });
  // Clear the cache only after the write committed: the next read fetches the new values.
  await kv.delete(tenantKey(ctx, "settings"));
  return { settings: fromRow(row), database: row.database, tier: ctx.tier, source: "database" };
}
