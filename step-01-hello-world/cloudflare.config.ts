import { defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "learn-mcp-step-01",
    entrypoint: "src/index.ts",
    compatibilityDate: "2026-12-05",
  },
});
