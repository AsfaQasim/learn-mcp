/**
 * The three environments (step 18). Each has its own Worker, sign-in database, KV namespace,
 * Neon branch, Hyperdrive configs, queues, Workflow, Durable Objects and secrets, so a mistake
 * in staging can never touch a customer's data in production.
 *
 *   development  this computer only (cf dev, tests). Neon branch shared-dev. Never deployed.
 *   staging      learn-mcp-step-18-staging, Neon branch step-18-staging
 *   production   learn-mcp-step-18, Neon branch step-18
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
    worker: "learn-mcp-step-18-dev",
    origin: "http://localhost:8787",
    domains: [],
    // Local simulations: these IDs name nothing on Cloudflare, so a deploy of this mode fails.
    d1: "00000000-0000-4000-8000-000000000018",
    kv: "00000000000000000000000000000018",
    hyperdrive: "00000000000000000000000000000018",
    hyperdriveEnterprise: "00000000000000000000000000000019",
    rateLimitNamespace: "1803",
    dailySweep: true,
  },
  staging: {
    worker: "learn-mcp-step-18-staging",
    origin: `https://learn-mcp-step-18-staging.${SUBDOMAIN}`,
    domains: [],
    d1: "REPLACE_WITH_STEP_18_STAGING_D1_ID",
    kv: "REPLACE_WITH_STEP_18_STAGING_KV_ID",
    hyperdrive: "REPLACE_WITH_STEP_18_STAGING_HYPERDRIVE_ID",
    hyperdriveEnterprise: "REPLACE_WITH_STEP_18_STAGING_ENTERPRISE_HYPERDRIVE_ID",
    rateLimitNamespace: "1802",
    dailySweep: false,
  },
  production: {
    worker: "learn-mcp-step-18",
    // With a custom domain, change both lines together, for example:
    //   origin: "https://mcp.example.com", domains: ["mcp.example.com"]
    origin: `https://learn-mcp-step-18.${SUBDOMAIN}`,
    domains: [],
    d1: "REPLACE_WITH_STEP_18_D1_ID",
    kv: "REPLACE_WITH_STEP_18_KV_ID",
    hyperdrive: "REPLACE_WITH_STEP_18_HYPERDRIVE_ID",
    hyperdriveEnterprise: "REPLACE_WITH_STEP_18_ENTERPRISE_HYPERDRIVE_ID",
    rateLimitNamespace: "1801",
    dailySweep: true,
  },
} satisfies Record<string, Environment>;

/** The environment of a mode. Anything that is not a deployed mode is development. */
export function environmentFor(mode: string | undefined): Environment {
  return mode === "production" || mode === "staging" ? environments[mode] : environments.development;
}
