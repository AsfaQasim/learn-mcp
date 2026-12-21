/**
 * The three environments. Each has its own Worker, sign-in database, Neon
 * branch, Hyperdrive config, Durable Objects and secrets, so a mistake
 * in staging can never touch a customer's data in production.
 *
 *   development  this computer only (cf dev, tests). Neon branch shared-dev. Never deployed.
 *   staging      learn-mcp-step-21-staging, Neon branch step-21-staging
 *   production   learn-mcp-step-21, Neon branch step-21
 *
 * Only names and IDs are here. Secrets are set per Worker with
 *   npx cf workers secrets update <NAME> --worker <worker name>
 */
export interface Environment {
  worker: string;
  /** The public origin: the OAuth issuer and, with /mcp, the token audience. */
  origin: string;
  /** Custom domains that cf deploy attaches. Empty: the free workers.dev address. */
  domains: string[];
  d1: string;
  hyperdrive: string;
  rateLimitNamespace: string;
}

const SUBDOMAIN = "asfaqasim-mcp2.workers.dev";

export const environments = {
  development: {
    worker: "learn-mcp-step-21-dev",
    origin: "http://localhost:8787",
    domains: [],
    // Local simulations: these IDs name nothing on Cloudflare, so a deploy of this mode fails.
    d1: "00000000-0000-0000-0000-000000000021",
    hyperdrive: "00000000000000000000000000000021",
    rateLimitNamespace: "2103",
  },
  staging: {
    worker: "learn-mcp-step-21-staging",
    origin: `https://learn-mcp-step-21-staging.${SUBDOMAIN}`,
    domains: [],
    d1: "REPLACE_WITH_STEP_21_STAGING_D1_ID",
    hyperdrive: "REPLACE_WITH_STEP_21_STAGING_HYPERDRIVE_ID",
    rateLimitNamespace: "2102",
  },
  production: {
    worker: "learn-mcp-step-21",
    // With a custom domain, change both lines together, for example:
    //   origin: "https://mcp.example.com", domains: ["mcp.example.com"]
    origin: `https://learn-mcp-step-21.${SUBDOMAIN}`,
    domains: [],
    d1: "REPLACE_WITH_STEP_21_D1_ID",
    hyperdrive: "REPLACE_WITH_STEP_21_HYPERDRIVE_ID",
    rateLimitNamespace: "2101",
  },
} satisfies Record<string, Environment>;

/** The environment of a mode. Anything that is not a deployed mode is development. */
export function environmentFor(mode: string | undefined): Environment {
  return mode === "production" || mode === "staging" ? environments[mode] : environments.development;
}
