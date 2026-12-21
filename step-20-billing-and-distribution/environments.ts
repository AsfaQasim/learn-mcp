/**
 * The three environments (step 18). Each has its own Worker, sign-in database, KV namespace,
 * Neon branch, Hyperdrive configs, queues, Workflow, Durable Objects and secrets, so a mistake
 * in staging can never touch a customer's data in production.
 *
 *   development  this computer only (cf dev, tests). Neon branch shared-dev. Never deployed.
 *   staging      learn-mcp-step-20-staging, Neon branch step-20-staging
 *   production   learn-mcp-step-20, Neon branch step-20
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
  /** Step 20: "off" hides plans and payment links, for a listing that may not sell in the chat. */
  upgradeLinks: "on" | "off";
  /** The daily outbox sweep. A free account has five cron triggers, so only production has one. */
  dailySweep: boolean;
}

const SUBDOMAIN = "asfaqasim-mcp2.workers.dev";

export const environments = {
  development: {
    worker: "learn-mcp-step-20-dev",
    origin: "http://localhost:8787",
    domains: [],
    // Local simulations: these IDs name nothing on Cloudflare, so a deploy of this mode fails.
    d1: "00000000-0000-0000-0000-000000000020",
    kv: "00000000000000000000000000000020",
    hyperdrive: "00000000000000000000000000000020",
    hyperdriveEnterprise: "00000000000000000000000000002004",
    rateLimitNamespace: "2003",
    upgradeLinks: "on",
    dailySweep: true,
  },
  staging: {
    worker: "learn-mcp-step-20-staging",
    origin: `https://learn-mcp-step-20-staging.${SUBDOMAIN}`,
    domains: [],
    d1: "REPLACE_WITH_STEP_20_STAGING_D1_ID",
    kv: "REPLACE_WITH_STEP_20_STAGING_KV_ID",
    hyperdrive: "REPLACE_WITH_STEP_20_STAGING_HYPERDRIVE_ID",
    hyperdriveEnterprise: "REPLACE_WITH_STEP_20_STAGING_ENTERPRISE_HYPERDRIVE_ID",
    rateLimitNamespace: "2002",
    upgradeLinks: "on",
    dailySweep: false,
  },
  production: {
    worker: "learn-mcp-step-20",
    // With a custom domain, change both lines together, for example:
    //   origin: "https://mcp.example.com", domains: ["mcp.example.com"]
    origin: `https://learn-mcp-step-20.${SUBDOMAIN}`,
    domains: [],
    d1: "REPLACE_WITH_STEP_20_D1_ID",
    kv: "REPLACE_WITH_STEP_20_KV_ID",
    hyperdrive: "REPLACE_WITH_STEP_20_HYPERDRIVE_ID",
    hyperdriveEnterprise: "REPLACE_WITH_STEP_20_ENTERPRISE_HYPERDRIVE_ID",
    rateLimitNamespace: "2001",
    upgradeLinks: "on",
    dailySweep: true,
  },
} satisfies Record<string, Environment>;

/** The environment of a mode. Anything that is not a deployed mode is development. */
export function environmentFor(mode: string | undefined): Environment {
  return mode === "production" || mode === "staging" ? environments[mode] : environments.development;
}
