import { AsyncLocalStorage } from "node:async_hooks";
import type { Role } from "./auth";
import { forTenant, type Query, type TxMode } from "./db";
import type { Identity } from "./identity";
import { inSpan } from "./spans";

/**
 * The tenant module: the ONE place that knows which company a request is for, which
 * isolation tier that company is on, and which database reaches its data.
 *
 *   resolveTenant()  once per request, after the token was verified and the membership
 *                    re-read from D1 (identity.ts): { orgId, userId, role, tier, requestId }
 *   tenantData()     the data layer every tool uses. Tools call data.run(...) and never
 *                    learn whether the company is on the shared or a dedicated database.
 *   tenantKey(), tenantObjectName(), TenantEnvelope
 *                    company-scoped names for KV, Durable Objects (step 11), and the
 *                    envelope every queue message, Workflow run, task and event carries
 *                    (steps 12 to 15).
 *
 * The company comes only from the verified token. No tool, resource or prompt takes a
 * company or user ID as input, and nothing here reads one from a request body or header.
 */

export type Tier = "shared" | "dedicated";

export interface TenantContext {
  orgId: string;
  userId: string;
  /** The user's CURRENT role in this company, read from D1 on this request. */
  role: Role;
  tier: Tier;
  /** One ID per request, for logs and for the envelope of any background work it starts. */
  requestId: string;
}

/** What background work carries, and re-checks when it runs (steps 12 to 15). */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export const envelopeOf = (ctx: TenantContext): TenantEnvelope => ({ orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId });

// IDs Better Auth generates, and the only characters a key part may use. A part with ':'
// could forge another company's prefix, so it is refused rather than escaped.
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const PART_PATTERN = /^[A-Za-z0-9_.-]{1,100}$/;

/** A KV key (or cache key, or log field) that always starts with the company: org:<orgId>:<parts...>. */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (!ID_PATTERN.test(ctx.orgId)) throw new Error("invalid tenant id");
  if (parts.length === 0) throw new Error("a tenant key needs at least one part");
  for (const part of parts) if (!PART_PATTERN.test(part)) throw new Error(`invalid key part: ${JSON.stringify(part)}`);
  return ["org", ctx.orgId, ...parts].join(":");
}

/** A Durable Object name for one user in one company (step 11), from the verified IDs only. */
export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">): string {
  if (!ID_PATTERN.test(ctx.orgId) || !ID_PATTERN.test(ctx.userId)) throw new Error("invalid tenant id");
  return `org:${ctx.orgId}:user:${ctx.userId}`;
}

// ------------------------------------------------------------------ the router

/**
 * The Hyperdrive bindings a dedicated company may be routed to. A directory row naming
 * anything else is refused: the database cannot point a company at an arbitrary binding.
 */
export const DEDICATED_BINDINGS = ["HYPERDRIVE_ENTERPRISE"] as const;
export type DedicatedBinding = (typeof DEDICATED_BINDINGS)[number];

/** The bindings the router needs (a subset of Env, so tests can pass their own). */
export interface TenantEnv {
  HYPERDRIVE: Hyperdrive;
  HYPERDRIVE_ENTERPRISE: Hyperdrive;
  TENANT_CACHE: KVNamespace;
}

interface Placement {
  tier: Tier;
  binding: "HYPERDRIVE" | DedicatedBinding;
}

const SHARED: Placement = { tier: "shared", binding: "HYPERDRIVE" };
// A company's tier changes rarely (only by provisioning), so it is cached briefly.
const PLACEMENT_TTL_SECONDS = 300;

export class TenantResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TenantResolutionError";
  }
}

function parsePlacement(raw: unknown): Placement | null {
  if (!raw || typeof raw !== "object") return null;
  const { tier, binding } = raw as { tier?: unknown; binding?: unknown };
  if (tier === "shared" && binding === "HYPERDRIVE") return SHARED;
  if (tier === "dedicated" && DEDICATED_BINDINGS.includes(binding as DedicatedBinding)) return { tier, binding: binding as DedicatedBinding };
  return null;
}

/**
 * Where a company's data lives. Read from the shared database's `tenants` directory (as the
 * connector role, inside forTenant for THAT company, so row-level security lets it see its
 * own row only), and cached in KV under org:<orgId>:tenant.
 */
