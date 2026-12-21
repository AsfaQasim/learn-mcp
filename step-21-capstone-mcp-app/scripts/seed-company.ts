/**
 * Fills YOUR company with one of the two samples (grocer or pharmacy), so there is something to ask for.
 *
 *   npm run neon:seed-company -- dev --org <orgId> --sample grocer
 *   npm run neon:seed-company -- prod --org <orgId> --sample pharmacy --confirm-production
 *
 * The company's ID is in the sign-in database:
 *   npx cf d1 query REPLACE_WITH_STEP_21_D1_ID --sql "SELECT id, name FROM organization"
 */
import pg from "pg";
import { directUrl, guardProduction, hostOf, parseTarget, SHARED_DATABASE, withDatabase } from "./lib/neon-env.ts";
import { SAMPLES, seedCompany, type SampleName } from "./lib/seed.ts";

const args = process.argv.slice(2);
const { target, confirmed } = parseTarget(args);
guardProduction(target, confirmed);
const valueOf = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const orgId = valueOf("--org");
const sample = valueOf("--sample") ?? "grocer";
if (!orgId || !Object.hasOwn(SAMPLES, sample)) throw new Error("Usage: --org <orgId> --sample grocer|pharmacy");

const url = withDatabase(directUrl(target), SHARED_DATABASE);
const client = new pg.Client({ connectionString: url });
client.on("error", (error) => console.error(`connection error: ${error.message.replace(/postgres(ql)?:\/\/\S+/g, "[redacted]")}`));
await client.connect();
try {
  const { products } = await seedCompany(client, orgId, sample as SampleName);
  console.log(products === 0 ? "This company already has products: nothing was changed." : `Added the ${sample} sample on ${hostOf(url)}: ${products} products.`);
} finally {
  await client.end();
}
