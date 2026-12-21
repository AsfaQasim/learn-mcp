import { describe, expect, it } from "vitest";
import { environmentFor, environments } from "../environments";
import { isEventsQueue } from "../src/event-delivery";
import { isDeadLetterQueue } from "../src/queue";

/** Step 18: no resource is shared between environments, and an unknown mode never means production. */
describe("the three environments", () => {
  it("share no Worker, origin, database, namespace, Hyperdrive config or rate limit", () => {
    const all = Object.values(environments);
    for (const key of ["worker", "origin", "d1", "kv", "rateLimitNamespace"] as const) {
      expect(new Set(all.map((e) => e[key])).size, key).toBe(all.length);
    }
    const hyperdrives = all.flatMap((e) => [e.hyperdrive, e.hyperdriveEnterprise]);
    expect(new Set(hyperdrives).size).toBe(hyperdrives.length);
  });

  it("treats every mode but staging and production as development", () => {
    expect(environmentFor("production").worker).toBe("learn-mcp-step-19");
    expect(environmentFor("staging").worker).toBe("learn-mcp-step-19-staging");
    for (const mode of [undefined, "", "test", "development", "Production", "prod"]) {
      expect(environmentFor(mode)).toBe(environments.development);
    }
  });

  it("recognises its queues in every environment", () => {
    for (const { worker } of Object.values(environments)) {
      expect(isEventsQueue(`${worker}-events`)).toBe(true);
      expect(isDeadLetterQueue(`${worker}-order-imports-dlq`)).toBe(true);
      // The import queue itself is neither: its messages must be imported, not failed.
      expect(isEventsQueue(`${worker}-order-imports`)).toBe(false);
      expect(isDeadLetterQueue(`${worker}-order-imports`)).toBe(false);
    }
  });
});
