/**
 * Applies the numbered SQL files in db/migrations/ to EVERY tenant database on a Neon branch
 * (the shared `stockroom` and each dedicated one), in order, once each, recorded in each
 * database's public.schema_migrations. A dedicated database that does not exist yet is
 * created first. All tenant databases always have the same schema.
 *
 *   npm run neon:migrate -- dev                         # step-09-dev branch
 *   npm run neon:migrate -- prod --confirm-production   # step-09 branch
 */
import pg from "pg";
import { migrate, readMigrations } from "./lib/migrations.ts";
import { ALL_DATABASES, directUrl, guardProduction, hostOf, parseTarget, withDatabase } from "./lib/neon-env.ts";

const { target, confirmed } = parseTarget(process.argv.slice(2));
guardProduction(target, confirmed);
const ownerUrl = directUrl(target);
const files = await readMigrations();

async function withClient<T>(url: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  client.on("error", (error) => console.error(`connection error: ${error.message.replace(/postgres(ql)?:\/\/\S+/g, "[redacted]")}`));
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

// Create any missing tenant database, the shared one included. The admin connection goes to
// `neondb`, which Neon creates on every branch, so this also works on a brand-new project
// (step 09 starts a second Neon project, where `stockroom` does not exist yet).
await withClient(withDatabase(ownerUrl, "neondb"), async (admin) => {
  for (const name of ALL_DATABASES) {
    const { rowCount } = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (!rowCount) {
      // A database name cannot be a parameter; ALL_DATABASES is a fixed, checked list.
      await admin.query(`CREATE DATABASE "${name}"`);
      console.log(`Created database ${name}`);
    }
  }
});

for (const name of ALL_DATABASES) {
  const url = withDatabase(ownerUrl, name);
  await withClient(url, async (client) => {
    console.log(`Migrating ${target} ${name} (${hostOf(url)})`);
    const result = await migrate(client, files, (line) => console.log(`  ${line}`));
    console.log(`  Applied ${result.applied.length}, already applied ${result.skipped.length}.`);
  });
}
