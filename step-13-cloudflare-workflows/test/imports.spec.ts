import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CSV_HEADER } from "../src/csv";
import { BATCH_ROWS, GAVE_UP_REASON, startImport, type ImportMessage, type ImportStatus } from "../src/imports";
import { DEAD_LETTER_QUEUE, handleQueue, retryDelay, type QueueEnv } from "../src/queue";
import { placementOf, tenantData, type TenantContext } from "../src/tenant";
import { callTool, getDefaultToken, textOf } from "./mcp";
import { loadTinyCompany, orgOf, withTestDb } from "./pg";
import { peekClaims } from "./oauth-flow";

/**
 * Step 12: bulk imports. First end to end (tool -> queue -> consumer -> status), then the
 * consumer alone with hand-made deliveries, because a real queue will not redeliver a
 * message, or fail one, when a test asks it to.
 */

const QUEUE = "learn-mcp-step-13-order-imports";
let ctx: TenantContext;

beforeEach(async () => {
  const claims = peekClaims(getDefaultToken()!);
  ctx = { orgId: orgOf({ accessToken: getDefaultToken()! }), userId: String(claims.sub), role: "admin", tier: "shared", requestId: "test-request" };
  await loadTinyCompany(ctx.orgId);
});

const csvOf = (rows: string[]) => [CSV_HEADER, ...rows].join("\n");
const goodRow = (i: number) => `2025-03-${String((i % 28) + 1).padStart(2, "0")},${(i % 2) + 1},SKU-00${(i % 3) + 1},${(i % 9) + 1},100.50`;

/** Starts an import whose messages are caught instead of queued, so the test delivers them. */
async function heldImport(rowCount: number): Promise<{ importId: string; messages: ImportMessage[] }> {
  const messages: ImportMessage[] = [];
  const catcher = {
    sendBatch: async (batch: Iterable<{ body: unknown }>) => {
      for (const m of batch) messages.push(m.body as ImportMessage);
    },
  } as unknown as Pick<Queue, "sendBatch">;
  const data = tenantData(env, ctx, await placementOf(env, ctx.orgId));
  const rows = Array.from({ length: rowCount }, (_, i) => ({ rowNo: i + 1, cells: goodRow(i).split(",") }));
  const { importId } = await startImport(data, catcher, ctx, rows);
  return { importId, messages };
}

async function deliver(bodies: unknown[], options: { queue?: string; env?: QueueEnv; attempts?: number } = {}) {
  const batch = createMessageBatch(
    options.queue ?? QUEUE,
    bodies.map((body, i) => ({ id: `m${i}`, timestamp: new Date(), attempts: options.attempts ?? 1, body })),
  );
  await handleQueue(batch, options.env ?? env);
  return getQueueResult(batch, createExecutionContext());
}

async function status(importId?: string): Promise<ImportStatus> {
  const reply = await callTool(1, "get_import_status", importId ? { import_id: importId } : {});
  expect(reply.result?.isError, textOf(reply)).toBeFalsy();
  return reply.result?.structuredContent as unknown as ImportStatus;
}

const orderCount = () => withTestDb(async (c) => (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [ctx.orgId])).rows[0]!.n);
const setRole = (role: string) => env.AUTH_DB.prepare('UPDATE "member" SET "role" = ?1 WHERE "organizationId" = ?2 AND "userId" = ?3').bind(role, ctx.orgId, ctx.userId).run();
const removeMember = () => env.AUTH_DB.prepare('DELETE FROM "member" WHERE "organizationId" = ?1 AND "userId" = ?2').bind(ctx.orgId, ctx.userId).run();

/** The user cannot ask for the status once removed, so read the import as the owner. */
const importRow = (importId: string) =>
  withTestDb(async (c) => (await c.query<{ status: string; refused_reason: string | null }>("SELECT status, refused_reason FROM order_imports WHERE import_id = $1", [importId])).rows[0]!);

