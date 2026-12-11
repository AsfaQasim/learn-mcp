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
    /** The dedicated (enterprise) stand-in database: owner and connector strings. */
    TEST_ENTERPRISE_DATABASE_URL: string;
    TEST_ENTERPRISE_APP_URL: string;
    /** src/*.ts by file name, for the static query check. */
    TEST_SOURCES: Record<string, string>;
    /** db/policies: policy set (standard, strict), then document ID, then its text. */
    TEST_POLICIES: Record<"standard" | "strict", Record<string, string>>;
  }
}
