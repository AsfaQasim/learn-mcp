/**
 * The Postgres database one test run owns (Node only: used by vitest.config.ts
 * and test/global-setup.ts).
 *
 * The name is chosen once per run and kept in process.env, so the config and
 * the global setup (both in the same Node process) agree on it.
 */

export const TEST_DB_PREFIX = "step05_test_";

export interface TestDatabase {
  /** The admin connection string (the step-05-dev branch's own database). */
  adminUrl: string;
  /** The run's database name, e.g. step05_test_mif2k3_a1b2c3. */
  name: string;
  /** The same connection string pointing at the run's database. */
  url: string;
}

export function testDatabase(): TestDatabase {
  const adminUrl = process.env.NEON_DEV_DIRECT_URL;
  if (!adminUrl || adminUrl.includes("USER:PASSWORD")) {
    throw new Error(
      "The tests need a real Postgres: set NEON_DEV_DIRECT_URL (the step-05-dev branch's DIRECT connection string) in .env.neon. See .env.neon.example.",
    );
  }
  const parsed = new URL(adminUrl);
  if (parsed.hostname.includes("-pooler")) {
    throw new Error("NEON_DEV_DIRECT_URL must be the DIRECT connection string (Connection pooling OFF), not the pooled one.");
  }
  process.env.STEP05_TEST_DB_NAME ??= `${TEST_DB_PREFIX}${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const name = process.env.STEP05_TEST_DB_NAME;
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return { adminUrl, name, url: url.toString() };
}
