/**
 * Copies the demo company's sample sales into YOUR company, so the account you
 * sign in with sees data in Claude and ChatGPT.
 *
 *   npm run neon:seed-company -- dev --org <orgId>
 *   npm run neon:seed-company -- prod --org <orgId> --confirm-production
 *
 * Your company ID is the organization ID in this step's D1 auth database
 * (the org_id claim of your access token). Find it with:
 *   npx wrangler d1 execute learn-mcp-step-07-auth --remote --command \
 *     "SELECT o.id, o.name FROM organization o JOIN member m ON m.organizationId = o.id JOIN user u ON u.id = m.userId WHERE u.email = 'you@example.com'"
 */
import pg from "pg";
import { directUrl, guardProduction, hostOf, parseTarget } from "./lib/neon-env.ts";
import { copyDemoData } from "./lib/seed.ts";

const args = process.argv.slice(2);
const { target, confirmed } = parseTarget(args);
guardProduction(target, confirmed);
const orgIndex = args.indexOf("--org");
const orgId = orgIndex >= 0 ? args[orgIndex + 1] : undefined;
if (!orgId) throw new Error("Pass your company ID: --org <orgId>");

const url = directUrl(target);
const client = new pg.Client({ connectionString: url });
client.on("error", (error) => console.error(`connection error: ${error.message}`));
await client.connect();
try {
  const { copied } = await copyDemoData(client, orgId);
  console.log(`Seeded company ${orgId} on ${target} (${hostOf(url)}): ${copied} rows copied${copied === 0 ? " (it already had the data)" : ""}.`);
} finally {
  await client.end();
}
