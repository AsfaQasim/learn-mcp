/**
 * Creates or updates this step's Hyperdrive configs, one per tenant database on the step-10
 * (production) branch, each logged in as the connector role, with query caching OFF:
 *
 *   HYPERDRIVE             learn-mcp-step-10-db             -> database stockroom (shared tier)
 *   HYPERDRIVE_ENTERPRISE  learn-mcp-step-10-enterprise-db  -> database stockroom_enterprise
 *
 *   npm run hyperdrive:create -- --confirm-production              # once; prints both IDs for wrangler.jsonc
 *   npm run hyperdrive:update -- <BINDING> <id> --confirm-production  # after rotating the connector password
 *
 * Why caching is off: Hyperdrive's cache keys on the query text, and it cannot see the
 * company set inside the transaction (book lessons 19.9 and 19.10).
 *
 * The connection string is read from .env.neon and handed to wrangler; wrangler's output is
 * filtered here so that only IDs, names and status lines are printed.
 */
import { spawnSync } from "node:child_process";
import { connectorUrl, DEDICATED_DATABASES, guardProduction, hostOf, parseTarget, SHARED_DATABASE, withDatabase } from "./lib/neon-env.ts";

const CONFIGS: Record<string, { name: string; database: string }> = {
  HYPERDRIVE: { name: "learn-mcp-step-10-db", database: SHARED_DATABASE },
  HYPERDRIVE_ENTERPRISE: { name: "learn-mcp-step-10-enterprise-db", database: DEDICATED_DATABASES.HYPERDRIVE_ENTERPRISE! },
};

const args = process.argv.slice(2);
const mode = args[0];
if (mode !== "create" && mode !== "update") throw new Error("Usage: hyperdrive.ts create | update <BINDING> <id>  --confirm-production");
guardProduction("prod", parseTarget(["prod", ...args]).confirmed);
const connector = connectorUrl("prod");
if (new URL(connector).hostname.includes("-pooler")) throw new Error("Hyperdrive needs the DIRECT host, not Neon's pooler.");

function wrangler(wranglerArgs: string[], url: string): number {
  // On Windows the arguments go through cmd.exe, where "&" would split the command.
  const cs = process.platform === "win32" ? `"--connection-string=${url}"` : `--connection-string=${url}`;
  const result = spawnSync("npx", ["wrangler", "hyperdrive", ...wranglerArgs, cs, "--caching-disabled"], {
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  for (const line of `${result.stdout}\n${result.stderr}`.split(/\r?\n/)) {
    const safe = line.replace(/postgres(ql)?:\/\/\S+/gi, "[redacted]");
    if (/"id"|"name"|"binding"|Created|Updated|✅|ERROR|error/i.test(safe) && !/password/i.test(safe)) console.log(safe.trim());
  }
  return result.status ?? 1;
}

let status = 0;
if (mode === "create") {
  for (const [binding, config] of Object.entries(CONFIGS)) {
    const url = withDatabase(connector, config.database);
    console.log(`\n${binding}: ${config.name} -> ${hostOf(url)}/${config.database} as the connector role, caching disabled`);
    status ||= wrangler(["create", config.name], url);
  }
} else {
  const binding = args[1] ?? "";
  const id = args[2] ?? "";
  const config = CONFIGS[binding];
  if (!config || !/^[0-9a-f]{32}$/.test(id)) throw new Error(`Usage: update <${Object.keys(CONFIGS).join("|")}> <id>`);
  status = wrangler(["update", id], withDatabase(connector, config.database));
}
process.exit(status);
