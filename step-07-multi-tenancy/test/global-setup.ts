import pg from "pg";
import { migrate, readMigrations } from "../scripts/lib/migrations.ts";
import { TEST_DB_PREFIX, testDatabase } from "./neon-test-db.ts";

/**
 * Runs once per test run, in Node, before any test file:
 *   1. creates this run's empty databases on the step-07-dev branch,
 *   2. applies every Neon migration to them, exactly as `npm run neon:migrate` does.
 * The function it returns runs after the last test and drops the database.
 *
 * Only databases created by this run and named step07_test_* are dropped. Old
 * databases from another run are never touched, even if they look abandoned.
 */

const SAFE_NAME = new RegExp(`^${TEST_DB_PREFIX}[a-z0-9_]+$`);

async function withAdmin<T>(adminUrl: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: adminUrl });
  client.on("error", (error) => console.error(`[test-db] connection error: ${error.message}`));
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/**
 * Drops only a database recorded as created by this run. Never force-disconnect
 * another process; if a connection remains open, leave the database for manual review.
 */
async function dropTestDatabase(admin: pg.Client, name: string): Promise<boolean> {
  if (!SAFE_NAME.test(name)) throw new Error(`Refusing to drop ${name}`);
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
    return true;
  } catch (error) {
    console.warn(`[test-db] could not drop ${name}; inspect its connections before cleanup: ${(error as Error).message}`);
    return false;
  }
}

export default async function setup() {
  const db = testDatabase();
  if (!SAFE_NAME.test(db.name) || !SAFE_NAME.test(db.entName)) {
    throw new Error(`Refusing to use test database names ${db.name} and ${db.entName}`);
  }

  const created = new Set<string>();
  const drop = async () => {
    if (created.size === 0) return;
    await withAdmin(db.adminUrl, async (admin) => {
      for (const name of created) {
        if (await dropTestDatabase(admin, name)) console.log(`[test-db] dropped ${name}`);
      }
    });
  };

  try {
    await withAdmin(db.adminUrl, async (admin) => {
      for (const name of [db.name, db.entName]) {
        const existing = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
        if (existing.rowCount) throw new Error(`Refusing to reuse existing database ${name}`);
        await admin.query(`CREATE DATABASE "${name}"`);
        created.add(name);
        console.log(`[test-db] created ${name}`);
      }
    });
  } catch (error) {
    await drop();
    throw error;
  }

  const client = new pg.Client({ connectionString: db.url });
  client.on("error", (error) => console.error(`[test-db] connection error: ${error.message}`));
  try {
    await client.connect();
    const result = await migrate(client, await readMigrations());
    console.log(`[test-db] created ${db.name} and applied ${result.applied.join(", ")}`);
    // The Worker under test logs in as the connector role: prove it can, before any test.
    const app = new pg.Client({ connectionString: db.appUrl });
    await app.connect();
    const { rows } = await app.query<{ who: string }>("SELECT current_user AS who");
    await app.end();
    if (rows[0]?.who !== "stockroom_app") throw new Error("the connector string does not log in as stockroom_app");
    // The dedicated (enterprise) stand-in gets the very same migrations.
    const ent = new pg.Client({ connectionString: db.entUrl });
    await ent.connect();
    try {
      await migrate(ent, await readMigrations());
    } finally {
      await ent.end();
    }
    console.log(`[test-db] created ${db.entName} with the same migrations`);
  } catch (error) {
    // A failed migration must not leave the run's database behind.
    await client.end().catch(() => {});
    await drop();
    throw error;
  }
  await client.end();

  return drop;
}
