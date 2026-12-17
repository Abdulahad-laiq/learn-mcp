import { env } from "cloudflare:workers";
import { strongestRole, type Role, type TenantContext } from "../tenant";
import { auth } from "./auth";
import { PAGES } from "./create-auth";

// Company membership, changed from MCP tools. Better Auth's organization
// plugin has endpoints for this, but they expect a signed-in BROWSER session
// (a cookie), and a tool call carries the connector's OAuth token instead. So
// these functions write through Better Auth's own database adapter, into the
// plugin's own tables (member, invitation), always for the company in the
// tenant context, and the calling tool checks the caller's role first.
//
// The invitee accepts on a signed-in page of this server (/accept-invitation),
// which calls the plugin's own accept endpoint with their browser session.

/** How long an invitation stays open: the organization plugin's default. */
const INVITATION_TTL_MS = 48 * 60 * 60 * 1000;

export interface MyCompany {
  name: string;
  role: Role;
  /** True for the company this connection (token) works in. */
  current: boolean;
}

/** Every company the caller belongs to. Reads only their own memberships. */
export async function listMyCompanies(ctx: Pick<TenantContext, "userId" | "orgId">): Promise<MyCompany[]> {
  const { results } = await env.AUTH_DB.prepare(
    `SELECT o.id AS id, o.name AS name, m.role AS role
       FROM member m JOIN organization o ON o.id = m.organizationId
      WHERE m.userId = ?
      ORDER BY m.createdAt`,
  )
    .bind(ctx.userId)
    .all<{ id: string; name: string; role: string }>();
  return results.map((r) => ({ name: r.name, role: strongestRole(r.role) ?? "member", current: r.id === ctx.orgId }));
}

export type InviteResult =
  | { status: "invited" | "already_invited"; email: string; role: "member" | "admin"; expiresAt: string; acceptUrl: string }
  | { status: "already_member"; email: string };

/**
 * Invites someone to the caller's company. Idempotent: inviting the same
 * email again returns the open invitation instead of making a second one.
 * The server sends no email: the admin passes the link on themselves.
 */
export async function inviteMember(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  rawEmail: string,
  role: "member" | "admin",
): Promise<InviteResult> {
  const email = rawEmail.trim().toLowerCase();
  const already = await env.AUTH_DB.prepare(
    `SELECT 1 AS yes FROM member m JOIN user u ON u.id = m.userId WHERE m.organizationId = ? AND lower(u.email) = ?`,
  )
    .bind(ctx.orgId, email)
    .first<{ yes: number }>();
  if (already) return { status: "already_member", email };

  const ac = await auth.$context;
  type Invitation = { id: string; email: string; role: string; status: string; expiresAt: Date | string };
  const open = (
    await ac.adapter.findMany<Invitation>({
      model: "invitation",
      where: [
        { field: "organizationId", value: ctx.orgId },
        { field: "email", value: email },
        { field: "status", value: "pending" },
      ],
    })
  ).find((i) => new Date(i.expiresAt) > new Date());
  if (open && open.role === role) {
    return { status: "already_invited", email, role, expiresAt: new Date(open.expiresAt).toISOString(), acceptUrl: acceptUrl(open.id) };
  }
  if (open) {
    // Same person, different role: the newest invitation is the one that counts.
    await ac.adapter.update({ model: "invitation", where: [{ field: "id", value: open.id }], update: { status: "canceled" } });
  }

  const expiresAt = new Date(Date.now() + INVITATION_TTL_MS);
  const created = await ac.adapter.create<Record<string, unknown>, Invitation>({
    model: "invitation",
    data: {
      organizationId: ctx.orgId,
      email,
      role,
      status: "pending",
      expiresAt,
      createdAt: new Date(),
      inviterId: ctx.userId,
    },
  });
  return { status: "invited", email, role, expiresAt: expiresAt.toISOString(), acceptUrl: acceptUrl(created.id) };
}

function acceptUrl(invitationId: string): string {
  const url = new URL(PAGES.acceptInvitation, env.BETTER_AUTH_URL);
  url.searchParams.set("id", invitationId);
  return url.toString();
}

export type RemoveResult =
  | { status: "removed"; email: string; role: Role; /** Step 15: for ending their event subscriptions. Never shown to the model. */ userId: string }
  | { status: "not_a_member" | "is_yourself" | "is_owner" | "needs_owner"; email: string; role?: Role };

/**
 * Removes someone from the caller's company. The rules, checked here so every
 * caller gets them:
 * - nobody removes themselves (use another admin, so a company can't lock
 *   itself out by accident);
 * - an owner can't be removed by this tool at all;
 * - only an owner may remove an admin; an admin may remove members.
 * The removed person's token stops working on their next call, because the
 * tenant module re-reads membership on every request.
 */
export async function removeMember(ctx: Pick<TenantContext, "orgId" | "userId" | "role">, rawEmail: string): Promise<RemoveResult> {
  const email = rawEmail.trim().toLowerCase();
  const target = await env.AUTH_DB.prepare(
    `SELECT m.id AS memberId, m.userId AS userId, m.role AS role
       FROM member m JOIN user u ON u.id = m.userId
      WHERE m.organizationId = ? AND lower(u.email) = ?`,
  )
    .bind(ctx.orgId, email)
    .first<{ memberId: string; userId: string; role: string }>();
  if (!target) return { status: "not_a_member", email };

  const role = strongestRole(target.role) ?? "member";
  if (target.userId === ctx.userId) return { status: "is_yourself", email, role };
  if (role === "owner") return { status: "is_owner", email, role };
  if (role === "admin" && ctx.role !== "owner") return { status: "needs_owner", email, role };

  const ac = await auth.$context;
  // Both conditions, so a member ID can never reach a row in another company.
  await ac.adapter.delete({
    model: "member",
    where: [
      { field: "id", value: target.memberId },
      { field: "organizationId", value: ctx.orgId },
    ],
  });
  return { status: "removed", email, role, userId: target.userId };
}
