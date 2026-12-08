/**
 * Creates or updates this step's Hyperdrive config, learn-mcp-step-06-db, in front of the
 * step-06 (production) branch, logged in as the connector role, with query caching OFF.
 *
 *   npm run hyperdrive:create -- --confirm-production   # once; prints the ID for wrangler.jsonc
 *   npm run hyperdrive:update -- <id> --confirm-production  # after rotating the connector password
 *
 * Why caching is off: Hyperdrive's cache keys on the query text, and it cannot see the
 * company set inside the transaction. Two companies running the same SQL could be handed
 * each other's cached rows (book lesson 19.9 and 19.10).
 *
 * The connection string is read from .env.neon and passed to wrangler in its arguments;
 * wrangler's output is filtered here so that only the config ID and name are printed.
 */
import { spawnSync } from "node:child_process";
import { connectorUrl, guardProduction, hostOf, parseTarget } from "./lib/neon-env.ts";

const NAME = "learn-mcp-step-06-db";
const args = process.argv.slice(2);
const mode = args[0];
if (mode !== "create" && mode !== "update") throw new Error("Usage: hyperdrive.ts create|update [<id>] --confirm-production");
guardProduction("prod", parseTarget(["prod", ...args]).confirmed);

const url = connectorUrl("prod");
if (new URL(url).hostname.includes("-pooler")) throw new Error("Hyperdrive needs the DIRECT host, not Neon's pooler.");

// On Windows the arguments go through cmd.exe, where "&" in the query string would split
// the command, so the connection string is wrapped in double quotes there.
const cs = process.platform === "win32" ? `"--connection-string=${url}"` : `--connection-string=${url}`;
const wranglerArgs =
  mode === "create"
    ? ["wrangler", "hyperdrive", "create", NAME, cs, "--caching-disabled"]
    : ["wrangler", "hyperdrive", "update", args[1] ?? "", cs, "--caching-disabled"];
if (mode === "update" && !/^[0-9a-f]{32}$/.test(args[1] ?? "")) throw new Error("Pass the Hyperdrive config ID to update.");

const result = spawnSync("npx", wranglerArgs, { encoding: "utf8", shell: process.platform === "win32" });
const output = `${result.stdout}\n${result.stderr}`;
// Print only lines that cannot hold the password: IDs, names, status and errors.
for (const line of output.split(/\r?\n/)) {
  const safe = line.replace(/postgres(ql)?:\/\/\S+/gi, "[redacted]");
  if (/"id"|"name"|"binding"|Created|Updated|✅|ERROR|error/i.test(safe) && !/password/i.test(safe)) console.log(safe.trim());
}
console.log(`Origin: ${hostOf(url)} as the connector role, caching disabled.`);
process.exit(result.status ?? 1);
