/**
 * Loads a company's sales policies and embeds its product descriptions:
 *
 *   npm run embed -- dev  --org <orgId> --policies standard
 *   npm run embed -- prod --org <orgId> --policies strict --confirm-production
 *   npm run embed -- dev  --org <orgId> --policies standard --test-embedder
 *
 * It splits each file in db/policies/<set>/ into one passage per numbered rule (the file
 * name is the document ID), embeds every passage and every product description with
 * bge-m3 through the Workers AI REST API (token in .env.ai), and stores them in the
 * database the company's data lives in (shared, or its dedicated one: the tenants
 * directory decides, as the Worker's router does). Everything goes in one transaction,
 * so a failure leaves the previous version in place. Re-running it replaces each document.
 *
 * --test-embedder stores test vectors instead (no network): only for a Worker running with
 * EMBEDDINGS_MODE=test. A question and its passages must come from the same embedder.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import type { Query } from "../src/db.ts";
import { testEmbedder, toSqlVector, type Embedder } from "../src/embed.ts";
import { replaceDocument } from "../src/policies.ts";
import { passageText, splitPolicy } from "../src/policy-text.ts";
import { DEDICATED_DATABASES, directUrl, guardProduction, hostOf, parseTarget, SHARED_DATABASE, withDatabase } from "./lib/neon-env.ts";
import { restEmbedder } from "./lib/workers-ai.ts";

const POLICY_SETS = ["standard", "strict"] as const;

const args = process.argv.slice(2);
const { target, confirmed } = parseTarget(args);
guardProduction(target, confirmed);
const value = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const orgId = value("--org");
const set = value("--policies");
if (!orgId || !/^[A-Za-z0-9_-]{1,64}$/.test(orgId)) throw new Error("Pass the company ID: --org <orgId>");
if (!POLICY_SETS.includes(set as (typeof POLICY_SETS)[number])) throw new Error(`Pass --policies ${POLICY_SETS.join(" or ")}`);
const embedder: Embedder = args.includes("--test-embedder") ? testEmbedder : restEmbedder();

// Read and split the documents first: a format error stops the script before any network call.
const dir = path.join(import.meta.dirname, "..", "db", "policies", set!);
const documents = readdirSync(dir)
  .filter((f) => f.endsWith(".md"))
  .sort()
  .map((file) => ({ id: file.replace(/\.md$/, ""), ...splitPolicy(readFileSync(path.join(dir, file), "utf8")) }));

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

const ownerUrl = directUrl(target);

// Where the company's data lives, from the tenants directory in the shared database.
const placement = await withClient(withDatabase(ownerUrl, SHARED_DATABASE), async (client) => {
  await client.query("BEGIN READ ONLY");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  const { rows } = await client.query<{ tier: string; database_binding: string | null }>(
    "SELECT tier, database_binding FROM tenants WHERE org_id = $1",
    [orgId],
  );
  await client.query("COMMIT");
  return rows[0];
});
let database = SHARED_DATABASE;
if (placement?.tier === "dedicated") {
  const dedicated = placement.database_binding ? DEDICATED_DATABASES[placement.database_binding] : undefined;
  if (!dedicated) throw new Error(`Company ${orgId} is dedicated, but its database binding is not known to this script.`);
  database = dedicated;
}

const passageVectors = await Promise.all(
  documents.map((d) => embedder.embed(d.passages.map((p) => passageText(d.title, p.content)))),
);

const result = await withClient(withDatabase(ownerUrl, database), async (client) => {
  // The owner bypasses row-level security, so every statement below names the company
  // itself (replaceDocument and the UPDATE filter on org_id). The setting is set anyway,
  // so the transaction looks like every other write.
  const query: Query = async (sql, params) => (await client.query(sql, params ? [...params] : [])).rows;
  const products = await query<{ sku: string; name: string; description: string }>(
    "SELECT sku, name, description FROM products WHERE org_id = $1 AND description IS NOT NULL ORDER BY sku",
    [orgId],
  );
  const productVectors = await embedder.embed(products.map((p) => `${p.name}: ${p.description}`));

  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const stored = [];
    for (const [i, d] of documents.entries()) {
      stored.push(await replaceDocument(query, orgId, d.id, d.title, d.passages, passageVectors[i]!));
    }
    for (const [i, p] of products.entries()) {
      await query("UPDATE products SET description_embedding = $3::vector WHERE org_id = $1 AND sku = $2", [
        orgId,
        p.sku,
        toSqlVector(productVectors[i]!),
      ]);
    }
    await client.query("COMMIT");
    return { stored, products: products.length };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
});

for (const s of result.stored) console.log(`  ${s.document}: "${s.title}" version ${s.version}, ${s.rules} rules`);
console.log(
  `Company ${orgId}: ${result.stored.length} documents and ${result.products} product descriptions embedded with ${embedder.model} ` +
    `(${embedder.mode}), in database ${database} on ${target} (${hostOf(ownerUrl)}).`,
);
if (result.products === 0) console.log("No product has a description yet: run neon:provision (or neon:seed-company) for this company first.");
