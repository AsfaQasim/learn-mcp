import pg from "pg";
import { migrate, readMigrations } from "../scripts/lib/migrations.ts";
import { TEST_DB_PREFIX, testDatabase } from "./neon-test-db.ts";

/**
 * Runs once per test run, in Node, before any test file:
 *   1. drops test databases left behind by runs that crashed (older than an hour),
 *   2. creates this run's empty database on the step-07-dev branch,
 *   3. applies every Neon migration to it, exactly as `npm run neon:migrate` does.
 * The function it returns runs after the last test and drops the database.
 *
 * Only databases named step07_test_* are ever created or dropped. The branch's
 * own neondb database (used by `npm run dev`) is never touched.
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
 * Drops one test database, best effort. WITH (FORCE) ends our own leftover sessions, but
 * Neon may hold a session of its own (a superuser one) that no user role may end, and then
 * FORCE is refused. A plain DROP is tried next. If that fails too, the database is left for a
 * later run to drop (step07_test_* databases older than an hour) and the run goes on:
 * a cleanup problem must never fail or hide test results. Only SAFE_NAME names reach here.
 */
async function dropTestDatabase(admin: pg.Client, name: string): Promise<boolean> {
  if (!SAFE_NAME.test(name)) throw new Error(`Refusing to drop ${name}`);
  for (const sql of [`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`, `DROP DATABASE IF EXISTS "${name}"`]) {
    try {
      await admin.query(sql);
      return true;
    } catch (error) {
      console.warn(`[test-db] could not drop ${name} yet: ${(error as Error).message}`);
    }
  }
  return false;
}

export default async function setup() {
  const db = testDatabase();
  if (!SAFE_NAME.test(db.name)) throw new Error(`Refusing to use test database name ${db.name}`);

  await withAdmin(db.adminUrl, async (admin) => {
    const { rows } = await admin.query<{ datname: string }>(
      "SELECT datname FROM pg_database WHERE datname LIKE $1",
      [`${TEST_DB_PREFIX}%`],
    );
    const hourAgo = Date.now() - 60 * 60 * 1000;
    for (const { datname } of rows) {
      const stamp = Number.parseInt(datname.slice(TEST_DB_PREFIX.length).split("_")[0] ?? "", 36);
      if (SAFE_NAME.test(datname) && datname !== db.name && stamp < hourAgo) {
        if (await dropTestDatabase(admin, datname)) console.log(`[test-db] dropped leftover ${datname}`);
      }
    }
    // A database name cannot be a query parameter; SAFE_NAME above checked both.
    await admin.query(`CREATE DATABASE "${db.name}"`);
    await admin.query(`CREATE DATABASE "${db.entName}"`);
  });

  const drop = async () => {
    await withAdmin(db.adminUrl, async (admin) => {
      for (const name of [db.name, db.entName]) {
        if (await dropTestDatabase(admin, name)) console.log(`[test-db] dropped ${name}`);
      }
    });
  };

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
