import { describe, expect, it } from "vitest";
import { envelopeOf, tenantKey, tenantObjectName, type TenantContext } from "../../src/tenant";

/** The tenant-scoped helpers every later step uses for KV keys, Durable Objects and messages. */

const ctx: TenantContext = { orgId: "org_A-1", userId: "user_9", role: "member", tier: "shared", requestId: "req-1" };

describe("tenantKey", () => {
  it("always starts with the company", () => {
    expect(tenantKey(ctx, "settings")).toBe("org:org_A-1:settings");
    expect(tenantKey(ctx, "cache", "report.2026-06")).toBe("org:org_A-1:cache:report.2026-06");
  });

  it("refuses a part that could forge another company's prefix, and an empty key", () => {
    expect(() => tenantKey(ctx, "x:org:other:settings")).toThrow(/invalid key part/);
    expect(() => tenantKey(ctx, "")).toThrow(/invalid key part/);
    expect(() => tenantKey(ctx, "a/b")).toThrow(/invalid key part/);
    expect(() => tenantKey(ctx)).toThrow(/at least one part/);
  });

  it("refuses a malformed company id", () => {
    expect(() => tenantKey({ orgId: "a:b" }, "settings")).toThrow(/invalid tenant id/);
    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow(/invalid tenant id/);
  });

  it("two companies can never produce the same key", () => {
    // "a" + ["b","c"] and "ab" + ["c"] differ because ':' separates every part.
    expect(tenantKey({ orgId: "a" }, "b", "c")).not.toBe(tenantKey({ orgId: "ab" }, "c"));
    expect(tenantKey({ orgId: "acme" }, "settings")).not.toBe(tenantKey({ orgId: "acme2" }, "settings"));
  });
});

describe("tenantObjectName and the envelope", () => {
  it("names a Durable Object from the verified company and user only", () => {
    expect(tenantObjectName(ctx)).toBe("org:org_A-1:user:user_9");
    expect(() => tenantObjectName({ orgId: "org", userId: "u:x" })).toThrow(/invalid tenant id/);
  });

  it("the envelope carries exactly company, user and request, never the role or tier", () => {
    expect(envelopeOf(ctx)).toEqual({ orgId: "org_A-1", userId: "user_9", requestId: "req-1" });
  });
});
