/**
 * Used only by Better Auth's schema CLI (`npx auth generate`), never by the Worker.
 *
 * The CLI runs in Node, where the D1 binding does not exist, so it gets the same
 * plugin configuration with an empty in-memory SQLite database (D1 is SQLite).
 * Against an empty database the CLI writes the full CREATE TABLE schema, which
 * is saved as a D1 migration and applied with `wrangler d1 migrations apply`.
 */
import { DatabaseSync } from "node:sqlite";
import { createAuth } from "./src/auth";

export const auth = createAuth({
  baseUrl: "http://localhost:8787",
  secret: "schema-generation-only-not-a-real-secret-0000",
  database: new DatabaseSync(":memory:"),
});
