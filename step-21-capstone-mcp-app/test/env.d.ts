// Bindings that exist only in tests (see vitest.config.ts).
declare namespace Cloudflare {
  interface Env {
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
    /** The Neon migration files, read in Node by vitest.config.ts. */
    TEST_NEON_MIGRATIONS: import("../scripts/lib/migrations.ts").MigrationFile[];
    /** The run's own Postgres database (owner role, read-write), for fixtures. */
    TEST_DATABASE_URL: string;
    /** The same database as the connector role (stockroom_app), the role the Worker uses. */
    TEST_APP_URL: string;
    /** src/*.ts by file name, for the static query check. */
    TEST_SOURCES: Record<string, string>;
    /** The test outbox of verification emails (EMAIL_PROVIDER "test", localhost only). */
    TEST_OUTBOX: KVNamespace;
  }
}
