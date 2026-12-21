/**
 * Shows how Postgres runs a policy search, for NOTES.md (does it use the HNSW index?):
 *
 *   npm run neon:explain -- dev --org <orgId>
 *   npm run neon:explain -- prod --org <orgId> --confirm-production
 *
 * It runs EXPLAIN (ANALYZE, BUFFERS) on the exact SEARCH_POLICY_SQL the tool runs, with a
 * test vector, twice: as the planner chooses, and with sequential scans discouraged, so you
 * can compare the cost of the index with a full scan at this table's size. Read-only: it
 * runs inside a READ ONLY transaction that is rolled back.
 */
import pg from "pg";
import { testVector, toSqlVector } from "../src/embed.ts";
import { SEARCH_LIMIT, SEARCH_POLICY_SQL } from "../src/policies.ts";
import { directUrl, guardProduction, hostOf, parseTarget, SHARED_DATABASE, withDatabase } from "./lib/neon-env.ts";

const args = process.argv.slice(2);
const { target, confirmed } = parseTarget(args);
guardProduction(target, confirmed);
const orgId = args.includes("--org") ? args[args.indexOf("--org") + 1] : undefined;
if (!orgId || !/^[A-Za-z0-9_-]{1,64}$/.test(orgId)) throw new Error("Pass the company ID: --org <orgId>");

const url = withDatabase(directUrl(target), SHARED_DATABASE);
const client = new pg.Client({ connectionString: url });
client.on("error", () => {});
await client.connect();
try {
  await client.query("BEGIN READ ONLY");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  const params = [orgId, toSqlVector(testVector("How much discount can I give without approval?")), SEARCH_LIMIT];
  const { rows: count } = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1", [orgId]);
  console.log(`Company ${orgId} on ${target} (${hostOf(url)}): ${count[0]!.n} passages.\n`);

  const explain = async (label: string) => {
    const { rows } = await client.query<{ "QUERY PLAN": string }>(`EXPLAIN (ANALYZE, BUFFERS) ${SEARCH_POLICY_SQL}`, params);
    console.log(`-- ${label}`);
    for (const r of rows) console.log(r["QUERY PLAN"]);
    console.log();
  };
  await explain("as the planner chooses");
  await client.query("SET LOCAL enable_seqscan = off");
  await explain("with sequential scans discouraged (enable_seqscan = off)");
} finally {
  await client.query("ROLLBACK").catch(() => {});
  await client.end();
}
