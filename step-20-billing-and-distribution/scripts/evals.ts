/**
 * Does the model pick the right tool? (step 17)
 *
 *   npm run evals -- https://learn-mcp-step-20.<subdomain>.workers.dev          both parts
 *   npm run evals -- <server> --part choice                                     part 1 only
 *   npm run evals -- <server> --set dashboard                                   the 20 prompts of step 19
 *   npm run evals -- <server> --gate                                            fail below evals/pass-rate.json
 *
 * Part 1, choice only. The tool definitions come from the server's own tools/list. Each of the
 * 30 prompts goes to the Claude API with them, and the script reads which tool the model asks
 * for and with which arguments. NOTHING is run, so prompts that would change data are safe.
 *
 * Part 2, live. The prompts marked `live` go to the Claude API with the server attached through
 * the MCP connector, which really runs the tools it calls. Every tool that writes is turned off
 * for this part, whatever the model wants. The connector shows no widgets: check those in the
 * manual pass (evals/RESULTS.md).
 *
 * It signs up a new test user, so it needs no password, and its company starts empty. It COSTS
 * MONEY: it prints the tokens it used and a price. The credential is ANTHROPIC_API_KEY in
 * .dev.vars, or the sign-in of `ant auth login`. Neither is ever printed.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { connect } from "../test/oauth-flow.ts";

const here = path.join(import.meta.dirname, "..");
const args = process.argv.slice(2);
const base = args.find((a) => a.startsWith("http"))?.replace(/\/+$/, "").replace(/\/mcp$/, "");
const part = args.includes("--part") ? args[args.indexOf("--part") + 1] : "both";
if (!base || !["both", "choice", "live"].includes(part ?? "")) {
  console.error("Usage: npm run evals -- <server origin> [--part choice|live]");
  process.exit(2);
}
// EVAL_MODEL compares models. The prices below are for the default one, per million tokens.
const MODEL = process.env.EVAL_MODEL ?? "claude-opus-5-5";
const PRICE = { input: 4, cacheWrite: 5, cacheRead: 0.2, output: 20 };

const Case = z.object({
  id: z.number().int(),
  who: z.enum(["manager", "staff"]),
  prompt: z.string(),
  tool: z.array(z.string()),
  args: z.record(z.string(), z.unknown()).optional(),
  widget: z.string().optional(),
  askFirst: z.boolean().optional(),
  live: z.boolean().optional(),
});
type Case = z.infer<typeof Case>;
const DASHBOARD = args.includes("--set") && args[args.indexOf("--set") + 1] === "dashboard";
const { prompts } = z
  .object({ prompts: z.array(Case).length(DASHBOARD ? 20 : 30) })
  .parse(JSON.parse(readFileSync(path.join(here, DASHBOARD ? "evals/dashboard.json" : "evals/prompts.json"), "utf8")));

const SYSTEM =
  "You are the sales assistant of a small distributor. Today is 2026-12-13. Use the tools for anything about the company. " +
  "If no tool fits the request, say so in one sentence and call none.";

interface ToolInfo {
  name: string;
  description?: string;
  inputSchema: Anthropic.Tool.InputSchema;
  annotations?: { readOnlyHint?: boolean };
}

const id = crypto.randomUUID().slice(0, 8);
const { accessToken } = await connect(fetch, base, { email: `evals-${id}@example.test`, password: crypto.randomUUID(), name: "Eval user" }, { mode: "sign-up" });

async function listTools(): Promise<ToolInfo[]> {
  const _meta = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientCapabilities": {},
    "io.modelcontextprotocol/clientInfo": { name: "stockroom-evals", version: "1.0.0" },
  };
  const response = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/list",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta } }),
  });
  if (!response.ok) throw new Error(`tools/list: HTTP ${response.status}`);
  return ((await response.json()) as { result: { tools: ToolInfo[] } }).result.tools;
}

/** Does `actual` contain everything in `expected`? Text is compared without case. */
function contains(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(expected)) return Array.isArray(actual) && expected.length === actual.length && expected.every((e, i) => contains(actual[i], e));
  if (expected && typeof expected === "object") return !!actual && typeof actual === "object" && Object.entries(expected).every(([k, v]) => contains((actual as Record<string, unknown>)[k], v));
  return typeof expected === "string" && typeof actual === "string" ? expected.toLowerCase() === actual.toLowerCase() : expected === actual;
}

interface Call {
  name: string;
  input: unknown;
}
/** The first call decides: a right tool after a wrong one is still a wrong choice. */
function judge(c: Case, calls: Call[]): string | null {
  const first = calls[0];
  if (c.tool.length === 0) return first ? `called ${first.name}, expected no tool` : null;
  if (!first) return `called no tool, expected ${c.tool.join(" or ")}`;
  if (!c.tool.includes(first.name)) return `called ${first.name}, expected ${c.tool.join(" or ")}`;
  // The arguments belong to the first tool listed: an alternative may take other ones.
  if (c.args && first.name === c.tool[0] && !contains(first.input, c.args)) return `right tool, wrong arguments: ${JSON.stringify(first.input)}`;
  return null;
}

