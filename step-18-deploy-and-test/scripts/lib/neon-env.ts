/**
 * Picks a Neon connection string from .env.neon (loaded with node --env-file)
 * for the target named on the command line. The value is never printed: only
 * the host, so you can see which branch a script is about to touch.
 *
 * Branches (second Neon project, learn-mcp-2): `dev` is shared-dev (the project's root
 * branch, shared one step at a time; experiments, `npm run dev` and every test run);
 * `prod` is step-18 (made from step-17), the branch the deployed Worker reaches
 * through Hyperdrive; `staging` is step-18-staging, the same for the staging Worker (step 18).
 *
 * Two roles per branch:
 *   owner     (neondb_owner, NEON_*_POOLED_URL)  migrations and seed scripts only
 *   connector (stockroom_app, NEON_*_APP_URL)     what the Worker uses: written by
 *             scripts/set-connector-password.ts, never typed by hand
 */

export type Target = "dev" | "staging" | "prod";

export const BRANCH: Record<Target, string> = { dev: "shared-dev", staging: "step-18-staging", prod: "step-18" };
export const CONNECTOR_ROLE = "stockroom_app";

export function parseTarget(argv: string[]): { target: Target; confirmed: boolean } {
  const target = argv.find((a) => a === "dev" || a === "staging" || a === "prod");
  if (!target) {
    throw new Error("Name the branch: `dev` (shared-dev), `staging` (step-18-staging) or `prod` (step-18). Example: npm run neon:migrate -- dev");
  }
  return { target, confirmed: argv.includes("--confirm-production") };
}

const isSet = (value: string | undefined): value is string => !!value && !value.includes("USER:PASSWORD");
const prefixOf = (target: Target) => ({ dev: "NEON_DEV", staging: "NEON_STAGING", prod: "NEON_PROD" })[target];

/**
 * The owner's DIRECT connection string (migrations and scripts need a real session, not
 * the pooler). Neon's direct and pooled strings differ only by "-pooler" in the host, so
 * when only the pooled string is in .env.neon the direct one is derived.
 */
export function directUrl(target: Target): string {
  const prefix = prefixOf(target);
  const direct = process.env[`${prefix}_DIRECT_URL`];
  const pooled = process.env[`${prefix}_POOLED_URL`];
  let url: URL;
  if (isSet(direct)) {
    url = new URL(direct);
  } else if (isSet(pooled)) {
    url = new URL(pooled);
  } else {
    throw new Error(`${prefix}_POOLED_URL is not set in .env.neon for ${BRANCH[target]}. See .env.neon.example.`);
  }
  url.hostname = url.hostname.replace("-pooler", "");
  return url.toString();
}

/** The connector role's DIRECT connection string (Hyperdrive pools it, so it must not be Neon's pooler). */
export function connectorUrl(target: Target): string {
  const name = `${prefixOf(target)}_APP_URL`;
  const value = process.env[name];
  if (!isSet(value)) {
    throw new Error(`${name} is not set in .env.neon. Run: npm run neon:connector -- ${target}${target === "prod" ? " --confirm-production" : ""}`);
  }
  return value;
}

/** Only the host, for logs. Never the user name or password. */
export const hostOf = (url: string) => new URL(url).hostname;

/** Refuses to touch production without an explicit flag, so a typo cannot migrate it. */
export function guardProduction(target: Target, confirmed: boolean): void {
  if (target === "prod" && !confirmed) {
    throw new Error(`This touches the PRODUCTION branch (${BRANCH.prod}). Re-run with --confirm-production once you have approval.`);
  }
}

/**
 * Step 08: the tenant databases on each branch. `stockroom` is the shared database (most
 * companies, row-level security); each dedicated company has its own database on the same
 * branch, reached by its own Hyperdrive binding. The names are fixed here, never input.
 */
export const SHARED_DATABASE = "stockroom";
export const DEDICATED_DATABASES: Record<string, string> = { HYPERDRIVE_ENTERPRISE: "stockroom_enterprise" };
export const ALL_DATABASES = [SHARED_DATABASE, ...Object.values(DEDICATED_DATABASES)];

/** The same connection string, pointed at another database on the same branch. */
export function withDatabase(url: string, database: string): string {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(database)) throw new Error(`invalid database name ${database}`);
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}
