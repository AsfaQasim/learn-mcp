/**
 * Level 4 of verification: compares this server's answers with the business oracle.
 *
 *   npm run oracle -- <server origin> --seed dev|staging|prod
 *
 * The oracle is verification/oracle.md: questions whose answers YOU worked out another way.
 * This script signs up two new test users through the real sign-in, gives their companies the
 * sample data, calls each tool over MCP and compares the structured result. It writes
 * verification/comparison.md and ends with exit code 1 on any mismatch or blank answer.
 * It never fills in an answer, and never prints a token, password or connection string.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import pg from "pg";
import { connect } from "../test/oauth-flow.ts";
import { directUrl, guardProduction, SHARED_DATABASE, withDatabase, type Target } from "./lib/neon-env.ts";
import { seedCompany } from "./lib/seed.ts";

interface Case { id: string; who: string; question: string; tool: string; args: Record<string, unknown>; read: string; answer: string }

/** One table row of oracle.md is one case. Columns: #, asked as, question, call, read, answer, how. */
export function readCases(markdown: string): Case[] {
  return markdown.split(/\r?\n/).flatMap((line) => {
    const cells = line.split("|").slice(1, -1).map((c) => c.trim());
    const call = /^`([a-z_]+) (\{.*\})`$/.exec(cells[3] ?? "");
    if (cells.length !== 7 || !call) return [];
    return [{ id: cells[0]!, who: cells[1]!, question: cells[2]!, tool: call[1]!, args: JSON.parse(call[2]!) as Record<string, unknown>, read: cells[4]!.replace(/`/g, ""), answer: cells[5]! }];
  });
}

/** Follows a path such as rows.0.revenue. A path that does not exist gives undefined. */
export const valueAt = (data: unknown, path: string): unknown =>
  path.split(".").reduce<unknown>((value, key) => (value as Record<string, unknown> | null | undefined)?.[key], data);

/** The match rule: numbers exact to the cent, text exact except for capital letters. "refused" means an error. */
export function matches(answer: string, value: unknown, isError: boolean): boolean {
  if (answer.toLowerCase() === "refused") return isError;
  if (isError || value === undefined || value === null) return false;
  if (typeof value === "number") {
    const plain = answer.replace(/,/g, "");
    return /^-?\d+(\.\d+)?$/.test(plain) && Math.round(Number(plain) * 100) === Math.round(value * 100);
  }
  return String(value).toLowerCase() === answer.toLowerCase();
}

async function call(base: string, token: string, name: string, args: Record<string, unknown>) {
  const response = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": name, authorization: `Bearer ${token}` },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name, arguments: args, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "oracle", version: "1.0.0" } } },
    }),
  });
  // A 401 or 500 is a broken run, not an answer: it must never count as "refused".
  if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);
  const reply = (await response.json()) as { result?: { isError?: boolean; content?: { text?: string }[]; structuredContent?: unknown }; error?: { message: string } };
  const text = reply.result?.content?.[0]?.text ?? reply.error?.message ?? "";
  if (/not available right now/i.test(text)) throw new Error(`${name}: the database was not available. Run this again.`);
  return { isError: !!reply.error || reply.result?.isError === true, data: reply.result?.structuredContent, text };
}

async function main(argv: string[]) {
  const base = (argv[0] ?? "").replace(/\/+$/, "").replace(/\/mcp$/, "");
  const target = argv[argv.indexOf("--seed") + 1] as Target;
  if (!/^https?:/.test(base) || !argv.includes("--seed") || !["dev", "staging", "prod"].includes(target)) throw new Error("Usage: npm run oracle -- <server origin> --seed dev|staging|prod");
  guardProduction(target, argv.includes("--confirm-production"));
  if (existsSync(".env.neon")) process.loadEnvFile(".env.neon");

  const cases = readCases(readFileSync("verification/oracle.md", "utf8"));
  if (cases.length === 0) throw new Error("verification/oracle.md has no cases.");

  const signUp = async (name: string) => {
    const id = crypto.randomUUID().slice(0, 8);
    const { accessToken } = await connect((url, init) => fetch(url, init), base, { email: `oracle-${name}-${id}@example.test`, password: `pw-${crypto.randomUUID()}`, name: `Oracle ${name} ${id}` }, { mode: "sign-up" });
    const claims = JSON.parse(Buffer.from(accessToken.split(".")[1] ?? "", "base64url").toString()) as { org_id: string };
    return { token: accessToken, orgId: claims.org_id };
  };
  const a = await signUp("a");
  await new Promise((done) => setTimeout(done, 4_000)); // the sign-in rate limit
  const b = await signUp("b");
  // Two companies with different products, so a leak between them is easy to see.
  const client = new pg.Client({ connectionString: withDatabase(directUrl(target), SHARED_DATABASE) });
  client.on("error", () => {});
  await client.connect();
  try {
    await seedCompany(client, a.orgId, "grocer");
    await seedCompany(client, b.orgId, "pharmacy");
  } finally {
    await client.end();
  }

  const lines: string[] = [];
  let failed = 0;
  for (const c of cases) {
    if (c.answer === "") {
      failed++;
      lines.push(`| ${c.id} | ${c.question} | (blank) | not compared | NOT FILLED IN |`);
      console.log(`BLANK     ${c.id}  ${c.question}`);
      continue;
    }
    const reply = await call(base, c.who === "B" ? b.token : a.token, c.tool, c.args);
    const value = valueAt(reply.data, c.read);
    const ok = matches(c.answer, value, reply.isError);
    if (!ok) failed++;
    const shown = reply.isError ? `refused: ${reply.text.split("\n")[0]!.slice(0, 80)}` : value === undefined ? "nothing at that path" : JSON.stringify(value);
    lines.push(`| ${c.id} | ${c.question} | ${c.answer} | ${shown.replace(/\|/g, "/")} | ${ok ? "match" : "**MISMATCH**"} |`);
    console.log(`${ok ? "MATCH    " : "MISMATCH "} ${c.id}  oracle ${c.answer}, server ${shown}`);
  }
  const summary = `${cases.length - failed} of ${cases.length} cases match`;
  writeFileSync("verification/comparison.md", [`# Oracle comparison`, "", `${new Date().toISOString()}, ${base}: ${summary}.`, "", "| # | Question | Oracle | Server | Result |", "| --- | --- | --- | --- | --- |", ...lines, ""].join("\n"));
  console.log(`\n${summary}. Written to verification/comparison.md`);
  process.exitCode = failed === 0 ? 0 : 1;
}

if (import.meta.main) await main(process.argv.slice(2));