const client = new Anthropic();
const spent = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
function count(usage: { input_tokens: number; output_tokens: number; cache_creation_input_tokens?: number | null; cache_read_input_tokens?: number | null }) {
  spent.input += usage.input_tokens;
  spent.output += usage.output_tokens;
  spent.cacheWrite += usage.cache_creation_input_tokens ?? 0;
  spent.cacheRead += usage.cache_read_input_tokens ?? 0;
}

interface Row {
  c: Case;
  calls: Call[];
  problem: string | null;
}

async function choose(tools: ToolInfo[]): Promise<Row[]> {
  // The definitions are the same for every prompt, so all calls after the first read them from the cache.
  const definitions: Anthropic.Tool[] = tools.map((t, i) => ({
    name: t.name,
    description: t.description ?? "",
    input_schema: t.inputSchema,
    ...(i === tools.length - 1 ? { cache_control: { type: "ephemeral" as const } } : {}),
  }));
  const rows: Row[] = [];
  for (const c of prompts) {
    const reply = await client.messages.create({
      model: MODEL,
      max_tokens: 16_000,
      system: SYSTEM,
      output_config: { effort: "low" },
      tools: definitions,
      messages: [{ role: "user", content: c.prompt }],
    });
    count(reply.usage);
    const calls = reply.content.filter((b) => b.type === "tool_use").map((b) => ({ name: b.name, input: b.input }));
    const problem = reply.stop_reason === "refusal" ? "the model refused" : judge(c, calls);
    rows.push({ c, calls, problem });
    console.log(`${problem ? "FAIL" : "pass"} ${c.id}. ${calls[0]?.name ?? "no tool"}${problem ? `: ${problem}` : ""}`);
  }
  return rows;
}

async function live(tools: ToolInfo[]): Promise<Row[]> {
  const rows: Row[] = [];
  for (const c of prompts.filter((p) => p.live)) {
    const reply = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 16_000,
      betas: ["mcp-client-2025-11-20"],
      system: SYSTEM,
      output_config: { effort: "low" },
      mcp_servers: [{ type: "url", url: `${base}/mcp`, name: "stockroom", authorization_token: accessToken }],
      // Off by default, then on one by one: a tool this list does not know stays off.
      tools: [
        {
          type: "mcp_toolset",
          mcp_server_name: "stockroom",
          default_config: { enabled: false },
          configs: Object.fromEntries(tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => [t.name, { enabled: true }])),
        },
      ],
      messages: [{ role: "user", content: c.prompt }],
    });
    count(reply.usage);
    const calls = reply.content.filter((b) => b.type === "mcp_tool_use").map((b) => ({ name: b.name, input: b.input }));
    const failed = reply.content.some((b) => b.type === "mcp_tool_result" && b.is_error);
    const problem = judge(c, calls) ?? (failed ? "the tool answered with an error" : null);
    rows.push({ c, calls, problem });
    console.log(`${problem ? "FAIL" : "pass"} live ${c.id}. ${calls.map((x) => x.name).join(", ") || "no tool"}${problem ? `: ${problem}` : ""}`);
  }
  return rows;
}

const table = (title: string, rows: Row[]) =>
  rows.length === 0
    ? ""
    : `## ${title}: ${rows.filter((r) => !r.problem).length} of ${rows.length}\n\n| # | Prompt | Expected | Called | Result |\n| --- | --- | --- | --- | --- |\n${rows
        .map(({ c, calls, problem }) => `| ${c.id} | ${c.prompt.split("\n")[0]} | ${c.tool.join(" or ") || "no tool"} | ${calls.map((x) => x.name).join(", ") || "no tool"} | ${problem ?? "pass"} |`)
        .join("\n")}\n`;

const tools = await listTools();
const chosen = part === "live" ? [] : await choose(tools);
const ran = part === "choice" ? [] : await live(tools);
const dollars = (Object.keys(PRICE) as (keyof typeof PRICE)[]).reduce((sum, k) => sum + (spent[k] * PRICE[k]) / 1_000_000, 0);
const cost = MODEL === "claude-opus-5-5" ? `about $${dollars.toFixed(2)}` : "see the price list for this model";
const summary = `Model ${MODEL}, ${tools.length} tools, ${new Date().toISOString().slice(0, 10)}. Tokens: ${spent.input} input, ${spent.cacheWrite} written to the cache, ${spent.cacheRead} read from it, ${spent.output} output: ${cost}.`;
writeFileSync(path.join(here, "evals/automated.md"), `# Automated eval run\n\n${summary}\n\n${table("Choice only", chosen)}\n${table("Live, through the MCP connector", ran)}`);
console.log(`\n${summary}\nWritten to evals/automated.md`);

// Step 18: the release gate. With --gate, the run fails only when fewer prompts pass than in the
// last accepted run (evals/pass-rate.json); raise that number in a commit of its own.
const all = [...chosen, ...ran];
const rate = all.length === 0 ? 0 : all.filter((r) => !r.problem).length / all.length;
if (args.includes("--gate")) {
  const { minimum } = z.object({ minimum: z.number().min(0).max(1) }).parse(JSON.parse(readFileSync(path.join(here, "evals/pass-rate.json"), "utf8")));
  console.log(`Pass rate ${(rate * 100).toFixed(1)}%, minimum ${(minimum * 100).toFixed(1)}%`);
  process.exitCode = rate < minimum ? 1 : 0;
} else {
  process.exitCode = rate < 1 ? 1 : 0;
}
