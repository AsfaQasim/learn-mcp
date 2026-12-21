import { AsyncLocalStorage } from "node:async_hooks";
import type { Role } from "./auth";
import { forTenant, type Query, type TxMode } from "./db";
import type { Identity } from "./identity";
import { inSpan } from "./spans";

/**
 * The tenant module: the ONE place that knows which company a request is for.
 *
 * The company comes only from the verified token, and the user's role is read from the database on
 * every request (identity.ts). No tool, resource or prompt takes a company or a user as input.
 *
 * All companies share one database, kept apart by row-level security. No customer asked for a
 * database of its own yet (NOTES.md). If one does, the choice belongs in tenantData(), and no tool
 * has to change.
 */

export interface TenantContext {
  orgId: string;
  userId: string;
  /** The user's CURRENT role in this company. admin is shown as "manager", member as "staff". */
  role: Role;
  /** One ID per request, for the logs. */
  requestId: string;
}

// The characters Better Auth uses. A ':' could forge another company's prefix, so it is refused.
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** The name of a user's Durable Object and rate limit in one company. */
export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">): string {
  if (!ID_PATTERN.test(ctx.orgId) || !ID_PATTERN.test(ctx.userId)) throw new Error("invalid tenant id");
  return `org:${ctx.orgId}:user:${ctx.userId}`;
}

export interface TenantEnv {
  HYPERDRIVE: Hyperdrive;
}

export const tenantOf = (identity: Identity, requestId: string): TenantContext => ({ orgId: identity.orgId, userId: identity.userId, role: identity.role, requestId });

/** The data layer a tool sees. The company is set already, and a tool cannot change it. */
export interface TenantData {
  run<T>(operation: string, mode: TxMode, work: (query: Query) => Promise<T>): Promise<T>;
}

export function tenantData(env: TenantEnv, ctx: TenantContext): TenantData {
  return {
    run: (operation, mode, work) =>
      inSpan(`db ${operation}`, { "db.mode": mode, request_id: ctx.requestId }, () => forTenant(env.HYPERDRIVE.connectionString, { orgId: ctx.orgId }, operation, mode, work)),
  };
}

const storage = new AsyncLocalStorage<{ ctx: TenantContext; data: TenantData }>();

export function runAsTenant<T>(ctx: TenantContext, data: TenantData, fn: () => T): T {
  return storage.run({ ctx, data }, fn);
}

/** The current request's tenant. Outside a signed-in request there is none, and it throws. */
export function requireTenant(): { ctx: TenantContext; data: TenantData } {
  const current = storage.getStore();
  if (!current) throw new Error("No tenant context for this request");
  return current;
}
