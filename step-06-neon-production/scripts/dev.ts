/**
 * `npm run dev`: starts `wrangler dev` with the Hyperdrive binding pointed at the
 * step-06-dev branch, as the connector role (stockroom_app), so local runs hit the same
 * row-level security as production.
 *
 * Wrangler reads the local connection string from the environment variable
 * CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE. It holds a password, so it is
 * taken from the git-ignored .env.neon here and never written to wrangler.jsonc.
 * (Locally there is no Hyperdrive pooling or caching: the Worker connects to Neon directly.)
 */
import { spawn } from "node:child_process";
import { connectorUrl, hostOf } from "./lib/neon-env.ts";

const url = connectorUrl("dev");
console.log(`Local Hyperdrive binding -> ${hostOf(url)} as the connector role (value not shown).`);
const child = spawn("npx", ["wrangler", "dev", ...process.argv.slice(2)], {
  stdio: "inherit",
  shell: process.platform === "win32",
  env: { ...process.env, CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: url },
});
child.on("exit", (code) => process.exit(code ?? 0));
