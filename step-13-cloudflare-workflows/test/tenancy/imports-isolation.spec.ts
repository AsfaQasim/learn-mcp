import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { startImport, type ImportMessage } from "../../src/imports";
import { handleQueue } from "../../src/queue";
import { placementOf, tenantData, type TenantContext } from "../../src/tenant";
import { newCaller, type Caller } from "../callers";
import { asCaller, callTool, textOf } from "../mcp";
import { peekClaims } from "../oauth-flow";
import { loadTinyCompany, orgOf, withTestDb } from "../pg";
import { copyDemoData } from "../../scripts/lib/seed";

/**
 * Step 12 cross-tenant checks for background work. A queue message has no token, so the
 * tenant envelope is all the consumer has. These tests forge and cross envelopes:
 *   A  shared tier, B  dedicated tier (its own database).
 */

let A: Caller;
let B: Caller;
const held: Record<"a" | "b", { importId: string; messages: ImportMessage[] }> = {} as never;

const contextOf = (caller: Caller, tier: "shared" | "dedicated"): TenantContext => ({
  orgId: orgOf(caller),
  userId: String(peekClaims(caller.accessToken).sub),
  role: "admin",
  tier,
  requestId: "isolation",
});

/** Starts a real two-row import, but catches its messages so the test delivers them. */
async function hold(ctx: TenantContext) {
  const messages: ImportMessage[] = [];
  const catcher = { sendBatch: async (batch: Iterable<{ body: unknown }>) => void messages.push(...[...batch].map((m) => m.body as ImportMessage)) };
  const rows = [1, 2].map((rowNo) => ({ rowNo, cells: ["2025-03-14", "1", "SKU-001", "1", "77.77"] }));
  const { importId } = await startImport(tenantData(env, ctx, await placementOf(env, ctx.orgId)), catcher as unknown as Pick<Queue, "sendBatch">, ctx, rows);
  return { importId, messages };
}

async function deliver(body: ImportMessage) {
  const batch = createMessageBatch("learn-mcp-step-13-order-imports", [{ id: "m", timestamp: new Date(), attempts: 1, body }]);
  await handleQueue(batch, env);
  return getQueueResult(batch, createExecutionContext());
}

async function withEnterpriseDb<T>(work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: env.TEST_ENTERPRISE_DATABASE_URL });
  client.on("error", () => {});
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}

const IMPORTED = "SELECT count(*)::int AS n FROM order_items WHERE org_id = $1 AND unit_price = 77.77";
const importedInShared = (orgId: string) => withTestDb(async (c) => (await c.query<{ n: number }>(IMPORTED, [orgId])).rows[0]!.n);
const importedInDedicated = (orgId: string) => withEnterpriseDb(async (c) => (await c.query<{ n: number }>(IMPORTED, [orgId])).rows[0]!.n);

beforeAll(async () => {
  A = await newCaller("import-a");
  B = await newCaller("import-b");
  await loadTinyCompany(orgOf(A));
  await withTestDb(async (c) => {
    await c.query("BEGIN");
    await c.query("SELECT set_config('app.tenant_id', $1, true)", [orgOf(B)]);
    await c.query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'dedicated', 'HYPERDRIVE_ENTERPRISE')", [orgOf(B)]);
    await c.query("COMMIT");
  });
  await withEnterpriseDb((c) => copyDemoData(c, orgOf(B)));
  held.a = await hold(contextOf(A, "shared"));
  held.b = await hold(contextOf(B, "dedicated"));
}, 180_000);

describe("a queue message cannot cross companies", () => {
  it("an import ID under another company's or another user's envelope is not found, and nothing is written", async () => {
    const [a, b] = [held.a.messages[0]!, held.b.messages[0]!];
    for (const forged of [
      { ...a, importId: b.importId }, // A's envelope, B's import
      { ...b, importId: a.importId }, // B's envelope, A's import
    ]) {
      const result = await deliver(forged);
      expect(result.explicitAcks).toEqual(["m"]);
    }
    // A's user in B's company: not a member there, so the consumer refuses the work, but it may
    // only stop imports of the envelope's own user. B's import must stay untouched.
    await deliver({ ...b, tenant: { ...a.tenant, orgId: orgOf(B) } });
    expect(await importedInShared(orgOf(A))).toBe(0);
    expect(await importedInDedicated(orgOf(B))).toBe(0);
    for (const [caller, importId] of [[A, a.importId], [B, b.importId]] as const) {
      const reply = await callTool(1, "get_import_status", { import_id: importId }, asCaller(caller.accessToken));
      expect(reply.result?.structuredContent).toMatchObject({ status: "running", waiting: 2 });
    }
  });

  it("each company's rows land in its own database only", async () => {
    await deliver(held.a.messages[0]!);
    await deliver(held.b.messages[0]!);
    expect(await importedInShared(orgOf(A))).toBe(2);
    expect(await importedInDedicated(orgOf(B))).toBe(2);
    expect(await importedInShared(orgOf(B))).toBe(0);
    expect(await importedInDedicated(orgOf(A))).toBe(0);
  });

  it("get_import_status never shows one company's import to another", async () => {
    for (const [caller, importId] of [[A, held.b.importId], [B, held.a.importId]] as const) {
      const reply = await callTool(1, "get_import_status", { import_id: importId }, asCaller(caller.accessToken));
      expect(reply.result?.isError).toBe(true);
      expect(textOf(reply)).toBe("You have no import with that ID.");
    }
  });
});
