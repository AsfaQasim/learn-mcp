/**
 * Creates or updates this step's Hyperdrive configs, one per tenant database on the step-19
 * (production) branch, each logged in as the connector role, with query caching OFF:
 *
 *   HYPERDRIVE             learn-mcp-step-19-db             -> database stockroom (shared tier)
 *   HYPERDRIVE_ENTERPRISE  learn-mcp-step-19-enterprise-db  -> database stockroom_enterprise
 *
 *   npm run hyperdrive:create -- --confirm-production              # once; prints both IDs for cloudflare.config.ts
 *   npm run hyperdrive:create -- --staging                        # the same for staging
 *   npm run hyperdrive:update -- <BINDING> <id> --confirm-production  # after rotating the connector password
 *
 * YOU run this in your own terminal, not your coding agent: the request holds a database password.
 *
 * Why caching is off: Hyperdrive's cache keys on the query text, and it cannot see the
 * company set inside the transaction (book lessons 19.9 and 19.10).
 *
 * The password is read from .env.neon and handed straight to cf (no shell in between); cf's
 * output is filtered here so that only IDs, names and errors are printed.
 */
import { spawnSync } from "node:child_process";
import { connectorUrl, DEDICATED_DATABASES, guardProduction, hostOf, parseTarget, SHARED_DATABASE, withDatabase } from "./lib/neon-env.ts";

const args = process.argv.slice(2);
// Step 18: `--staging` works on the staging branch and the staging configs; without it, production.
const target = args.includes("--staging") ? "staging" : "prod";
const prefix = target === "staging" ? "learn-mcp-step-19-staging" : "learn-mcp-step-19";
const CONFIGS: Record<string, { name: string; database: string }> = {
  HYPERDRIVE: { name: `${prefix}-db`, database: SHARED_DATABASE },
  HYPERDRIVE_ENTERPRISE: { name: `${prefix}-enterprise-db`, database: DEDICATED_DATABASES.HYPERDRIVE_ENTERPRISE! },
};

const mode = args[0];
if (mode !== "create" && mode !== "update") throw new Error("Usage: hyperdrive.ts create | update <BINDING> <id>  --confirm-production");
guardProduction(target, parseTarget([target, ...args]).confirmed);
const connector = new URL(connectorUrl(target));
if (connector.hostname.includes("-pooler")) throw new Error("Hyperdrive needs the DIRECT host, not Neon's pooler.");
const password = decodeURIComponent(connector.password);

function cf(cfArgs: string[], config: { name: string; database: string }): number {
  const body = {
    name: config.name,
    origin: {
      scheme: "postgresql",
      host: connector.hostname,
      port: Number(connector.port || 5432),
      database: config.database,
      user: decodeURIComponent(connector.username),
      password,
    },
    caching: { disabled: true },
  };
  // cf is started through Node directly, so no shell can split or log the request.
  const result = spawnSync(process.execPath, ["node_modules/cf/bin/cf", "hyperdrive", ...cfArgs, "--body", JSON.stringify(body)], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const output = `${result.stdout}\n${result.stderr}`.replaceAll(password, "[redacted]").replace(/postgres(ql)?:\/\/\S+/gi, "[redacted]");
  for (const line of output.split(/\r?\n/)) {
    if (result.status !== 0 || /^\s*"(id|name|disabled)"/.test(line)) console.log(line.trim());
  }
  return result.status ?? 1;
}

let status = 0;
if (mode === "create") {
  for (const [binding, config] of Object.entries(CONFIGS)) {
    console.log(`\n${binding}: ${config.name} -> ${hostOf(withDatabase(connector.toString(), config.database))}/${config.database} as the connector role, caching disabled`);
    status ||= cf(["create"], config);
  }
} else {
  const binding = args[1] ?? "";
  const id = args[2] ?? "";
  const config = CONFIGS[binding];
  if (!config || !/^[0-9a-f]{32}$/.test(id)) throw new Error(`Usage: update <${Object.keys(CONFIGS).join("|")}> <id>`);
  status = cf(["edit", id], config);
}
process.exit(status);
