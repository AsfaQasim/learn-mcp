/**
 * Measures retrieval on evals/retrieval.json:
 *
 *   npm run eval:retrieval                     test embedder (no network): what CI runs
 *   npm run eval:retrieval -- --real           bge-m3 through Workers AI (token in .env.ai)
 *   npm run eval:retrieval -- --real --sweep   also show the scores at other thresholds
 *   npm run eval:retrieval -- --update-baseline   record the current scores as the bar
 *
 * It reports two numbers:
 * - found in the top three: for questions the policies answer, the expected document and
 *   line is among the (at most three) passages returned above the threshold;
 * - correct abstentions: for questions they don't answer, nothing is returned.
 * It exits with an error if either number is below evals/baseline.json for this embedder,
 * so a change to the splitter, the embedded text, the threshold or the policies that makes
 * retrieval worse fails CI.
 *
 * It uses the same splitter, embedded text, embedder and threshold as the Worker, and ranks
 * in memory by cosine similarity: the same order as pgvector's <=> (cosine distance). The SQL
 * itself, under row-level security, is covered by the vitest suite (test/search.spec.ts).
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { cosine, testEmbedder, type Embedder } from "../src/embed.ts";
import { passageText, splitPolicy } from "../src/policy-text.ts";
import { restEmbedder } from "./lib/workers-ai.ts";

const root = path.join(import.meta.dirname, "..");
const args = process.argv.slice(2);
const embedder: Embedder = args.includes("--real") ? restEmbedder() : testEmbedder;
const thresholdArg = args.includes("--threshold") ? Number(args[args.indexOf("--threshold") + 1]) : undefined;
if (thresholdArg !== undefined && !(thresholdArg >= 0 && thresholdArg <= 1)) throw new Error("--threshold must be between 0 and 1");
const threshold = thresholdArg ?? embedder.threshold;

const QuestionSet = z.object({
  questions: z.array(
    z.object({
      company: z.enum(["standard", "strict"]),
      question: z.string().min(3),
      expect: z.union([z.literal("abstain"), z.object({ document: z.string(), line: z.number().int().positive() })]),
    }),
  ),
});
const Baseline = z.record(z.string(), z.object({ foundInTop3: z.number(), correctAbstentions: z.number(), threshold: z.number() }));

const { questions } = QuestionSet.parse(JSON.parse(readFileSync(path.join(root, "evals", "retrieval.json"), "utf8")));
const baselineFile = path.join(root, "evals", "baseline.json");
const baseline = Baseline.parse(JSON.parse(readFileSync(baselineFile, "utf8")));

interface Passage {
  document: string;
  line: number;
  vector: number[];
}

/** One company's passages, embedded exactly as `npm run embed` embeds them. */
async function loadCompany(set: string): Promise<Passage[]> {
  const dir = path.join(root, "db", "policies", set);
  const passages: Omit<Passage, "vector">[] = [];
  const texts: string[] = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".md")).sort()) {
    const doc = splitPolicy(readFileSync(path.join(dir, file), "utf8"));
    for (const p of doc.passages) {
      passages.push({ document: file.replace(/\.md$/, ""), line: p.line });
      texts.push(passageText(doc.title, p.content));
    }
  }
  const vectors = await embedder.embed(texts);
  return passages.map((p, i) => ({ ...p, vector: vectors[i]! }));
}

const companies = {
  standard: await loadCompany("standard"),
  strict: await loadCompany("strict"),
};
const questionVectors = await embedder.embed(questions.map((q) => q.question));

// The three nearest passages of the asker's company only, with their similarity.
const ranked = questions.map((q, i) =>
  companies[q.company]
    .map((p) => ({ document: p.document, line: p.line, similarity: cosine(questionVectors[i]!, p.vector) }))
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, 3),
);

function score(at: number) {
  let found = 0;
  let abstained = 0;
  const rows = questions.map((q, i) => {
    const kept = ranked[i]!.filter((r) => r.similarity >= at);
    const top = ranked[i]![0]!;
    let ok: boolean;
    if (q.expect === "abstain") {
      ok = kept.length === 0;
      if (ok) abstained++;
    } else {
      const want = q.expect;
      ok = kept.some((r) => r.document === want.document && r.line === want.line);
      if (ok) found++;
    }
    return { q, ok, kept: kept.length, best: top.similarity, top: `${top.document}:${top.line}` };
  });
  return { found, abstained, rows };
}

const answerable = questions.filter((q) => q.expect !== "abstain").length;
const abstainable = questions.length - answerable;
const result = score(threshold);

console.log(`Retrieval eval: ${questions.length} questions, embedder ${embedder.model} (${embedder.mode}), threshold ${threshold}\n`);
for (const r of result.rows) {
  const expect = r.q.expect === "abstain" ? "abstain" : `${r.q.expect.document}:${r.q.expect.line}`;
  console.log(
    `${r.ok ? "PASS" : "FAIL"}  [${r.q.company}] expect ${expect.padEnd(15)} best ${r.top.padEnd(15)} ${r.best.toFixed(3)}  kept ${r.kept}  ${r.q.question}`,
  );
}
console.log(`\nFound in the top three: ${result.found}/${answerable}`);
console.log(`Correct abstentions:    ${result.abstained}/${abstainable}`);

if (args.includes("--sweep")) {
  console.log("\nthreshold  found  abstained");
  for (let t = 0.1; t <= 0.85; t += 0.05) {
    const s = score(t);
    console.log(`${t.toFixed(2).padStart(9)}  ${String(s.found).padStart(5)}  ${String(s.abstained).padStart(9)}`);
  }
}

if (args.includes("--update-baseline")) {
  baseline[embedder.mode] = { foundInTop3: result.found, correctAbstentions: result.abstained, threshold };
  writeFileSync(baselineFile, `${JSON.stringify(baseline, null, 2)}\n`);
  console.log(`\nBaseline for ${embedder.mode} updated in evals/baseline.json.`);
  process.exit(0);
}

const bar = baseline[embedder.mode];
if (!bar) {
  console.log(`\nNo baseline for ${embedder.mode} yet: run again with --update-baseline to record one.`);
  process.exit(0);
}
const dropped = result.found < bar.foundInTop3 || result.abstained < bar.correctAbstentions;
console.log(`Baseline (${embedder.mode}): found ${bar.foundInTop3}, abstentions ${bar.correctAbstentions}, threshold ${bar.threshold}`);
if (dropped) {
  console.error("\nFAILED: retrieval dropped below the baseline.");
  process.exit(1);
}
console.log("OK: at or above the baseline.");
