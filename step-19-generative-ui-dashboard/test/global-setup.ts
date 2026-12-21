import pg from "pg";
import { migrate, readMigrations } from "../scripts/lib/migrations.ts";
import { TEST_DB_PREFIX, testDatabase } from "./neon-test-db.ts";

/**
 * Runs once per test run, in Node, before any test file:
 *   1. drops test databases left behind by runs that crashed: only ones that are older than
 *      LEFTOVER_AGE_MS, whose owner lock is free and that have no open sessions,
 *   2. creates this run's empty database on the shared-dev branch,
 *   3. applies every Neon migration to it, exactly as `npm run neon:migrate` does.
 * The function it returns runs after the last test and drops the database.
 *
 * Why a lock: two runs of this step can overlap (another terminal, another agent session).
 * Age alone cannot tell a crashed run's database from a live one, and a long run once had its
 * database dropped by a second run's clean-up. So each run holds a session-level advisory
 * lock named after its database for as long as it runs (the "owner lock"), on its own
 * connection, renewed if that connection drops. Clean-up only drops a database when it can
 * take that lock itself AND no session is connected to the database AND it is old.
 *
 * Only databases named step19_test_* are ever created or dropped. The branch's
 * own neondb database (used by `npm run dev`) is never touched.
 */

const SAFE_NAME = new RegExp(`^${TEST_DB_PREFIX}[a-z0-9_]+$`);
/** A leftover must be at least this old before clean-up even considers it (belt and braces). */
const LEFTOVER_AGE_MS = 12 * 60 * 60 * 1000;
/** How often the owner-lock connection checks it is still alive. */
const HEARTBEAT_MS = 60 * 1000;
/** The advisory-lock key for a run's database (advisory locks are per database: always taken on the admin database). */
const LOCK_SQL = "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok";
const UNLOCK_SQL = "SELECT pg_advisory_unlock(hashtextextended($1, 0))";

/** The base name of a run (the _ent database belongs to the same run and the same lock). */
const runOf = (datname: string) => datname.replace(/_ent$/, "");

/**
 * Holds this run's owner lock on a dedicated connection until stop() is called. If the
 * connection drops (Neon restarts an idle compute, a network blip), it reconnects and takes
 * the lock again, so a second run cannot mistake this live database for a leftover.
 */
async function holdOwnerLock(adminUrl: string, name: string): Promise<{ stop: () => Promise<void> }> {
  let client: pg.Client | undefined;
  let stopped = false;
  const acquire = async () => {
    const next = new pg.Client({ connectionString: adminUrl });
    next.on("error", (error) => console.warn(`[test-db] owner-lock connection lost: ${error.message}`));
    await next.connect();
    const { rows } = await next.query<{ ok: boolean }>(LOCK_SQL, [name]);
    if (!rows[0]?.ok) {
      await next.end().catch(() => {});
      throw new Error(`[test-db] another process holds the lock for ${name}`);
    }
    client = next;
  };
  await acquire();
  const timer = setInterval(() => {
    if (stopped) return;
    const current = client;
    (current ? current.query("SELECT 1") : Promise.reject(new Error("no connection")))
      .catch(async () => {
        await current?.end().catch(() => {});
        client = undefined;
        if (!stopped) await acquire().catch((error: Error) => console.warn(`[test-db] could not renew the owner lock yet: ${error.message}`));
      });
  }, HEARTBEAT_MS);
  // Never keep the test process alive just for the heartbeat.
  timer.unref?.();
  return {
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      if (client) {
        await client.query(UNLOCK_SQL, [name]).catch(() => {});
        await client.end().catch(() => {});
      }
    },
  };
}

/**
 * True only if no other run owns this database: its owner lock is free (taken and released
 * here at once) and no session other than ours is connected to it or its _ent twin.
 */
async function isAbandoned(admin: pg.Client, datname: string): Promise<boolean> {
  const run = runOf(datname);
  const { rows } = await admin.query<{ ok: boolean }>(LOCK_SQL, [run]);
  if (!rows[0]?.ok) return false;
  await admin.query(UNLOCK_SQL, [run]);
  const sessions = await admin.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname IN ($1, $2) AND pid <> pg_backend_pid()",
    [run, `${run}_ent`],
  );
  return (sessions.rows[0]?.n ?? 1) === 0;
}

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
 * later run to drop (an abandoned leftover, see isAbandoned) and the run goes on:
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

  const ownerLock = await holdOwnerLock(db.adminUrl, db.name);

  await withAdmin(db.adminUrl, async (admin) => {
    const { rows } = await admin.query<{ datname: string }>(
      "SELECT datname FROM pg_database WHERE datname LIKE $1",
      [`${TEST_DB_PREFIX}%`],
    );
    const cutoff = Date.now() - LEFTOVER_AGE_MS;
    for (const { datname } of rows) {
      const stamp = Number.parseInt(datname.slice(TEST_DB_PREFIX.length).split("_")[0] ?? "", 36);
      if (!SAFE_NAME.test(datname) || runOf(datname) === db.name || !(stamp < cutoff)) continue;
      // An old name is not enough: a run still holding its lock, or still connected, is alive.
      if (!(await isAbandoned(admin, datname))) {
        console.log(`[test-db] kept ${datname}: another run still owns it`);
        continue;
      }
      if (await dropTestDatabase(admin, datname)) console.log(`[test-db] dropped leftover ${datname}`);
    }
    // A database name cannot be a query parameter; SAFE_NAME above checked both.
    await admin.query(`CREATE DATABASE "${db.name}"`);
    await admin.query(`CREATE DATABASE "${db.entName}"`);
  });

  const drop = async () => {
    try {
      await withAdmin(db.adminUrl, async (admin) => {
        for (const name of [db.name, db.entName]) {
          if (await dropTestDatabase(admin, name)) console.log(`[test-db] dropped ${name}`);
        }
      });
    } finally {
      // Released only after our own drop, so nobody else touches the database before that.
      await ownerLock.stop();
    }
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
