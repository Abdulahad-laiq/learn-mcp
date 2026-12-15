import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { inviteMember } from "../auth/company-admin";
import { getTenant, isAdmin } from "../tenant";
import { forbidden, withStorageErrors } from "./errors";
import { checkWriteLimit } from "./rate-limit";

const InviteMemberInput = z.object({
  email: z
    .email({ error: "must be an email address, such as sara@example.com." })
    .max(254)
    .describe("The email address of the person to invite. They must sign in with this address, and it must be verified."),
  role: z
    .enum(["member", "admin"])
    .default("member")
    .describe("Their role: member (uses the company's data) or admin (also manages people and settings). Defaults to member."),
});

const InviteMemberOutput = z.object({
  status: z.enum(["invited", "already_invited", "already_member"]),
  email: z.string(),
  role: z.enum(["member", "admin"]).optional(),
  expires_at: z.string().optional().describe("When the invitation stops working (ISO 8601)."),
  accept_url: z.string().optional().describe("The link the invitee opens to accept. This server sends no email: give it to them yourself."),
});

export function registerInviteMember(server: McpServer): void {
  server.registerTool(
    "invite_member",
    {
      title: "Invite a member",
      description:
        "Invite someone by email to the user's company, as a member or an admin. It returns a link the user must pass " +
        "on themselves: this server sends no email. The invitee opens it, signs in with that same verified email " +
        "address, and accepts. Inviting the same person again returns the open invitation. Only company admins and " +
        "owners may use it; for anyone else it returns a permission error, so don't retry.",
      inputSchema: InviteMemberInput,
      outputSchema: InviteMemberOutput,
      // Adds an invitation and changes nothing that exists; asking twice gives the same invitation.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ email, role }, ctx) => {
      const caller = getTenant(ctx);
      // Step 11: the per-user write limit comes first (src/tools/rate-limit.ts).
      const limited = await checkWriteLimit(caller, "invite_member");
      if (limited) return limited;
      if (!isAdmin(caller)) return forbidden("invite_member", caller.role);
      return withStorageErrors("invite_member", "Inviting again is safe: it returns the open invitation.", async () => {
        const result = await inviteMember(caller, email, role);
        if (result.status === "already_member") {
          return {
            content: [{ type: "text", text: `${result.email} is already a member of your company. Nothing to do.` }],
            structuredContent: { status: result.status, email: result.email },
          };
        }
        const verb = result.status === "invited" ? "Invited" : "Already invited";
        return {
          content: [
            {
              type: "text",
              text:
                `${verb} ${result.email} as ${result.role}. Send them this link (the server sends no email): ${result.acceptUrl}\n` +
                `It works until ${result.expiresAt}, only for someone signed in with that verified email address.`,
            },
          ],
          structuredContent: {
            status: result.status,
            email: result.email,
            role: result.role,
            expires_at: result.expiresAt,
            accept_url: result.acceptUrl,
          },
        };
      });
    },
  );
}
