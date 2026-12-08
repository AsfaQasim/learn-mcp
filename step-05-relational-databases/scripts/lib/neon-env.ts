/**
 * Picks a Neon connection string from .env.neon (loaded with node --env-file)
 * for the target named on the command line. The value is never printed: only
 * the host, so you can see which branch a script is about to touch.
 *
 * Branches: `dev` is step-05-dev (experiments and tests); `prod` is
 * step-05-prod, a fresh branch from main that only production migrations touch.
 */

export type Target = "dev" | "prod";

const BRANCH: Record<Target, string> = { dev: "step-05-dev", prod: "step-05-prod" };

export function parseTarget(argv: string[]): { target: Target; confirmed: boolean } {
  const target = argv.find((a) => a === "dev" || a === "prod");
  if (!target) {
    throw new Error("Name the branch: `dev` (step-05-dev) or `prod` (step-05-prod). Example: npm run neon:migrate -- dev");
  }
  return { target, confirmed: argv.includes("--confirm-production") };
}

const isSet = (value: string | undefined): value is string => !!value && !value.includes("USER:PASSWORD");

/**
 * The DIRECT connection string (migrations and scripts need a real session, not
 * the pooler). Neon's direct and pooled strings differ only by "-pooler" in the
 * host, so when only the pooled string is in .env.neon the direct one is derived.
 */
export function directUrl(target: Target): string {
  const prefix = target === "dev" ? "NEON_DEV" : "NEON_PROD";
  const direct = process.env[`${prefix}_DIRECT_URL`];
  const pooled = process.env[`${prefix}_POOLED_URL`];
  let url: URL;
  if (isSet(direct)) {
    url = new URL(direct);
  } else if (isSet(pooled)) {
    url = new URL(pooled);
  } else {
    throw new Error(`${prefix}_POOLED_URL (or ${prefix}_DIRECT_URL) is not set in .env.neon for ${BRANCH[target]}. See .env.neon.example.`);
  }
  url.hostname = url.hostname.replace("-pooler", "");
  return url.toString();
}

/** Only the host, for logs. Never the user name or password. */
export const hostOf = (url: string) => new URL(url).hostname;

/** Refuses to touch production without an explicit flag, so a typo cannot migrate it. */
export function guardProduction(target: Target, confirmed: boolean): void {
  if (target === "prod" && !confirmed) {
    throw new Error(`This touches the PRODUCTION branch (${BRANCH.prod}). Re-run with --confirm-production once you have approval.`);
  }
}
