import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach } from "vitest";
import { newCaller } from "./callers";
import { setDefaultToken } from "./mcp";

// The auth database starts empty in each test file's runtime: apply the same
// migrations as production (idempotent, tracked in d1_migrations).
beforeAll(async () => {
  await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
});

// Every test runs as a brand-new user, signed up through the real OAuth flow.
// Their notes prefix (org:<orgId>:user:<userId>:note:) is empty, so no test
// depends on another's notes, without wiping the auth database between tests.
beforeEach(async () => {
  const caller = await newCaller("default");
  setDefaultToken(caller.accessToken);
});
