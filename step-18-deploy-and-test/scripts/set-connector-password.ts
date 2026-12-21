/**
 * Turns on LOGIN for the connector role (stockroom_app) on one branch, with a new random
 * password, and writes the connector's connection string to the git-ignored .env.neon as
 * NEON_DEV_APP_URL or NEON_PROD_APP_URL. The password is never printed.
 *
 *   npm run neon:connector -- dev
 *   npm run neon:connector -- prod --confirm-production
 *
 * Run it after the migrations (0005 creates the role). Running it again rotates the
 * password: update Hyperdrive afterwards (npm run hyperdrive:update) for prod.
 *
 * Why a script and not the Neon console: a role created or reset in the console joins
 * neon_superuser and gets BYPASSRLS. Here the role was created in SQL (0005) with
 * NOBYPASSRLS, and this script only sets its password.
 */
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import pg from "pg";
import { BRANCH, CONNECTOR_ROLE, directUrl, guardProduction, hostOf, parseTarget } from "./lib/neon-env.ts";

const { target, confirmed } = parseTarget(process.argv.slice(2));
guardProduction(target, confirmed);

const ownerUrl = directUrl(target);
// 32 random bytes: far above Neon's minimum password strength for roles made in SQL.
const password = randomBytes(32).toString("base64url");

const client = new pg.Client({ connectionString: ownerUrl });
client.on("error", (error) => console.error(`connection error: ${error.message.replace(/postgres(ql)?:\/\/\S+/g, "[redacted]")}`));
await client.connect();
try {
  const { rows } = await client.query<{ rolbypassrls: boolean; rolsuper: boolean }>(
    "SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = $1",
    [CONNECTOR_ROLE],
  );
  const role = rows[0];
  if (!role) throw new Error(`Role ${CONNECTOR_ROLE} does not exist on ${BRANCH[target]}: run npm run neon:migrate -- ${target} first.`);
  // Never hand out a password for a role that could skip row-level security.
  if (role.rolbypassrls || role.rolsuper) throw new Error(`Role ${CONNECTOR_ROLE} has BYPASSRLS or SUPERUSER: refusing to enable it.`);
  // ALTER ROLE cannot take a bound parameter; escapeLiteral quotes the value safely.
  await client.query(`ALTER ROLE ${CONNECTOR_ROLE} WITH LOGIN PASSWORD ${client.escapeLiteral(password)}`);
} finally {
  await client.end();
}

// Same host and database as the owner's direct string, with the connector's credentials.
const app = new URL(ownerUrl);
app.username = CONNECTOR_ROLE;
app.password = password;
const name = { dev: "NEON_DEV_APP_URL", staging: "NEON_STAGING_APP_URL", prod: "NEON_PROD_APP_URL" }[target];
const lines = readFileSync(".env.neon", "utf8")
  .split(/\r?\n/)
  .filter((line) => line !== "" && !line.startsWith(`${name}=`));
writeFileSync(".env.neon", [...lines, `${name}=${app.toString()}`, ""].join("\n"));
console.log(`${CONNECTOR_ROLE} can now log in on ${BRANCH[target]} (${hostOf(ownerUrl)}). ${name} written to .env.neon (value not shown).`);
