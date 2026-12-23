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

const SUBDOMAIN = "asfaqasim145.workers.dev";

export const environments = {
  development: {
    worker: "learn-mcp-step-21-dev",
    origin: "http://localhost:8787",
    domains: [],
    // Local simulations: these IDs name nothing on Cloudflare, so a deploy of this mode fails.
    d1: "00000000-0000-4000-8000-000000000021",
    hyperdrive: "00000000000000000000000000000021",
    rateLimitNamespace: "2103",
  },
  staging: {
    worker: "learn-mcp-step-21-staging",
    origin: `https://learn-mcp-step-21-staging.${SUBDOMAIN}`,
    domains: [],
    d1: "1ebde591-8cf4-48e0-96c9-93a65bf9b552",
    hyperdrive: "90a35a9ed5b84266b5190b0abcfdd6e3",
    rateLimitNamespace: "2102",
  },
  production: {
    worker: "learn-mcp-step-21",
    // With a custom domain, change both lines together, for example:
    //   origin: "https://mcp.example.com", domains: ["mcp.example.com"]
    origin: `https://learn-mcp-step-21.${SUBDOMAIN}`,
    domains: [],
    d1: "c789f2b0-50ed-454d-9f47-47cffe50af16",
    // The first config (90a35a9e...) serves staging since 23 Dec. Production needs its own:
    // npm run hyperdrive:create -- --confirm-production, then its ID here.
    hyperdrive: "REPLACE_WITH_STEP_21_PRODUCTION_HYPERDRIVE_ID",
    rateLimitNamespace: "2101",
  },
} satisfies Record<string, Environment>;

/** The environment of a mode. Anything that is not a deployed mode is development. */
export function environmentFor(mode: string | undefined): Environment {
  return mode === "production" || mode === "staging" ? environments[mode] : environments.development;
}
