/**
 * `npm run dev`: starts `cf dev` with the Hyperdrive binding pointed at the
 * shared-dev branch, as the connector role (stockroom_app).
 *
 * The dev server reads each local connection string from CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING>.
 * They hold a password, so they come from the git-ignored .env.neon, never cloudflare.config.ts.
 */
import { spawn } from "node:child_process";
import { connectorUrl, hostOf, SHARED_DATABASE, withDatabase } from "./lib/neon-env.ts";

const url = connectorUrl("dev");
const env: Record<string, string> = { CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: withDatabase(url, SHARED_DATABASE) };
console.log(`Local Hyperdrive bindings -> ${hostOf(url)} (${Object.keys(env).length} databases) as the connector role (values not shown).`);
const child = spawn(process.execPath, ["node_modules/cf/bin/cf", "dev", "--port", "8787", ...process.argv.slice(2)], {
  stdio: "inherit",
  env: { ...process.env, ...env },
});
child.on("exit", (code) => process.exit(code ?? 0));
