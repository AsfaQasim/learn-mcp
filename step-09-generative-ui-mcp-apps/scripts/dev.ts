/**
 * `npm run dev`: starts `wrangler dev` with both Hyperdrive bindings pointed at the
 * step-09-dev branch, as the connector role (stockroom_app): HYPERDRIVE at the shared
 * `stockroom` database and HYPERDRIVE_ENTERPRISE at `stockroom_enterprise`.
 *
 * Wrangler reads each local connection string from CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING>.
 * They hold a password, so they come from the git-ignored .env.neon, never wrangler.jsonc.
 */
import { spawn } from "node:child_process";
import { connectorUrl, DEDICATED_DATABASES, hostOf, SHARED_DATABASE, withDatabase } from "./lib/neon-env.ts";

const url = connectorUrl("dev");
const env: Record<string, string> = { CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: withDatabase(url, SHARED_DATABASE) };
for (const [binding, database] of Object.entries(DEDICATED_DATABASES)) {
  env[`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}`] = withDatabase(url, database);
}
console.log(`Local Hyperdrive bindings -> ${hostOf(url)} (${Object.keys(env).length} databases) as the connector role (values not shown).`);
const child = spawn("npx", ["wrangler", "dev", ...process.argv.slice(2)], {
  stdio: "inherit",
  shell: process.platform === "win32",
  env: { ...process.env, ...env },
});
child.on("exit", (code) => process.exit(code ?? 0));
