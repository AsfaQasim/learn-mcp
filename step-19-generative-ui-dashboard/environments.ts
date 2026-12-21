/**
 * The three environments (step 18). Each has its own Worker, sign-in database, KV namespace,
 * Neon branch, Hyperdrive configs, queues, Workflow, Durable Objects and secrets, so a mistake
 * in staging can never touch a customer's data in production.
 *
 *   development  this computer only (cf dev, tests). Neon branch shared-dev. Never deployed.
 *   staging      learn-mcp-step-19-staging, Neon branch step-19-staging
 *   production   learn-mcp-step-19, Neon branch step-19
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
  kv: string;
  hyperdrive: string;
  hyperdriveEnterprise: string;
  rateLimitNamespace: string;
  /** The daily outbox sweep. A free account has five cron triggers, so only production has one. */
  dailySweep: boolean;
}

const SUBDOMAIN = "asfaqasim-mcp2.workers.dev";

export const environments = {
  development: {
    worker: "learn-mcp-step-19-dev",
    origin: "http://localhost:8787",
    domains: [],
    // Local simulations: these IDs name nothing on Cloudflare, so a deploy of this mode fails.
    d1: "00000000-0000-0000-0000-000000000019",
    kv: "00000000000000000000000000000019",
    hyperdrive: "00000000000000000000000000000019",
    hyperdriveEnterprise: "00000000000000000000000000001904",
    rateLimitNamespace: "1903",
    dailySweep: true,
  },
  staging: {
    worker: "learn-mcp-step-19-staging",
    origin: `https://learn-mcp-step-19-staging.${SUBDOMAIN}`,
    domains: [],
    d1: "REPLACE_WITH_STEP_19_STAGING_D1_ID",
    kv: "REPLACE_WITH_STEP_19_STAGING_KV_ID",
    hyperdrive: "REPLACE_WITH_STEP_19_STAGING_HYPERDRIVE_ID",
    hyperdriveEnterprise: "REPLACE_WITH_STEP_19_STAGING_ENTERPRISE_HYPERDRIVE_ID",
    rateLimitNamespace: "1902",
    dailySweep: false,
  },
  production: {
    worker: "learn-mcp-step-19",
    // With a custom domain, change both lines together, for example:
    //   origin: "https://mcp.example.com", domains: ["mcp.example.com"]
    origin: `https://learn-mcp-step-19.${SUBDOMAIN}`,
    domains: [],
    d1: "REPLACE_WITH_STEP_19_D1_ID",
    kv: "REPLACE_WITH_STEP_19_KV_ID",
    hyperdrive: "REPLACE_WITH_STEP_19_HYPERDRIVE_ID",
    hyperdriveEnterprise: "REPLACE_WITH_STEP_19_ENTERPRISE_HYPERDRIVE_ID",
    rateLimitNamespace: "1901",
    dailySweep: true,
  },
} satisfies Record<string, Environment>;

/** The environment of a mode. Anything that is not a deployed mode is development. */
export function environmentFor(mode: string | undefined): Environment {
  return mode === "production" || mode === "staging" ? environments[mode] : environments.development;
}
