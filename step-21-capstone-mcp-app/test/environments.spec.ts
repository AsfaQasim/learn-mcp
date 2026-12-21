import { describe, expect, it } from "vitest";
import { environmentFor, environments } from "../environments";

/** No resource is shared between environments, and an unknown mode never means production. */
describe("the three environments", () => {
  it("share no Worker, origin, sign-in database, Hyperdrive config or rate limit", () => {
    const all = Object.values(environments);
    for (const key of ["worker", "origin", "d1", "hyperdrive", "rateLimitNamespace"] as const) {
      expect(new Set(all.map((e) => e[key])).size, key).toBe(all.length);
    }
  });

  it("treats every mode but staging and production as development", () => {
    expect(environmentFor("production").worker).toBe("learn-mcp-step-21");
    expect(environmentFor("staging").worker).toBe("learn-mcp-step-21-staging");
    for (const mode of [undefined, "", "test", "development", "Production", "prod"]) {
      expect(environmentFor(mode)).toBe(environments.development);
    }
  });
});