export async function placementOf(env: TenantEnv, orgId: string, requestId?: string): Promise<Placement> {
  const key = tenantKey({ orgId }, "tenant");
  const cached = parsePlacement(await env.TENANT_CACHE.get(key, "json"));
  if (cached) return cached;

  const rows = await inSpan("db resolve_tenant", { "db.mode": "read", request_id: requestId }, () =>
    forTenant(env.HYPERDRIVE.connectionString, { orgId }, "resolve_tenant", "read", (query) =>
      query<{ tier: Tier; database_binding: string | null }>("SELECT tier, database_binding FROM tenants WHERE org_id = $1", [orgId]),
    ),
  );
  const row = rows[0];
  let placement: Placement = SHARED;
  if (row?.tier === "dedicated") {
    const parsed = parsePlacement({ tier: "dedicated", binding: row.database_binding });
    // Fail closed: a dedicated company whose database is unknown must not fall back to
    // the shared database, where its rows are not (and another company's are).
    if (!parsed) throw new TenantResolutionError("this company's dedicated database is not configured on this server");
    placement = parsed;
  }
  await env.TENANT_CACHE.put(key, JSON.stringify(placement), { expirationTtl: PLACEMENT_TTL_SECONDS });
  return placement;
}

/** The tenant context for one request, from a verified identity (identity.ts). */
export async function resolveTenant(env: TenantEnv, identity: Identity, requestId: string): Promise<{ ctx: TenantContext; placement: Placement }> {
  const placement = await placementOf(env, identity.orgId, requestId);
  return { ctx: { orgId: identity.orgId, userId: identity.userId, role: identity.role, tier: placement.tier, requestId }, placement };
}

/** The data layer a tool sees: one method, the same for every tier. */
export interface TenantData {
  run<T>(operation: string, mode: TxMode, work: (query: Query) => Promise<T>): Promise<T>;
}

/**
 * Binds the data layer to one company and its database. Every call still sets the company
 * per transaction (forTenant), on the dedicated database too: its migrations force the same
 * row-level security, so a dedicated company is protected by both walls.
 */
export function tenantData(env: TenantEnv, ctx: TenantContext, placement: Placement): TenantData {
  const connectionString = env[placement.binding].connectionString;
  return {
    // Step 17: one span per transaction, so a trace shows how much of a call is the database.
    run: (operation, mode, work) =>
      inSpan(`db ${operation}`, { "db.mode": mode, "tenant.tier": ctx.tier, request_id: ctx.requestId }, () => forTenant(connectionString, { orgId: ctx.orgId }, operation, mode, work)),
  };
}

// ------------------------------------------------------ per-request storage

const storage = new AsyncLocalStorage<{ ctx: TenantContext; data: TenantData }>();

export function runAsTenant<T>(ctx: TenantContext, data: TenantData, fn: () => T): T {
  return storage.run({ ctx, data }, fn);
}

/** The current request's tenant; fails closed outside an authenticated request. */
export function requireTenant(): { ctx: TenantContext; data: TenantData } {
  const current = storage.getStore();
  if (!current) throw new Error("No tenant context for this request");
  return current;
}

// ------------------------------------------------------------ step 20: billing

/** The name of a company-wide Durable Object (its usage counter), from the verified company only. */
export function companyObjectName(ctx: Pick<TenantContext, "orgId">): string {
  if (!ID_PATTERN.test(ctx.orgId)) throw new Error("invalid tenant id");
  return `org:${ctx.orgId}`;
}

/**
 * One company's billing rows, which are always in the SHARED database, also for a company with a
 * database of its own (db/migrations/0016 says why). Row-level security applies as everywhere.
 */
export function billingData(env: Pick<TenantEnv, "HYPERDRIVE">, ctx: Pick<TenantContext, "orgId">): TenantData {
  return {
    run: (operation, mode, work) =>
      inSpan(`db ${operation}`, { "db.mode": mode }, () => forTenant(env.HYPERDRIVE.connectionString, { orgId: ctx.orgId }, operation, mode, work)),
  };
}

/** A company ID that nobody has: with it set, row-level security shows no row at all. */
const NO_COMPANY = "no-company";

/**
 * The company a Stripe session or subscription belongs to, from OUR record of it, or null. The
 * only question this server can ask without a company (billing.company_of, db/migrations/0016).
 */
export async function companyOfPayment(env: Pick<TenantEnv, "HYPERDRIVE">, stripeId: string): Promise<string | null> {
  const [row] = await forTenant(env.HYPERDRIVE.connectionString, { orgId: NO_COMPANY }, "billing_lookup", "read", (query) =>
    query<{ company: string | null }>("SELECT billing.company_of($1) AS company", [stripeId]),
  );
  return row?.company ?? null;
}
