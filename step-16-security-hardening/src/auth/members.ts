import { env } from "cloudflare:workers";
import { ROLES, type Role } from "../tenant";

export interface CompanyMember {
  name: string;
  email: string;
  role: Role;
  joinedAt: string;
}

/**
 * The people in one company, oldest member first. The company ID must come
 * from the caller's tenant context (the verified token): this function trusts it as given.
 */
export async function listCompanyMembers(orgId: string, limit: number): Promise<{ members: CompanyMember[]; total: number }> {
  const [rows, count] = await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(
      `SELECT u.name AS name, u.email AS email, m.role AS role, m.createdAt AS joinedAt
         FROM member m JOIN user u ON u.id = m.userId
        WHERE m.organizationId = ?
        ORDER BY m.createdAt
        LIMIT ?`,
    ).bind(orgId, limit),
    env.AUTH_DB.prepare("SELECT COUNT(*) AS total FROM member WHERE organizationId = ?").bind(orgId),
  ]);
  const members = (rows?.results ?? []) as { name: string; email: string; role: string; joinedAt: string | number }[];
  return {
    members: members.map((m) => ({
      name: m.name,
      email: m.email,
      // Several roles can be stored comma-separated; show the strongest.
      role: ROLES.find((r) => m.role.split(",").map((x) => x.trim()).includes(r)) ?? "member",
      joinedAt: new Date(m.joinedAt).toISOString(),
    })),
    total: Number((count?.results?.[0] as { total: number } | undefined)?.total ?? 0),
  };
}

/**
 * Step 15: the user IDs of everyone in one company right now, for fanning an
 * event out to its subscribers. Only current members are listed, so a user
 * removed from the company is never even asked about their subscriptions.
 * The company ID must come from a verified source (a token, or a queue
 * message's tenant envelope that one created).
 */
export async function companyMemberIds(orgId: string, limit = 500): Promise<string[]> {
  const { results } = await env.AUTH_DB.prepare("SELECT userId FROM member WHERE organizationId = ? ORDER BY createdAt LIMIT ?").bind(orgId, limit).all<{ userId: string }>();
  return (results ?? []).map((r) => r.userId);
}
