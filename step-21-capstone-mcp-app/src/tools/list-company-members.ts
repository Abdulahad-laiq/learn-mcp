import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getTenant, isAdmin, ROLES } from "../tenant";
import { listCompanyMembers } from "../auth/members";
import { toolError, withStorageErrors } from "./errors";

const ListCompanyMembersInput = z.object({
  limit: z
    .int({ error: "must be a whole number from 1 to 100." })
    .min(1, { error: "must be at least 1." })
    .max(100, { error: "can be at most 100." })
    .default(50)
    .describe("How many members to return, from 1 to 100. Defaults to 50."),
});

const ListCompanyMembersOutput = z.object({
  members: z
    .array(
      z.object({
        name: z.string(),
        email: z.string(),
        role: z.enum(ROLES).describe("owner and admin can manage the company; member can use it."),
        joinedAt: z.string().describe("When they joined the company (ISO 8601)."),
      }),
    )
    .describe("The company's members, earliest first."),
  total: z.int().describe("How many members the company has in all."),
});

export function registerListCompanyMembers(server: McpServer): void {
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in the user's company with their role (owner, admin or member) and when they joined. " +
        "Only company admins and owners may use it; for anyone else it returns a permission error, so don't retry. " +
        "Use it when an admin asks who is in their company or what role someone has.",
      // No company or user argument: the company is always the caller's own,
      // from their verified token.
      inputSchema: ListCompanyMembersInput,
      outputSchema: ListCompanyMembersOutput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        // Step 20: OpenAI's guidelines (6.3) want every hint set explicitly.
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit }, ctx) => {
      const caller = getTenant(ctx);
      // Checked here, on every call, with the role read from D1 on this
      // request. Describing the tool as admin-only doesn't stop anyone from
      // calling it; this check does.
      if (!isAdmin(caller)) {
        return toolError(
          "Forbidden (403): list_company_members is only for company admins and owners, and your role is member. " +
            "Ask an admin of your company if you need the member list. Retrying won't help.",
        );
      }
      return withStorageErrors("list_company_members", "It only reads, so it is safe to try again.", async () => {
        const output = await listCompanyMembers(caller.orgId, limit);
        const lines = output.members.map((m) => `- ${m.name} <${m.email}>: ${m.role}`);
        const more = output.total > output.members.length ? `\n(${output.total - output.members.length} more not shown.)` : "";
        return {
          content: [{ type: "text", text: `Your company has ${output.total} member(s):\n${lines.join("\n")}${more}` }],
          structuredContent: output,
        };
      });
    },
  );
}
