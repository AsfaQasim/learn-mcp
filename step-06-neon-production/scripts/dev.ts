/**
 * `npm run dev`: starts `cf dev` with the Hyperdrive binding pointed at the
 * step-06-dev branch, as the connector role (stockroom_app), so local runs hit the same
 * row-level security as production.
 *
 * The dev server reads the local connection string from the environment variable
 * CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE. It holds a password, so it is
 * taken from the git-ignored .env.neon here and never written to cloudflare.config.ts.
 * (Locally there is no Hyperdrive pooling or caching: the Worker connects to Neon directly.)
 */
import { spawn } from "node:child_process";
import { connectorUrl, hostOf } from "./lib/neon-env.ts";

const url = connectorUrl("dev");
console.log(`Local Hyperdrive binding -> ${hostOf(url)} as the connector role (value not shown).`);
const child = spawn(process.execPath, ["node_modules/cf/bin/cf", "dev", "--port", "8787", ...process.argv.slice(2)], {
  stdio: "inherit",
  env: { ...process.env, CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: url },
});
child.on("exit", (code) => process.exit(code ?? 0));
