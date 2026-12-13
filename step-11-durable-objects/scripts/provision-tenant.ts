/**
 * Provisions a company on a tier (lesson 18.14: a company's life), as the operator:
 *
 *   npm run neon:provision -- dev --org <orgId> --tier dedicated
 *   npm run neon:provision -- prod --org <orgId> --tier dedicated --confirm-production
 *   npm run neon:provision -- prod --org <orgId> --tier shared --confirm-production
 *
 * It writes the company's row in the shared database's `tenants` directory (as the owner,
 * with the company set for the transaction, like every other write under row-level
 * security), and copies the demo sales into the database that company's data lives in, so
 * the account sees data in Claude and ChatGPT. Re-running it is safe.
 *
 * The router caches a company's tier in KV for up to 5 minutes, so a change of tier takes
 * effect within that time. Moving an existing company's data between tiers is out of scope.
 */
import pg from "pg";
import { DEDICATED_DATABASES, directUrl, guardProduction, hostOf, parseTarget, SHARED_DATABASE, withDatabase } from "./lib/neon-env.ts";
import { copyDemoData } from "./lib/seed.ts";

const args = process.argv.slice(2);
const { target, confirmed } = parseTarget(args);
guardProduction(target, confirmed);
const value = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const orgId = value("--org");
const tier = value("--tier");
if (!orgId || !/^[A-Za-z0-9_-]{1,64}$/.test(orgId)) throw new Error("Pass the company ID: --org <orgId>");
if (tier !== "shared" && tier !== "dedicated") throw new Error("Pass --tier shared or --tier dedicated");

const binding = tier === "dedicated" ? "HYPERDRIVE_ENTERPRISE" : null;
const dataDatabase = binding ? DEDICATED_DATABASES[binding]! : SHARED_DATABASE;
const ownerUrl = directUrl(target);

async function withClient<T>(url: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  client.on("error", () => {});
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

await withClient(withDatabase(ownerUrl, SHARED_DATABASE), async (client) => {
  await client.query("BEGIN");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  await client.query(
    `INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, $2, $3)
     ON CONFLICT (org_id) DO UPDATE SET tier = EXCLUDED.tier, database_binding = EXCLUDED.database_binding`,
    [orgId, tier, binding],
  );
  await client.query("COMMIT");
});
const { copied } = await withClient(withDatabase(ownerUrl, dataDatabase), (client) => copyDemoData(client, orgId));
console.log(`Company ${orgId}: tier ${tier}, data in ${dataDatabase} on ${target} (${hostOf(ownerUrl)}); ${copied} demo rows copied.`);
