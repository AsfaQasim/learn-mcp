import { bindings, defineConfig, exports } from "cf/config";

// The test receiver for step 15's webhooks: its own small Worker, as a customer's server would be.
// It reaches none of the MCP server's data. Deploy it with `npm run receiver:deploy`.
export default defineConfig({
  accountId: "d1d3e012ff010f5bd9dee78c034d0562",
  worker: {
    name: "learn-mcp-step-18-receiver",
    entrypoint: "src/index.ts",
    compatibilityDate: "2026-12-14",
    env: {
      // The secret the subscriber chooses: whsec_ and 32 random bytes. Uploaded with the deploy.
      WEBHOOK_SECRET: bindings.secret(),
      INBOX: bindings.durableObject({ worker: "learn-mcp-step-18-receiver", exportName: "Inbox" }),
    },
    exports: { Inbox: exports.durableObject({ storage: "sqlite" }) },
  },
});
