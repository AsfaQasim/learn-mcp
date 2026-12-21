import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// Builds the Worker from cloudflare.config.ts, for `cf dev` and `cf deploy`.
export default defineConfig({
  plugins: [cloudflare()],
});
