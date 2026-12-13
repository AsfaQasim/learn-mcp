import type { Query } from "./db";

/**
 * describe_schema: the tables, columns and keys of the sales database, read
 * live from Postgres's own catalog, so the answer always matches the database
 * (unlike the migration files, which the model cannot see anyway).
 *
 * The result is shaped for a model: each table's purpose, columns, primary key,
 * unique keys and foreign keys. No sample rows and no indexes, so it stays small
 * as the schema grows. The schema is the same for every company, so this reads
 * no company data at all.
 */

/** The normalized (3NF) tables, in the order a person would explain them. */
export const NORMALIZED_TABLES = ["categories", "customers", "products", "orders", "order_items"] as const;

const PURPOSE: Record<string, string> = {
  categories: "Product categories, one row each, so a category name is stored once.",
  customers: "Customers, one row each, with their current name, email and city.",
  products: "The catalog: one row per product, with its SKU, category and today's list price.",
  orders: "One row per order: which customer ordered and when.",
  order_items:
    "One row per product in an order: quantity and unit_price, the price paid at the time of sale (kept on purpose, so old sales keep their price when the catalog changes).",
  "staging.flat_sales":
    "The original flat spreadsheet import, kept for comparison only: one row per order line, repeating customer and product details, sometimes with several products in one cell.",
};

export interface ColumnInfo {
  name: string;
  type: string;
  nullable: boolean;
}

export interface ForeignKeyInfo {
  columns: string[];
  references: { table: string; columns: string[] };
}

export interface TableInfo {
  table: string;
  design: "normalized (3NF)" | "flat import";
  purpose: string;
  columns: ColumnInfo[];
  primaryKey: string[];
  uniqueKeys: string[][];
  foreignKeys: ForeignKeyInfo[];
}

export interface SchemaInfo {
  tables: TableInfo[];
  tenancy: string;
}

interface ColumnRow {
  schema: string;
  table: string;
  column: string;
  type: string;
  nullable: boolean;
}

interface ConstraintRow {
  schema: string;
  table: string;
  kind: "p" | "u" | "f";
  columns: string[];
  ref_table: string | null;
  ref_columns: string[] | null;
}

const qualified = (schema: string, table: string) => (schema === "public" ? table : `${schema}.${table}`);

export async function describeSchema(query: Query): Promise<SchemaInfo> {
  const tables = [...NORMALIZED_TABLES];

  const columns = await query<ColumnRow>(
    `SELECT c.table_schema AS schema, c.table_name AS table, c.column_name AS column,
            c.data_type AS type, (c.is_nullable = 'YES') AS nullable
     FROM information_schema.columns c
     WHERE (c.table_schema = 'public' AND c.table_name = ANY($1::text[]))
        OR (c.table_schema = 'staging' AND c.table_name = 'flat_sales')
     ORDER BY c.table_schema, c.table_name, c.ordinal_position`,
    [tables],
  );

  // pg_constraint lists keys with column numbers; the subqueries turn them
  // into column names, in key order.
  const constraints = await query<ConstraintRow>(
    `SELECT n.nspname AS schema, t.relname AS table, con.contype AS kind,
            ARRAY(SELECT a.attname::text
                    FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
                    JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
                   ORDER BY k.ord) AS columns,
            rt.relname::text AS ref_table,
            CASE WHEN con.contype = 'f' THEN
              ARRAY(SELECT a.attname::text
                      FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
                      JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum
                     ORDER BY k.ord)
            END AS ref_columns
     FROM pg_constraint con
     JOIN pg_class t     ON t.oid = con.conrelid
     JOIN pg_namespace n ON n.oid = t.relnamespace
     LEFT JOIN pg_class rt ON rt.oid = con.confrelid
     WHERE con.contype IN ('p', 'u', 'f')
       AND ((n.nspname = 'public' AND t.relname = ANY($1::text[]))
         OR (n.nspname = 'staging' AND t.relname = 'flat_sales'))
     ORDER BY n.nspname, t.relname, con.contype, con.conname`,
    [tables],
  );

  const order = [...tables, "staging.flat_sales"];
  const byTable = new Map<string, TableInfo>();
  for (const name of order) {
    byTable.set(name, {
      table: name,
      design: name.startsWith("staging.") ? "flat import" : "normalized (3NF)",
      purpose: PURPOSE[name] ?? "",
      columns: [],
      primaryKey: [],
      uniqueKeys: [],
      foreignKeys: [],
    });
  }

  for (const c of columns) {
    byTable.get(qualified(c.schema, c.table))?.columns.push({ name: c.column, type: c.type, nullable: c.nullable });
  }
  for (const k of constraints) {
    const info = byTable.get(qualified(k.schema, k.table));
    if (!info) continue;
    if (k.kind === "p") info.primaryKey = k.columns;
    if (k.kind === "u") info.uniqueKeys.push(k.columns);
    if (k.kind === "f" && k.ref_table) {
      info.foreignKeys.push({ columns: k.columns, references: { table: k.ref_table, columns: k.ref_columns ?? [] } });
    }
  }

  return {
    // A table with no columns does not exist yet (migrations not applied): leave it out.
    tables: order.map((name) => byTable.get(name)!).filter((t) => t.columns.length > 0),
    tenancy:
      "Every table has org_id (the company). org_id is part of every primary key and every foreign key, so a row can only point at a row of the same company, and every tool reads only the signed-in user's company.",
  };
}
