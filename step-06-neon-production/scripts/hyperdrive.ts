/**
 * Creates or updates this step's Hyperdrive config, for the step-06 (production)
 * branch, logged in as the connector role, with query caching OFF:
 *
 *   HYPERDRIVE  learn-mcp-step-06-db  -> the step-06 branch's database
 *
 *   npm run hyperdrive:create -- --confirm-production              # once; prints the ID for cloudflare.config.ts
 *   npm run hyperdrive:update -- <id> --confirm-production  # after rotating the connector password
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
import { connectorUrl, guardProduction, hostOf, parseTarget } from "./lib/neon-env.ts";

const args = process.argv.slice(2);
const mode = args[0];
if (mode !== "create" && mode !== "update") throw new Error("Usage: hyperdrive.ts create|update [<id>] --confirm-production");
guardProduction("prod", parseTarget(["prod", ...args]).confirmed);
const connector = new URL(connectorUrl("prod"));
if (connector.hostname.includes("-pooler")) throw new Error("Hyperdrive needs the DIRECT host, not Neon's pooler.");
const password = decodeURIComponent(connector.password);

const NAME = "learn-mcp-step-06-db";

function cf(cfArgs: string[]): number {
  const body = {
    name: NAME,
    origin: {
      scheme: "postgresql",
      host: connector.hostname,
      port: Number(connector.port || 5432),
      database: connector.pathname.slice(1),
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

let status: number;
if (mode === "create") {
  console.log(`HYPERDRIVE: ${NAME} -> ${hostOf(connector.toString())} as the connector role, caching disabled`);
  status = cf(["create"]);
} else {
  const id = args[1] ?? "";
  if (!/^[0-9a-f]{32}$/.test(id)) throw new Error("Pass the Hyperdrive config ID to update.");
  status = cf(["edit", id]);
}
process.exit(status);