describe("bulk_import_orders, end to end", () => {
  it("answers at once, then saves the good rows in the background and reports each bad one", async () => {
    const rows = Array.from({ length: 60 }, (_, i) => goodRow(i));
    rows[9] = "2025-13-01,1,SKU-001,1,100"; // row 10: not a date
    rows[19] = "2025-03-01,99,SKU-001,1,100"; // row 20: not a customer of this company
    rows[54] = "2025-03-01,1,SKU-999,1,100"; // row 55: not a product of this company
    const reply = await callTool(1, "bulk_import_orders", { csv: csvOf(rows) });
    expect(reply.result?.isError, textOf(reply)).toBeFalsy();
    const started = reply.result?.structuredContent as { importId: string; totalRows: number; batches: number };
    expect(started).toMatchObject({ totalRows: 60, batches: 2 });

    const final = await vi.waitUntil(async () => ((s) => (s.finished ? s : null))(await status(started.importId)), { timeout: 45_000, interval: 1_000 });
    expect(final).toMatchObject({ status: "finished", totalRows: 60, done: 57, failed: 3, waiting: 0 });
    expect(final.failures).toEqual(
      expect.arrayContaining([
        { reason: "order_date is not a real date written as YYYY-MM-DD.", count: 1, rows: [10] },
        { reason: "customer_id was not found in your company.", count: 1, rows: [20] },
        { reason: "sku was not found in your company.", count: 1, rows: [55] },
      ]),
    );
    expect(await orderCount()).toBe(3 + 57);

    // Row 1, by hand: March 1st, customer 1, one SKU-001 at the FILE's price, not today's 400.
    const [first] = await withTestDb(
      async (c) =>
        (
          await c.query(
            `SELECT to_char(o.order_date, 'YYYY-MM-DD') AS date, o.customer_id, p.sku, i.quantity, i.unit_price::float8 AS price
             FROM order_import_rows r
             JOIN orders o ON o.org_id = r.org_id AND o.order_no = r.order_no
             JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
             JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
             WHERE r.org_id = $1 AND r.import_id = $2 AND r.row_no = 1`,
            [ctx.orgId, started.importId],
          )
        ).rows,
    );
    expect(first).toEqual({ date: "2025-03-01", customer_id: 1, sku: "SKU-001", quantity: 1, price: 100.5 });
    // With no ID, the status is that of the user's latest import.
    expect((await status()).importId).toBe(started.importId);
  }, 90_000);

  it("refuses a member, a bad file and an unknown import ID, and writes nothing", async () => {
    const wrongHeader = await callTool(1, "bulk_import_orders", { csv: "a,b\n1,2" });
    expect(wrongHeader.result?.isError).toBe(true);
    expect(textOf(wrongHeader)).toMatch(/exactly this header.*Nothing was imported/);
    const unknown = await callTool(1, "get_import_status", { import_id: crypto.randomUUID() });
    expect(textOf(unknown)).toBe("You have no import with that ID.");

    await setRole("member");
    const member = await callTool(1, "bulk_import_orders", { csv: csvOf([goodRow(0)]) });
    expect(member.result?.isError).toBe(true);
    expect(textOf(member)).toMatch(/admin/i);
    expect(textOf(await callTool(1, "get_import_status", {}))).toMatch(/not started any imports/);
    expect(await orderCount()).toBe(3);
  });

  it("marks the import refused when its rows cannot be queued", async () => {
    const broken = { sendBatch: () => Promise.reject(new Error("queue down")) } as unknown as Pick<Queue, "sendBatch">;
    const data = tenantData(env, ctx, await placementOf(env, ctx.orgId));
    await expect(startImport(data, broken, ctx, [{ rowNo: 1, cells: goodRow(0).split(",") }])).rejects.toThrow("queue down");
    expect(await status()).toMatchObject({ status: "refused", done: 0, refusedReason: expect.stringMatching(/could not be queued/) });
  });
});

describe("the queue consumer", () => {
  it("is idempotent: a message delivered twice, even in one batch, creates each order once", async () => {
    const { importId, messages } = await heldImport(BATCH_ROWS + 10);
    expect(messages.map((m) => m.rows.length)).toEqual([50, 10]);
    expect(messages[0]!.tenant).toEqual({ orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId });

    const twice = await deliver([messages[0], messages[0]]);
    expect(twice.explicitAcks).toEqual(["m0", "m1"]);
    expect(await status(importId)).toMatchObject({ status: "running", done: 50, waiting: 10 });
    await deliver([messages[0]], { attempts: 2 });
    expect(await orderCount()).toBe(3 + 50);

    await deliver([messages[1]]);
    expect(await status(importId)).toMatchObject({ status: "finished", done: 60, failed: 0 });
    // Late repeats find the import closed.
    await deliver(messages, { attempts: 3 });
    expect(await orderCount()).toBe(3 + 60);
  });

  it.each([
    ["removed from the company", removeMember, /no longer a member/],
    ["demoted to member", () => setRole("member"), /no longer a company admin/],
  ])("stops an import when its user is %s between batches", async (_what, change, reason) => {
    const { importId, messages } = await heldImport(BATCH_ROWS + 10);
    await deliver([messages[0]]);
    await change();
    const result = await deliver([messages[1]]);

    // Acknowledged, not retried: the answer would be the same every time.
    expect(result.explicitAcks).toEqual(["m0"]);
    expect(result.retryMessages).toEqual([]);
    const row = await importRow(importId);
    expect(row.status).toBe("refused");
    expect(row.refused_reason).toMatch(reason);
    // The first batch was saved while the user still had the right; nothing after it was.
    expect(await orderCount()).toBe(3 + 50);
  });

  it("retries only the message that failed when the database is down, and drops a malformed one", async () => {
    const { importId, messages } = await heldImport(2);
    // The role check works (D1) but Neon does not answer: nothing listens on this port.
    const down = { connectionString: "postgresql://nobody:none@127.0.0.1:9/none" } as Hyperdrive;
    const brokenEnv: QueueEnv = { AUTH_DB: env.AUTH_DB, TENANT_CACHE: env.TENANT_CACHE, HYPERDRIVE: down, HYPERDRIVE_ENTERPRISE: down };
    const result = await deliver([{ not: "ours" }, messages[0]], { env: brokenEnv, attempts: 2 });
    expect(result.explicitAcks).toEqual(["m0"]);
    expect(result.retryMessages).toEqual([{ msgId: "m1" }]);
    // The test helper does not report the delay, so check the schedule itself.
    expect([1, 2, 3].map((attempts) => retryDelay(attempts, false))).toEqual([10, 20, 40]);
    expect(retryDelay(7, true)).toBe(60);

    // Neon is back: the retried message goes through as if nothing had happened.
    await deliver([messages[0]], { attempts: 3 });
    expect(await status(importId)).toMatchObject({ status: "finished", done: 2, failed: 0 });
  });

  it("the dead-letter queue marks a message's unsaved rows failed, so the import still finishes", async () => {
    const { importId, messages } = await heldImport(BATCH_ROWS + 10);
    await deliver([messages[0]]);
    const result = await deliver([messages[1]], { queue: DEAD_LETTER_QUEUE });
    expect(result.explicitAcks).toEqual(["m0"]);
    const final = await status(importId);
    expect(final).toMatchObject({ status: "finished", done: 50, failed: 10 });
    expect(final.failures).toEqual([{ reason: GAVE_UP_REASON, count: 10, rows: [51, 52, 53, 54, 55, 56, 57, 58, 59, 60] }]);
    expect(await orderCount()).toBe(3 + 50);
  });
});
