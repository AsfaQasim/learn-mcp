import { z } from "zod";

/**
 * Embeddings: text in, 1,024 numbers out, so that texts with similar meaning get vectors
 * that point in similar directions (cosine similarity close to 1).
 *
 * Two embedders share one interface:
 * - "real": bge-m3 on Workers AI, through the Worker's AI binding (or, in the Node scripts,
 *   the Workers AI REST API: scripts/lib/workers-ai.ts). This is the measured model.
 * - "test": a deterministic word-hashing embedder with no network. Unit tests and CI use it,
 *   so they need no Cloudflare login and give the same numbers on every run. It matches
 *   shared words, not meaning, so its scores say nothing about bge-m3's quality: they only
 *   prove the pipeline (split, embed, store, search, threshold, abstain) works.
 *
 * This file imports nothing from the Worker, so the Node scripts (embed, eval) use it as is.
 */

export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const DIMENSIONS = 1024;

export const EMBEDDINGS_MODES = ["real", "test"] as const;
export type EmbeddingsMode = (typeof EMBEDDINGS_MODES)[number];

/**
 * Below this cosine similarity a search abstains: no passage is close enough to trust.
 * Each embedder has its own scale, so each has its own threshold. The real one is a
 * starting value until `npm run eval:retrieval -- --real` has been run and tuned
 * (NOTES.md records the chosen value and why).
 */
export const THRESHOLDS: Record<EmbeddingsMode, number> = { real: 0.5, test: 0.2 };

export interface Embedder {
  mode: EmbeddingsMode;
  model: string;
  threshold: number;
  /** One vector per text, in order. Throws EmbeddingError rather than return a wrong-sized vector. */
  embed(texts: readonly string[]): Promise<number[][]>;
}

/** The model failed or answered in the wrong shape. Its message is safe to log. */
export class EmbeddingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbeddingError";
  }
}

const VectorSchema = z.array(z.number().refine(Number.isFinite, "not a finite number")).length(DIMENSIONS);
const ResultSchema = z.object({ data: z.array(VectorSchema) });

/**
 * Checks a bge-m3 result: exactly one vector per text, each of exactly 1,024 finite numbers.
 * Fails loudly, because a wrong-sized vector would either be refused by the vector(1024)
 * column or, worse, compared against vectors from another model.
 */
export function checkVectors(raw: unknown, expected: number): number[][] {
  const parsed = ResultSchema.safeParse(raw);
  if (!parsed.success) {
    throw new EmbeddingError(`The embeddings model returned an unexpected shape (expected ${DIMENSIONS} numbers per text).`);
  }
  if (parsed.data.data.length !== expected) {
    throw new EmbeddingError(`The embeddings model returned ${parsed.data.data.length} vectors for ${expected} texts.`);
  }
  return parsed.data.data;
}

// bge-m3 takes a batch of texts in one call; small batches keep each call well inside its limits.
const BATCH = 50;

/** bge-m3 through the Worker's AI binding. */
export function aiEmbedder(ai: Ai): Embedder {
  return {
    mode: "real",
    model: EMBEDDING_MODEL,
    threshold: THRESHOLDS.real,
    async embed(texts) {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += BATCH) {
        const batch = texts.slice(i, i + BATCH);
        let raw: unknown;
        try {
          raw = await ai.run(EMBEDDING_MODEL, { text: [...batch] });
        } catch {
          throw new EmbeddingError("The embeddings model is not available right now.");
        }
        out.push(...checkVectors(raw, batch.length));
      }
      return out;
    },
  };
}

// ---------------------------------------------------------------------------------------
// The deterministic test embedder
// ---------------------------------------------------------------------------------------

const STOPWORDS = new Set(
  (
    "a an and are as at be by can do does for from has have how i if in is it its may me my no not of on or our " +
    "so than that the their them then there they this to up us was we what when which who will with you your any"
  ).split(" "),
);

/** A crude suffix strip, so "returns" and "returned" land in the same bucket as "return". */
function stem(word: string): string {
  for (const suffix of ["ing", "ed", "es", "s"]) {
    if (word.length > suffix.length + 2 && word.endsWith(suffix)) return word.slice(0, -suffix.length);
  }
  return word;
}

/** FNV-1a: a tiny, stable string hash (the same bucket for the same word on every machine). */
function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/** Words to buckets: each kept word adds 1 to its bucket, then the vector is scaled to length 1. */
export function testVector(text: string): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  for (const word of words) {
    if (STOPWORDS.has(word)) continue;
    vector[fnv1a(stem(word)) % DIMENSIONS]! += 1;
  }
  const length = Math.hypot(...vector);
  // A text with no kept words still needs a non-zero vector: cosine with a zero vector is undefined.
  if (length === 0) {
    vector[0] = 1;
    return vector;
  }
  return vector.map((v) => v / length);
}

export const testEmbedder: Embedder = {
  mode: "test",
  model: "test-word-hash",
  threshold: THRESHOLDS.test,
  async embed(texts) {
    return texts.map(testVector);
  },
};

/**
 * The embedder this Worker uses, from its EMBEDDINGS_MODE variable. An unknown value fails
 * closed (an error), rather than quietly searching with the wrong model.
 */
export function embedderFor(env: { AI: Ai; EMBEDDINGS_MODE: string }): Embedder {
  if (env.EMBEDDINGS_MODE === "real") return aiEmbedder(env.AI);
  if (env.EMBEDDINGS_MODE === "test") return testEmbedder;
  throw new EmbeddingError(`EMBEDDINGS_MODE must be "real" or "test".`);
}

/** Cosine similarity of two vectors of the same length (used by the eval; Postgres uses <=>). */
export function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

/** A vector as pgvector's text input, '[0.1,0.2,...]', sent as a query parameter cast with ::vector. */
export function toSqlVector(vector: readonly number[]): string {
  if (vector.length !== DIMENSIONS || !vector.every(Number.isFinite)) {
    throw new EmbeddingError(`A vector must have ${DIMENSIONS} finite numbers.`);
  }
  return `[${vector.join(",")}]`;
}
