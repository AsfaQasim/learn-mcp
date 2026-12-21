import type { Query } from "./db";
// .ts extensions, so `npm run embed` (Node) can import this file too; esbuild accepts them.
import { toSqlVector } from "./embed.ts";
import type { PolicyPassage } from "./policy-text.ts";

/**
 * Search by meaning, for one company. Every function here runs inside forTenant() (through
 * TenantData.run), so row-level security already hides other companies' passages; each
 * query ALSO filters on org_id, which is what lets the HNSW index and the primary key work,
 * and keeps the query correct even for a dedicated-tier database.
 *
 * <=> is pgvector's cosine DISTANCE (0 = same direction); similarity = 1 - distance.
 * The question's vector travels as a query parameter, never inside the SQL text.
 */

export const SEARCH_LIMIT = 3;
export const PRODUCT_SEARCH_DEFAULT = 5;
export const PRODUCT_SEARCH_MAX = 10;

export const SEARCH_POLICY_SQL = `
SELECT p.document_id, d.title, d.version, p.line, p.content,
       1 - (p.embedding <=> $2::vector) AS similarity
  FROM policy_passages p
  JOIN policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
 WHERE p.org_id = $1
 ORDER BY p.embedding <=> $2::vector
 LIMIT $3`;

export const SEARCH_PRODUCTS_SQL = `
SELECT sku, name, description, list_price::float8 AS list_price,
       1 - (description_embedding <=> $2::vector) AS similarity
  FROM products
 WHERE org_id = $1 AND description_embedding IS NOT NULL
 ORDER BY description_embedding <=> $2::vector
 LIMIT $3`;

// A product code has no meaning to embed, so codes are matched exactly.
export const PRODUCTS_BY_CODE_SQL = `
SELECT sku, name, coalesce(description, '') AS description, list_price::float8 AS list_price
  FROM products
 WHERE org_id = $1 AND upper(sku) = ANY($2::text[])
 ORDER BY sku
 LIMIT $3`;

// Insert or bump the version; the passages of the old version are then deleted and replaced.
export const UPSERT_DOCUMENT_SQL = `
INSERT INTO policy_documents (org_id, document_id, title, version, updated_at)
VALUES ($1, $2, $3, 1, now())
ON CONFLICT (org_id, document_id)
DO UPDATE SET title = EXCLUDED.title, version = policy_documents.version + 1, updated_at = now()
RETURNING version`;

export const DELETE_PASSAGES_SQL = `DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2`;

export const INSERT_PASSAGES_SQL = `
INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
SELECT $1, $2, v.line, v.content, v.embedding::vector
  FROM unnest($3::int[], $4::text[], $5::text[]) AS v(line, content, embedding)`;

export interface PolicyHit {
  document: string;
  title: string;
  version: number;
  line: number;
  text: string;
  similarity: number;
}

export interface PolicySearch {
  abstained: boolean;
  threshold: number;
  /** The best similarity seen, even when it abstained, so a reviewer can see how close it came. */
  bestSimilarity: number | null;
  passages: PolicyHit[];
}

const round = (n: number) => Math.round(n * 1000) / 1000;

/**
 * The three nearest passages of this company's policies, or none and abstained: true when
 * even the nearest is below the threshold (or the company has no policies yet).
 */
export async function searchPolicies(query: Query, orgId: string, vector: readonly number[], threshold: number): Promise<PolicySearch> {
  const rows = await query<{ document_id: string; title: string; version: number; line: number; content: string; similarity: number }>(
    SEARCH_POLICY_SQL,
    [orgId, toSqlVector(vector), SEARCH_LIMIT],
  );
  const best = rows[0]?.similarity ?? null;
  const kept = rows.filter((r) => r.similarity >= threshold);
  return {
    abstained: kept.length === 0,
    threshold,
    bestSimilarity: best === null ? null : round(best),
    passages: kept.map((r) => ({
      document: r.document_id,
      title: r.title,
      version: r.version,
      line: r.line,
      text: r.content,
      similarity: round(r.similarity),
    })),
  };
}

export interface ProductHit {
  sku: string;
  name: string;
  description: string;
  listPrice: number;
  similarity: number;
}

export interface ProductSearch {
  abstained: boolean;
  /** "code": the text named a product code that the company has. "meaning": by description. */
  matchedBy: "code" | "meaning";
  threshold: number;
  products: ProductHit[];
}

/** The words that could be product codes: at least three characters, with a digit in them. */
export function codesIn(text: string): string[] {
  const words = text.toUpperCase().match(/[A-Z0-9]+(?:[-_.\/][A-Z0-9]+)*/g) ?? [];
  return [...new Set(words.filter((w) => w.length >= 3 && /\d/.test(w)))].slice(0, 10);
}

/** The products whose exact code is in the text, or null if it names none that the company has. */
export async function productsByCode(query: Query, orgId: string, text: string, threshold: number, limit: number): Promise<ProductSearch | null> {
  const codes = codesIn(text);
  if (codes.length === 0) return null;
  const rows = await query<{ sku: string; name: string; description: string; list_price: number }>(PRODUCTS_BY_CODE_SQL, [orgId, codes, limit]);
  if (rows.length === 0) return null;
  return {
    abstained: false,
    matchedBy: "code",
    threshold,
    products: rows.map((r) => ({ sku: r.sku, name: r.name, description: r.description, listPrice: r.list_price, similarity: 1 })),
  };
}

export async function searchProducts(
  query: Query,
  orgId: string,
  vector: readonly number[],
  threshold: number,
  limit: number,
): Promise<ProductSearch> {
  const rows = await query<{ sku: string; name: string; description: string; list_price: number; similarity: number }>(
    SEARCH_PRODUCTS_SQL,
    [orgId, toSqlVector(vector), limit],
  );
  const kept = rows.filter((r) => r.similarity >= threshold);
  return {
    abstained: kept.length === 0,
    matchedBy: "meaning",
    threshold,
    products: kept.map((r) => ({
      sku: r.sku,
      name: r.name,
      description: r.description,
      listPrice: r.list_price,
      similarity: round(r.similarity),
    })),
  };
}

export interface StoredDocument {
  document: string;
  title: string;
  version: number;
  rules: number;
}

/**
 * Replaces one document for one company: bump the version, delete the old passages, insert
 * the new ones. The caller runs it inside one forTenant() write transaction, so a failure
 * part-way leaves the previous version untouched, and a reader never sees half a document.
 */
export async function replaceDocument(
  query: Query,
  orgId: string,
  documentId: string,
  title: string,
  passages: readonly PolicyPassage[],
  vectors: readonly number[][],
): Promise<StoredDocument> {
  if (passages.length !== vectors.length) throw new Error("one vector per passage is required");
  const [doc] = await query<{ version: number }>(UPSERT_DOCUMENT_SQL, [orgId, documentId, title]);
  if (!doc) throw new Error("the document upsert returned no row");
  await query(DELETE_PASSAGES_SQL, [orgId, documentId]);
  await query(INSERT_PASSAGES_SQL, [
    orgId,
    documentId,
    passages.map((p) => p.line),
    passages.map((p) => p.content),
    vectors.map((v) => toSqlVector(v)),
  ]);
  return { document: documentId, title, version: doc.version, rules: passages.length };
}
