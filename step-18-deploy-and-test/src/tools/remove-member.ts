import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { removeMember } from "../auth/company-admin";
import { endSubscriptionsOf } from "../events/publisher";
import { getTenant, isAdmin, ROLES } from "../tenant";
import { forbidden, toolError, withStorageErrors } from "./errors";
import { checkWriteLimit } from "./rate-limit";
import { ConfirmationTokenField, confirmFirst } from "../security/confirm";

const RemoveMemberInput = z.object({
  email: z
    .email({ error: "must be an email address, such as sara@example.com." })
    .max(254)
    .describe("The email address of the member to remove from the user's company."),
  confirmation_token: ConfirmationTokenField,
});

const RemoveMemberOutput = z.object({
  status: z.literal("removed"),
  email: z.string(),
  role: z.enum(ROLES).describe("The role they had."),
});

export function registerRemoveMember(server: McpServer): void {
  server.registerTool(
    "remove_member",
    {
      title: "Remove a member",
      description:
        "Remove someone from the user's company by email. They lose access on their very next call from any app. " +
        "Admins can remove members; only an owner can remove an admin; nobody can remove an owner or themselves " +
        "with this tool. Only company admins and owners may use it; for anyone else it returns a permission error, " +
        "so don't retry. Confirm the email address with the user before calling: this can't be undone here " +
        "(they would need a new invitation).",
      inputSchema: RemoveMemberInput,
      outputSchema: RemoveMemberOutput,
      // Deletes a membership; removing someone already gone changes nothing more.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const { email } = args;
      const caller = getTenant(ctx);
      if (!isAdmin(caller)) return forbidden("remove_member", caller.role);
      // Step 16: the person confirms by typing the email (src/security/confirm.ts).
      // Asked before the write limit, so the question itself costs no write.
      const confirm = await confirmFirst(ctx, {
        tool: "remove_member",
        args,
        summary: `Remove ${email} from your company. They lose access on their very next call from any app, and their event subscriptions end. Getting them back needs a new invitation.`,
        word: email,
      });
      if (confirm) return confirm;
      // Step 11: the per-user write limit (src/tools/rate-limit.ts).
      const limited = await checkWriteLimit(caller, "remove_member");
      if (limited) return limited;
      return withStorageErrors("remove_member", "Check list_company_members before retrying.", async () => {
        const result = await removeMember(caller, email);
        switch (result.status) {
          case "removed": {
            // Step 15: their webhook subscriptions in this company end now,
            // not at their next delivery (src/events/publisher.ts). Best effort:
            // delivery re-checks membership anyway, so a failure here leaks nothing.
            await endSubscriptionsOf(caller.orgId, result.userId, caller.requestId).catch(() => undefined);
            return {
              content: [{ type: "text", text: `Removed ${result.email} (${result.role}). Their next call to this server will be refused, and their event subscriptions here have ended.` }],
              structuredContent: { status: result.status, email: result.email, role: result.role },
            };
          }
          case "not_a_member":
            return toolError(`${result.email} is not a member of your company. Check the address with list_company_members.`);
          case "is_yourself":
            return toolError("You can't remove yourself. Ask another admin or the owner of your company to do it.");
          case "is_owner":
            return toolError(`Forbidden (403): ${result.email} is an owner, and owners can't be removed with this tool. Retrying won't help.`);
          case "needs_owner":
            return forbidden("remove_member", caller.role, "company owners when the person removed is an admin");
        }
      });
    },
  );
}
