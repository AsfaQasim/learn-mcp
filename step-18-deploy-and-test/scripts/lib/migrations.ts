import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { Client } from "pg";

/**
 * A small migration runner for the Neon business database (Node only).
 *
 * Every file in db/migrations/ is named NNNN_description.sql. Each one runs
 * once, in order, inside its own transaction, and is recorded in
 * public.schema_migrations with a checksum. If a file that already ran is
 * edited later, the runner stops instead of letting databases drift apart:
 * a change to the schema is always a NEW numbered file (book lesson 19.6).
 */

const FILE_PATTERN = /^(\d{4})_[a-z0-9_]+\.sql$/;

export interface MigrationFile {
  version: string;
  name: string;
  sql: string;
  checksum: string;
}

/** db/migrations/, found from this file (Node only; the tests receive the files as a binding instead). */
export const migrationsDir = () => path.join(import.meta.dirname, "..", "..", "db", "migrations");

/** Reads db/migrations/ in order. Line endings are normalised, so a Windows checkout gives the same checksum. */
export async function readMigrations(dir = migrationsDir()): Promise<MigrationFile[]> {
  const names = (await readdir(dir)).filter((n) => n.endsWith(".sql")).sort();
  const files: MigrationFile[] = [];
  for (const name of names) {
    const match = FILE_PATTERN.exec(name);
    if (!match) throw new Error(`Migration file name must look like 0001_description.sql: ${name}`);
    const sql = (await readFile(path.join(dir, name), "utf8")).replace(/\r\n/g, "\n");
    files.push({ version: match[1]!, name, sql, checksum: createHash("sha256").update(sql).digest("hex") });
  }
  const versions = files.map((f) => f.version);
  if (new Set(versions).size !== versions.length) throw new Error("Two migration files share a number.");
  return files;
}

export interface MigrateResult {
  applied: string[];
  skipped: string[];
}

// Any fixed number: the advisory lock stops two runs migrating the same database at once.
const LOCK_ID = 5_052_026;

/** Applies every pending migration in order. Throws, changing nothing more, on the first failure. */
export async function migrate(client: Client, files: MigrationFile[], log: (line: string) => void = () => {}): Promise<MigrateResult> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS public.schema_migrations (
      version    text        PRIMARY KEY,
      name       text        NOT NULL,
      checksum   text        NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
  await client.query("SELECT pg_advisory_lock($1)", [LOCK_ID]);
  try {
    const { rows } = await client.query<{ version: string; checksum: string }>(
      "SELECT version, checksum FROM public.schema_migrations",
    );
    const done = new Map(rows.map((r) => [r.version, r.checksum]));
    const result: MigrateResult = { applied: [], skipped: [] };

    for (const file of files) {
      const recorded = done.get(file.version);
      if (recorded !== undefined) {
        if (recorded !== file.checksum) {
          throw new Error(
            `${file.name} was changed after it ran on this database. Never edit an applied migration: add a new numbered file instead.`,
          );
        }
        result.skipped.push(file.name);
        continue;
      }
      log(`applying ${file.name}`);
      await client.query("BEGIN");
      try {
        await client.query(file.sql);
        await client.query("INSERT INTO public.schema_migrations (version, name, checksum) VALUES ($1, $2, $3)", [
          file.version,
          file.name,
          file.checksum,
        ]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`${file.name} failed and was rolled back: ${(error as Error).message}`);
      }
      result.applied.push(file.name);
    }
    return result;
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_ID]);
  }
}
