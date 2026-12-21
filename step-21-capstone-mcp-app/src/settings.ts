import { z } from "zod";
import type { Query } from "./db";

/** Each company's own settings: the same code for everyone, and no company's name in it. */

export const CURRENCIES = ["PKR", "USD", "AED", "SAR", "GBP", "EUR"] as const;
export const SettingsSchema = z.object({
  currency: z.enum(CURRENCIES).describe("The currency of all costs and totals. Changing it converts nothing."),
  orderLimit: z.number().min(0).describe("The most that one purchase order may be worth. 0: no limit."),
  updatedAt: z.string().nullable().describe("null while the company uses the defaults."),
});
export type Settings = z.infer<typeof SettingsSchema>;

const COLUMNS = `currency, order_limit::float8 AS "orderLimit", to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "updatedAt"`;

export async function getSettings(query: Query, orgId: string): Promise<Settings> {
  const [row] = await query<Settings>(`SELECT ${COLUMNS} FROM company_settings WHERE org_id = $1`, [orgId]);
  return row ?? { currency: "PKR", orderLimit: 0, updatedAt: null };
}

/** Changes what is named and keeps the rest. */
export async function updateSettings(query: Query, orgId: string, userId: string, patch: { currency?: Settings["currency"]; orderLimit?: number }): Promise<Settings> {
  const [row] = await query<Settings>(
    `INSERT INTO company_settings AS s (org_id, currency, order_limit, updated_at, updated_by)
     VALUES ($1, coalesce($2::text, 'PKR'), coalesce($3::numeric, 0), now(), $4)
     ON CONFLICT (org_id) DO UPDATE SET currency = coalesce($2::text, s.currency), order_limit = coalesce($3::numeric, s.order_limit), updated_at = now(), updated_by = $4
     WHERE s.org_id = $1 RETURNING ${COLUMNS}`,
    [orgId, patch.currency ?? null, patch.orderLimit ?? null, userId],
  );
  return row!;
}
