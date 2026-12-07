import { z } from "zod";
import { roleFrom } from "./identity";

/**
 * Reads a company's members for the admin-only list_company_members tool.
 * The company ID always comes from the verified caller, never from tool input.
 */

/** At most this many members per result, to keep the answer small for the model. */
export const MEMBER_LIMIT = 50;

export const MemberSchema = z.object({
  name: z.string().describe("The member's display name, as they entered it at sign-up."),
  role: z.enum(["admin", "member"]).describe("admin can manage the company; member can use the notes tools."),
  joinedAt: z.iso.datetime().describe("When they joined this company, in ISO 8601 UTC."),
  isYou: z.boolean().describe("true for the admin who asked."),
});
export type Member = z.infer<typeof MemberSchema>;

export const MemberListSchema = z.object({
  members: z.array(MemberSchema).max(MEMBER_LIMIT).describe("Members of your current company, oldest first."),
  total: z.number().int().min(0).describe("How many members the company has in all."),
  truncated: z.boolean().describe(`true when the company has more than ${MEMBER_LIMIT} members and only the first ${MEMBER_LIMIT} are listed.`),
});
export type MemberList = z.infer<typeof MemberListSchema>;

// D1 returns dates as stored: an ISO string or a number of milliseconds.
function toIso(value: unknown): string {
  const date = typeof value === "number" ? new Date(value) : new Date(String(value));
  return Number.isNaN(date.getTime()) ? new Date(0).toISOString() : date.toISOString();
}

/**
 * Members of one company. Only display name, role and join date: no emails,
 * user IDs, sessions or credentials, which the tool's purpose does not need.
 */
export async function listCompanyMembers(db: D1Database, orgId: string, callerUserId: string): Promise<MemberList> {
  const [rows, count] = await db.batch([
    db
      .prepare(
        'SELECT m."userId" AS userId, m."role" AS role, m."createdAt" AS createdAt, u."name" AS name ' +
          'FROM "member" m JOIN "user" u ON u."id" = m."userId" ' +
          'WHERE m."organizationId" = ?1 ORDER BY m."createdAt" ASC LIMIT ?2',
      )
      .bind(orgId, MEMBER_LIMIT),
    db.prepare('SELECT COUNT(*) AS total FROM "member" WHERE "organizationId" = ?1').bind(orgId),
  ]);

  const members: Member[] = [];
  for (const row of (rows?.results ?? []) as { userId: string; role: string; createdAt: unknown; name: string }[]) {
    const role = roleFrom(row.role);
    if (!role) continue;
    members.push({ name: row.name, role, joinedAt: toIso(row.createdAt), isYou: row.userId === callerUserId });
  }
  const total = Number((count?.results?.[0] as { total?: number } | undefined)?.total ?? members.length);
  return { members, total, truncated: total > members.length };
}
