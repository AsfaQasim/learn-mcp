import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs every test inside the Workers runtime (workerd), using this step's wrangler
// config. NOTES and AUTH_DB are local emulations, never the deployed resources.
export default defineConfig(async () => {
  // The same SQL files `wrangler d1 migrations apply` uses, read here in Node and
  // handed to the tests, which apply them to the local test database.
  const migrations = await readD1Migrations(path.join(__dirname, "migrations"));

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Tests never read .dev.vars: a fixed local origin and a test-only secret.
            BETTER_AUTH_URL: "http://localhost:8787",
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
          },
        },
      }),
    ],
    test: {
      // Applies the D1 migrations and empties KV before the tests.
      setupFiles: ["./test/setup.ts"],
      // One test file at a time: each file starts its own workerd runtime, and two
      // at once crashed on a machine that was low on memory.
      fileParallelism: false,
      // Every test signs a fresh user in through the real OAuth flow, including
      // password hashing, and the first request loads the SDKs into a fresh runtime.
      testTimeout: 60_000,
      hookTimeout: 60_000,
    },
  };
});
