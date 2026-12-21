import { bindings, defineConfig, exports, triggers } from "cf/config";
import { environmentFor } from "./environments.ts";

// The Worker's whole configuration, once per mode. `cf deploy --mode staging` and
// `cf deploy --mode production` each get a complete configuration with their own names and IDs
// (environments.ts); nothing is shared or merged between them. Every other mode (cf dev, the
// tests, cf workers types) is development, which exists only on this computer.
// Nothing here is a secret: IDs only name resources.
export default defineConfig(({ mode }) => {
  const e = environmentFor(mode);
  return {
  // The capstone lives on the first Cloudflare account: steps 11 to 15 use all 10 free Hyperdrive
  // configs of the second one, and this product needs only one for each environment. Pinning the
  // account makes a command run with the wrong sign-in fail instead of deploying elsewhere.
  accountId: "e957a54f63d1bdb86a588a958e646f37",
  worker: {
    // Each step deploys as its own Worker, so earlier steps stay live while graded.
    name: e.worker,
    ...(e.domains.length > 0 ? { domains: e.domains } : {}),
    entrypoint: "src/index.ts",
    // The newest date that the installed runtime supports (the step was made one day later, and the
    // tests cannot start with a date that the runtime does not know). No Node.js compatibility flag is needed: it is
    // on by default for compatibility dates from 2026-08-04.
    compatibilityDate: "2026-12-15",
    env: {
      // The Worker's public origin. Better Auth uses it as the OAuth issuer base, and the MCP
      // resource (the token audience) is this URL plus /mcp. Local dev overrides it in .dev.vars.
      BETTER_AUTH_URL: bindings.text(e.origin),
      // Signs sessions and encrypts the token signing key. Only its name is here; the value is
      // uploaded with the first deploy, so no request can ever run without it.
      BETTER_AUTH_SECRET: bindings.secret(),
      // Which service sends the verification email (src/email.ts). "none" until one is set up:
      // invitations then can't be accepted, because no address can be verified.
      EMAIL_PROVIDER: bindings.text("none"),
      // Seals the confirmations of destructive tools (src/confirm.ts). A key of its own,
      // so it can be changed at any time: only confirmations of the last five minutes are lost.
      CONFIRMATION_KEY: bindings.secret(),
      // 120 calls a minute per user and company, reads included (src/guard.ts). Changes
      // keep their own, exact limit of 20 a minute in the user's UserState object.
      CALL_LIMIT: bindings.rateLimit({ namespace: e.rateLimitNamespace, simple: { limit: 120, period: 60 } }),
      // D1 holds auth data only: users, sessions, companies, members, invitations, OAuth
      // clients, tokens and signing keys. Its migrations are in migrations/ (db:migrate:*).
      AUTH_DB: bindings.d1({ name: `${e.worker}-auth`, id: e.d1 }),
      // Business data lives in Neon, reached ONLY through Hyperdrive, as the connector role
      // (stockroom_app: no BYPASSRLS, no schema rights), with query caching OFF: its cache sees the
      // text of a query and not which company the transaction is for.
      HYPERDRIVE: bindings.hyperdrive({ id: e.hyperdrive }),
      // One object per user and company (src/user-state.ts): order draft, changes of the last
      // minute, used confirmations.
      USER_STATE: bindings.durableObject({ worker: e.worker, exportName: "UserState" }),
    },
    // Every log line and every trace is kept (three days on the free plan). Query strings
    // are removed, because the sign-in pages carry OAuth parameters in theirs.
    observability: { enabled: true, headSamplingRate: 1, redactQueryString: true, logs: { enabled: true }, traces: { enabled: true, headSamplingRate: 1 } },
    // SQLite-backed storage: the only kind on Workers Free. This entry creates the class
    // (it replaces Wrangler's `migrations` list).
    exports: {
      UserState: exports.durableObject({ storage: "sqlite" }),
    },
  },
};
});
