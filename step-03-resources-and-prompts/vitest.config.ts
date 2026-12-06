import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs every test inside the Workers runtime (workerd), using this step's wrangler
// config. The NOTES binding is a local KV emulation, never the deployed namespace.
export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
  test: {
    // Empties local KV before each test.
    setupFiles: ["./test/setup.ts"],
    // One test file at a time: each file starts its own workerd runtime, and two
    // at once crashed on a machine that was low on memory.
    fileParallelism: false,
    // The first request in a file loads the MCP SDK and Zod into a fresh runtime
    // (about 3 s here, more when the machine is paging), so allow for that cold start.
    testTimeout: 30_000,
  },
});
