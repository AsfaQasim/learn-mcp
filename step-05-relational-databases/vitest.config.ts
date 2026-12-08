import { existsSync } from "node:fs";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { readMigrations } from "./scripts/lib/migrations.ts";
import { testDatabase } from "./test/neon-test-db.ts";

// Runs every test inside the Workers runtime (workerd), using this step's wrangler
// config. AUTH_DB is a local emulation, never the deployed database.
//
// The sales database is REAL Postgres, not a mock: each test run creates its
// own database on the step-05-dev Neon branch (test/global-setup.ts), applies
// the migrations to it, and drops it at the end. A mock could not catch a
// wrong SQL statement. The connection string comes from the git-ignored
// .env.neon (NEON_DEV_DIRECT_URL) and is never printed.
export default defineConfig(async () => {
  const envFile = path.join(__dirname, ".env.neon");
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const db = testDatabase();

  // The same SQL files the CLIs use, read here in Node and handed to the tests.
  const d1Migrations = await readD1Migrations(path.join(__dirname, "migrations"));
  const neonMigrations = await readMigrations();

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: d1Migrations,
            TEST_NEON_MIGRATIONS: neonMigrations,
            // The Worker under test reads the run's own database...
            DATABASE_URL: db.url,
            // ...and the tests use the same database directly, to load fixtures.
            TEST_DATABASE_URL: db.url,
            // Tests never read .dev.vars: a fixed local origin and a test-only secret.
            BETTER_AUTH_URL: "http://localhost:8787",
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
          },
        },
      }),
    ],
    test: {
      // Creates the run's Postgres database and applies the Neon migrations (Node).
      globalSetup: ["./test/global-setup.ts"],
      // Applies the D1 migrations and signs in a fresh user before each test (workerd).
      setupFiles: ["./test/setup.ts"],
      // One test file at a time: each file starts its own workerd runtime, and two
      // at once crashed on a machine that was low on memory.
      fileParallelism: false,
      // Every test signs a fresh user in through the real OAuth flow, including
      // password hashing, and queries a Neon compute that may be waking up.
      testTimeout: 60_000,
      hookTimeout: 120_000,
    },
  };
});
