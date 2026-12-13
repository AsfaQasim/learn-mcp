/**
 * Search by words beside search by meaning, for questions that name a product code:
 *
 *   npm run compare:search -- prod --org <orgId> --confirm-production
 *
 * - by words: Postgres full-text search over SKU, name and description. A product matches if
 *   it has any word of the question, and the best match comes first.
 * - by meaning: the exact SQL and threshold that find_products uses, with real bge-m3.
 *
 * It answers one question: does this server need hybrid search? The last two questions
 * describe a need in other words, to show what search by words costs in return.
 * Read-only: everything runs in a READ ONLY transaction that is rolled back.
 */
import pg from "pg";
import { toSqlVector } from "../src/embed.ts";
import { SEARCH_PRODUCTS_SQL } from "../src/policies.ts";
import { directUrl, guardProduction, parseTarget, SHARED_DATABASE, withDatabase } from "./lib/neon-env.ts";
import { restEmbedder } from "./lib/workers-ai.ts";

const QUESTIONS = [
  { question: "What is SKU-007?", want: "SKU-007" },
  { question: "How much does SKU-012 cost?", want: "SKU-012" },
  { question: "Do we still sell SKU-020?", want: "SKU-020" },
  { question: "something to clean greasy pans", want: "Dishwashing Liquid 1L" },
  { question: "a drink for after meals", want: "any tea" },
];

const BY_WORDS_SQL = `
WITH q AS (SELECT replace(plainto_tsquery('english', $2)::text, '&', '|')::tsquery AS words)
SELECT p.sku, p.name, ts_rank(to_tsvector('english', p.sku || ' ' || p.name || ' ' || coalesce(p.description, '')), q.words) AS score
  FROM products p, q
 WHERE p.org_id = $1 AND to_tsvector('english', p.sku || ' ' || p.name || ' ' || coalesce(p.description, '')) @@ q.words
 ORDER BY score DESC, p.sku LIMIT 3`;

const args = process.argv.slice(2);
const { target, confirmed } = parseTarget(args);
guardProduction(target, confirmed);
const orgId = args.includes("--org") ? args[args.indexOf("--org") + 1] : undefined;
if (!orgId || !/^[A-Za-z0-9_-]{1,64}$/.test(orgId)) throw new Error("Pass the company ID: --org <orgId>");

const embedder = restEmbedder();
const vectors = await embedder.embed(QUESTIONS.map((q) => q.question));
const client = new pg.Client({ connectionString: withDatabase(directUrl(target), SHARED_DATABASE) });
client.on("error", () => {});
await client.connect();
try {
  await client.query("BEGIN READ ONLY");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  for (const [i, { question, want }] of QUESTIONS.entries()) {
    const words = await client.query<{ sku: string; name: string; score: number }>(BY_WORDS_SQL, [orgId, question]);
    const meaning = await client.query<{ sku: string; name: string; similarity: number }>(SEARCH_PRODUCTS_SQL, [orgId, toSqlVector(vectors[i]!), 3]);
    console.log(`\n${question}   (want: ${want})`);
    console.log(`  by words:   ${words.rows.map((r) => `${r.sku} ${r.name} (${r.score.toFixed(3)})`).join("; ") || "nothing"}`);
    console.log(`  by meaning: ${meaning.rows.map((r) => `${r.sku} ${r.name} (${r.similarity.toFixed(3)}${r.similarity < embedder.threshold ? ", below threshold" : ""})`).join("; ") || "nothing"}`);
  }
} finally {
  await client.query("ROLLBACK").catch(() => {});
  await client.end();
}
