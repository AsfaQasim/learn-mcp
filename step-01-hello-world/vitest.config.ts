import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs every test inside the Workers runtime (workerd), using cloudflare.config.ts.
export default defineConfig({
  plugins: [cloudflareTest({ config: true })],
  test: {
    // One test file at a time: each file starts its own workerd runtime, and two
    // at once crashed on a machine that was low on memory. With two files, it
    // costs only a few seconds.
    fileParallelism: false,
    // The first request in a file loads the MCP SDK and Zod into a fresh runtime
    // (about 3 s here, more when the machine is paging), so allow for that cold start.
    testTimeout: 30_000,
  },
});
