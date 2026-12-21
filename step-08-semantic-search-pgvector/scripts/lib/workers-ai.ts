import { checkVectors, EMBEDDING_MODEL, EmbeddingError, THRESHOLDS, type Embedder } from "../../src/embed.ts";

/**
 * bge-m3 through the Workers AI REST API, for the scripts that run on your machine
 * (`npm run embed`, `npm run eval:retrieval -- --real`). The Worker itself uses the AI binding.
 *
 * The token and account ID come from the git-ignored .env.ai (template: .env.ai.example).
 * They are named WORKERS_AI_*, not CLOUDFLARE_API_TOKEN, because the Cloudflare CLI would pick up a
 * CLOUDFLARE_API_TOKEN for deploys too, and this token should only be able to run Workers AI.
 * Neither value is ever printed.
 */
const BATCH = 50;

export function restEmbedder(): Embedder {
  const token = process.env.WORKERS_AI_API_TOKEN;
  const account = process.env.WORKERS_AI_ACCOUNT_ID;
  if (!token || !account) {
    throw new Error("Set WORKERS_AI_API_TOKEN and WORKERS_AI_ACCOUNT_ID in .env.ai (copy .env.ai.example), or pass --test-embedder.");
  }
  if (!/^[a-f0-9]{32}$/.test(account)) throw new Error("WORKERS_AI_ACCOUNT_ID must be the 32-character account ID from the Cloudflare dashboard.");
  const url = `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${EMBEDDING_MODEL}`;

  return {
    mode: "real",
    model: EMBEDDING_MODEL,
    threshold: THRESHOLDS.real,
    async embed(texts) {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += BATCH) {
        const batch = texts.slice(i, i + BATCH);
        const response = await fetch(url, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ text: batch }),
        });
        // Only the status is reported: the body of an auth error is not useful and is not printed.
        if (!response.ok) throw new EmbeddingError(`Workers AI answered HTTP ${response.status}. Check the token's Workers AI permission and the account ID.`);
        const body = (await response.json()) as { result?: unknown };
        out.push(...checkVectors(body.result, batch.length));
      }
      return out;
    },
  };
}
