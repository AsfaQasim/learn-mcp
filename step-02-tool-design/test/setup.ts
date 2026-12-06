import { reset } from "cloudflare:test";
import { beforeEach } from "vitest";

// Start every test with empty local KV, so no test depends on another's notes.
// This is Miniflare's local emulation: tests never touch a Cloudflare namespace.
beforeEach(async () => {
  await reset();
});
