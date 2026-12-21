/**
 * The Postgres database one test run owns (Node only: used by vitest.config.ts
 * and test/global-setup.ts).
 *
 * The name is chosen once per run and kept in process.env, so the config and
 * the global setup (both in the same Node process) agree on it.
 */

export const TEST_DB_PREFIX = "step07_test_";

export interface TestDatabase {
  /** The admin connection string (the step-07-dev branch's own database). */
  adminUrl: string;
  /** The run's database name, e.g. step07_test_mif2k3_a1b2c3. */
  name: string;
  /** The same connection string pointing at the run's database (owner: fixtures and planted bugs). */
  url: string;
  /** The connector role (stockroom_app) on the run's database: what the Worker uses, via Hyperdrive. */
  appUrl: string;
  /** The run's second database, standing in for a dedicated (enterprise) company's own database. */
  entName: string;
  entUrl: string;
  entAppUrl: string;
}

export function testDatabase(): TestDatabase {
  // The owner's direct string for step-07-dev (derived from the pooled one, as the scripts do).
  const raw = process.env.NEON_DEV_DIRECT_URL || process.env.NEON_DEV_POOLED_URL;
  if (!raw || raw.includes("USER:PASSWORD")) {
    throw new Error("The tests need a real Postgres: set NEON_DEV_POOLED_URL (the step-07-dev branch) in .env.neon. See .env.neon.example.");
  }
  const owner = new URL(raw);
  owner.hostname = owner.hostname.replace("-pooler", "");
  const prodRaw = process.env.NEON_PROD_DIRECT_URL || process.env.NEON_PROD_POOLED_URL;
  if (!prodRaw) throw new Error("The tests require the production endpoint only to prove that the development endpoint differs.");
  const prod = new URL(prodRaw);
  prod.hostname = prod.hostname.replace("-pooler", "");
  if (owner.hostname === prod.hostname) {
    throw new Error("Refusing to create test databases: development and production Neon endpoints match.");
  }
  const adminUrl = owner.toString();
  process.env.STEP07_TEST_DB_NAME ??= `${TEST_DB_PREFIX}${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const name = process.env.STEP07_TEST_DB_NAME;
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const app = process.env.NEON_DEV_APP_URL;
  if (!app || app.includes("USER:PASSWORD")) {
    throw new Error("The tests need the connector role: run `npm run neon:migrate -- dev` and `npm run neon:connector -- dev` first.");
  }
  const appUrl = new URL(app);
  appUrl.pathname = `/${name}`;
  const entName = `${name}_ent`;
  const entUrl = new URL(url);
  entUrl.pathname = `/${entName}`;
  const entAppUrl = new URL(appUrl);
  entAppUrl.pathname = `/${entName}`;
  return { adminUrl, name, url: url.toString(), appUrl: appUrl.toString(), entName, entUrl: entUrl.toString(), entAppUrl: entAppUrl.toString() };
}
