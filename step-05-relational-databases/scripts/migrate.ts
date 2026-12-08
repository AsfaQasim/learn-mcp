/**
 * Applies the numbered SQL files in db/migrations/ to a Neon branch, in order,
 * once each, and records them in public.schema_migrations.
 *
 *   npm run neon:migrate -- dev                         # step-05-dev branch
 *   npm run neon:migrate -- prod --confirm-production   # step-05-prod branch
 */
import pg from "pg";
import { migrate, readMigrations } from "./lib/migrations.ts";
import { directUrl, guardProduction, hostOf, parseTarget } from "./lib/neon-env.ts";

const { target, confirmed } = parseTarget(process.argv.slice(2));
guardProduction(target, confirmed);
const url = directUrl(target);

const client = new pg.Client({ connectionString: url });
client.on("error", (error) => console.error(`connection error: ${error.message}`));
await client.connect();
try {
  console.log(`Migrating ${target} (${hostOf(url)})`);
  const result = await migrate(client, await readMigrations(), (line) => console.log(`  ${line}`));
  console.log(`Applied ${result.applied.length}, already applied ${result.skipped.length}.`);
} finally {
  await client.end();
}
