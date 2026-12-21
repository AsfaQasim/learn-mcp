import { z } from "zod";
import type { Adapter, Role } from "./auth";
import { roleFrom } from "./identity";
import { roleName, ROLE_NAMES, type RoleName } from "./members";
import type { TenantContext } from "./tenant";

/**
 * A company's life (lesson 18.14): which companies a user belongs to, inviting a member and
 * removing one. Auth data lives in D1, owned by Better Auth.
 *
 * Better Auth's organization endpoints expect a signed-in BROWSER session, not the
 * connector's OAuth token, so these tools write through Better Auth's database adapter,
 * always for the caller's own company (ctx.orgId, from the token), and check the caller's
 * admin role themselves (in server.ts). The invitee accepts on a signed-in page of this
 * server (/accept-invitation), where Better Auth checks that the signed-in email matches.
 */

// ------------------------------------------------------------ list_my_companies

export const CompanyListSchema = z.object({
  companies: z.array(
    z.object({
      name: z.string(),
      role: z.enum(ROLE_NAMES),
      current: z.boolean().describe("true for the company this connection speaks for."),
    }),
  ),
});
export type CompanyList = z.infer<typeof CompanyListSchema>;

export async function listMyCompanies(db: D1Database, ctx: TenantContext): Promise<CompanyList> {
  const { results } = await db
    .prepare(
      'SELECT o."id" AS id, o."name" AS name, m."role" AS role FROM "member" m JOIN "organization" o ON o."id" = m."organizationId" ' +
        'WHERE m."userId" = ?1 ORDER BY m."createdAt" ASC LIMIT 50',
    )
    .bind(ctx.userId)
    .all<{ id: string; name: string; role: string }>();
  const companies: CompanyList["companies"] = [];
  for (const row of results) {
    const role = roleFrom(row.role);
    // Company IDs are not returned: no tool takes one, so the model has no use for them.
    if (role) companies.push({ name: row.name, role: roleName(role), current: row.id === ctx.orgId });
  }
  return { companies };
}

// ----------------------------------------------------------------- invite_member

const INVITATION_DAYS = 7;

export interface InviteResult {
  email: string;
  role: RoleName;
  expiresAt: string;
  /** The page the invitee opens, signed in with the invited email, to accept. */
  acceptUrl: string;
  /** true when a pending invitation already existed and was returned instead of a new one. */
  existing: boolean;
}

export class CompanyRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CompanyRefusal";
  }
}

export async function inviteMember(
  adapter: Adapter,
  db: D1Database,
  ctx: TenantContext,
  baseUrl: string,
  email: string,
  role: Role,
): Promise<InviteResult> {
  const normalized = email.trim().toLowerCase();
  const member = await db
    .prepare('SELECT 1 AS found FROM "member" m JOIN "user" u ON u."id" = m."userId" WHERE m."organizationId" = ?1 AND lower(u."email") = ?2 LIMIT 1')
    .bind(ctx.orgId, normalized)
    .first<{ found: number }>();
  if (member) throw new CompanyRefusal(`${normalized} is already a member of your company.`);

  const now = Date.now();
  const pending = await db
    .prepare('SELECT "id", "role", "expiresAt" FROM "invitation" WHERE "organizationId" = ?1 AND lower("email") = ?2 AND "status" = \'pending\'')
    .bind(ctx.orgId, normalized)
    .all<{ id: string; role: string; expiresAt: string }>();
  const live = pending.results.find((i) => new Date(i.expiresAt).getTime() > now);
  if (live) {
    return {
      email: normalized,
      role: roleName(roleFrom(live.role ?? "member") ?? "member"),
      expiresAt: new Date(live.expiresAt).toISOString(),
      acceptUrl: `${baseUrl}/accept-invitation?id=${encodeURIComponent(live.id)}`,
      existing: true,
    };
  }

  const expiresAt = new Date(now + INVITATION_DAYS * 24 * 60 * 60 * 1000);
  const created = await adapter.create<{ id: string }>({
    model: "invitation",
    data: {
      organizationId: ctx.orgId,
      email: normalized,
      role,
      status: "pending",
      expiresAt,
      createdAt: new Date(now),
      inviterId: ctx.userId,
    },
  });
  return {
    email: normalized,
    role: roleName(role),
    expiresAt: expiresAt.toISOString(),
    acceptUrl: `${baseUrl}/accept-invitation?id=${encodeURIComponent(created.id)}`,
    existing: false,
  };
}

// ----------------------------------------------------------------- remove_member

export interface RemoveResult {
  email: string;
  removed: true;
}

/**
 * Removes a member from the caller's company, found by email. The removed person's tokens
 * stop working on their next request, because identity.ts re-reads the membership every time.
 * An admin cannot remove themselves (that could leave the company with no admin): another
 * admin must do it.
 */
export async function removeMember(adapter: Adapter, db: D1Database, ctx: TenantContext, email: string): Promise<RemoveResult> {
  const normalized = email.trim().toLowerCase();
  const row = await db
    .prepare('SELECT m."id" AS id, m."userId" AS userId FROM "member" m JOIN "user" u ON u."id" = m."userId" WHERE m."organizationId" = ?1 AND lower(u."email") = ?2 LIMIT 1')
    .bind(ctx.orgId, normalized)
    .first<{ id: string; userId: string }>();
  // The same answer whether the person exists elsewhere or not at all.
  if (!row) throw new CompanyRefusal(`${normalized} is not a member of your company.`);
  if (row.userId === ctx.userId) throw new CompanyRefusal("You cannot remove yourself. Ask another manager of your company to do it.");
  // Both conditions in the delete: it can only ever touch a row of the caller's company.
  await adapter.delete({
    model: "member",
    where: [
      { field: "id", value: row.id },
      { field: "organizationId", value: ctx.orgId },
    ],
  });
  return { email: normalized, removed: true };
}
