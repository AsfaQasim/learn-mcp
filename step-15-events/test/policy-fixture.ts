import { env } from "cloudflare:workers";
import type { Client } from "pg";
import type { Query } from "../src/db";
import { testEmbedder, toSqlVector } from "../src/embed";
import { replaceDocument } from "../src/policies";
import { passageText, splitPolicy } from "../src/policy-text";

export type PolicySet = "standard" | "strict";

/**
 * Loads one policy set (db/policies/<set>, handed to the tests by vitest.config.ts) for a
 * company and embeds its product descriptions, exactly as `npm run embed -- --test-embedder`
 * does, through the same replaceDocument(). A marker, if given, is put in front of every
 * rule, so a passage that reaches the wrong company is easy to spot.
 */
export async function loadPolicies(client: Client, orgId: string, set: PolicySet, marker = ""): Promise<number> {
  const query: Query = async (sql, params = []) => (await client.query(sql, [...params])).rows;
  let passages = 0;
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    for (const [id, text] of Object.entries(env.TEST_POLICIES[set])) {
      const doc = splitPolicy(text);
      const rules = doc.passages.map((p) => ({ line: p.line, content: marker ? `${marker} ${p.content}` : p.content }));
      const vectors = await testEmbedder.embed(rules.map((r) => passageText(doc.title, r.content)));
      await replaceDocument(query, orgId, id, doc.title, rules, vectors);
      passages += rules.length;
    }
    const products = await query<{ sku: string; name: string; description: string }>(
      "SELECT sku, name, description FROM products WHERE org_id = $1 AND description IS NOT NULL",
      [orgId],
    );
    const vectors = await testEmbedder.embed(products.map((p) => `${p.name}: ${p.description}`));
    for (const [i, p] of products.entries()) {
      await query("UPDATE products SET description_embedding = $3::vector WHERE org_id = $1 AND sku = $2", [orgId, p.sku, toSqlVector(vectors[i]!)]);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
  return passages;
}
