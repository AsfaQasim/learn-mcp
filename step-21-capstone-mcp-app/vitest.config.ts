import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { readMigrations } from "./scripts/lib/migrations.ts";
import { testDatabase } from "./test/neon-test-db.ts";

// Runs every test inside the Workers runtime (workerd), using this step's
// cloudflare.config.ts. AUTH_DB is a local emulation, never the deployed database.
//
// The business database is REAL Postgres, not a mock: each test run creates its
// own database on the shared-dev Neon branch (test/global-setup.ts), applies
// the migrations to it, and drops it at the end. A mock could not catch a
// wrong SQL statement, or a row-level security policy that lets rows through.
// The connection strings come from the git-ignored .env.neon and are never printed.
export default defineConfig(async () => {
  const envFile = path.join(import.meta.dirname, ".env.neon");
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const db = testDatabase();
  // The Worker under test reaches the run's databases through its Hyperdrive binding
  // (from cloudflare.config.ts), as the connector role, exactly as in production (minus the pooling).
  // The plugin reads a binding's local string only from these variables, the same ones
  // `npm run dev` sets. They live in this process's memory, never in a file.
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = db.appUrl;

  // The same SQL files the CLIs use, read here in Node and handed to the tests.
  const d1Migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  const neonMigrations = await readMigrations();
  // The Worker's and the widgets' source files, for the the source rules in test/security.spec.ts:
  // the tests run inside workerd, which has no file system of its own.
  const sources = Object.fromEntries(
    ["src", "widgets"].flatMap((dir) =>
      readdirSync(path.join(import.meta.dirname, dir))
        .filter((f) => /\.tsx?$/.test(f))
        .map((f) => [f, readFileSync(path.join(import.meta.dirname, dir, f), "utf8")]),
    ),
  );

  return {
    plugins: [
      cloudflareTest({
        config: true,
        // No remote bindings, so the tests need no Cloudflare login.
        remoteBindings: false,
        miniflare: {
          // The verification emails' outbox (EMAIL_PROVIDER "test"): a KV namespace that exists only in tests.
          kvNamespaces: ["TEST_OUTBOX"],
          bindings: {
            TEST_MIGRATIONS: d1Migrations,
            TEST_NEON_MIGRATIONS: neonMigrations,
            TEST_SOURCES: sources,
            // The tests use the run's database directly: as the owner to load fixtures and
            // plant bugs, and as the connector role to attack row-level security.
            TEST_DATABASE_URL: db.url,
            TEST_APP_URL: db.appUrl,
            // Tests never read .dev.vars: a fixed local origin and a test-only secret.
            BETTER_AUTH_URL: "http://localhost:8787",
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            // Verification emails go to a KV outbox the tests read (allowed on localhost only).
            EMAIL_PROVIDER: "test",
            CONFIRMATION_KEY: "test-only-confirmation-key-not-used-elsewhere-01234",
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
