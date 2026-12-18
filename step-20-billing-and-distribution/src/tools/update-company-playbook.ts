import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { CompanyPlaybook, writePlaybook } from "../company/playbook";
import { forTenant } from "../db";
import { getTenant, isAdmin } from "../tenant";
import { forbidden, withStorageErrors } from "./errors";
import { checkWriteLimit } from "./rate-limit";
import { ConfirmationTokenField, confirmFirst } from "../security/confirm";

// Every field optional: change only what the admin asked to change. A list
// is replaced as a whole, so to add one line, send the old lines plus the new one.
const UpdateCompanyPlaybookInput = CompanyPlaybook.partial()
  .extend({ confirmation_token: ConfirmationTokenField })
  .refine(({ confirmation_token: _token, ...change }) => Object.keys(change).length > 0, {
    error: "give at least one of monthly_revenue_target, product_terms or sign_off_steps.",
  });

const UpdateCompanyPlaybookOutput = z.object({
  playbook: CompanyPlaybook,
  version: z.number().describe("Goes up by one on every save."),
  updated_at: z.string().describe("When this change was saved (ISO 8601)."),
});

export function registerUpdateCompanyPlaybook(server: McpServer): void {
  server.registerTool(
    "update_company_playbook",
    {
      title: "Update company playbook",
      description:
        "Change the user's company sales playbook, which the server serves to this company only as its company-playbook " +
        "skill: monthly_revenue_target (in the company's currency, or null for none), product_terms (up to 10 lines) and " +
        "sign_off_steps (up to 8 lines). Each line is one plain sentence of at most 200 characters, with no line breaks, " +
        "backticks or angle brackets. Give only the fields to change; a list replaces the old list, so include the lines " +
        "to keep. monthly_revenue_target is also the target the sales.threshold_reached event watches: the first order that takes " +
        "a month to it is announced once. Only company admins and owners may use it; for anyone else it returns a permission error, so don't retry. " +
        "Show the user the exact new values and get their OK before calling.",
      inputSchema: UpdateCompanyPlaybookInput,
      outputSchema: UpdateCompanyPlaybookOutput,
      // It overwrites the previous playbook; saving the same values again
      // leaves the same playbook (only its version number moves).
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const { confirmation_token: _token, ...change } = args;
      const caller = getTenant(ctx);
      // The role read from the membership table on this request, not from the token.
      if (!isAdmin(caller)) return forbidden("update_company_playbook", caller.role);
      // Step 16: the old playbook is overwritten, so the person confirms first.
      const parts = [
        change.monthly_revenue_target !== undefined &&
          `monthly revenue target to ${change.monthly_revenue_target === null ? "none" : change.monthly_revenue_target}`,
        change.product_terms && `product terms to ${change.product_terms.length} line(s)`,
        change.sign_off_steps && `sign-off steps to ${change.sign_off_steps.length} line(s)`,
      ].filter(Boolean);
      const confirm = await confirmFirst(ctx, {
        tool: "update_company_playbook",
        args,
        summary: `Change your company playbook: ${parts.join(", ")}. The lists given replace the old ones for everyone in the company.`,
        word: "UPDATE",
      });
      if (confirm) return confirm;
      // Step 11: the per-user write limit (src/tools/rate-limit.ts).
      const limited = await checkWriteLimit(caller, "update_company_playbook");
      if (limited) return limited;
      return withStorageErrors("update_company_playbook", "Check the company-playbook skill before retrying.", async () => {
        const saved = await forTenant(caller, (db) => writePlaybook(db, caller.orgId, caller.userId, change));
        const p = saved.playbook!;
        const target = p.monthly_revenue_target === null ? "no monthly target" : `monthly target ${p.monthly_revenue_target}`;
        return {
          content: [
            {
              type: "text",
              text:
                `Saved playbook version ${saved.version}: ${target}, ${p.product_terms.length} product term(s), ` +
                `${p.sign_off_steps.length} sign-off step(s). The company-playbook skill shows it from now on; ` +
                "clients that have it approved will ask to approve the new version.",
            },
          ],
          structuredContent: { playbook: p, version: saved.version!, updated_at: saved.updated_at! },
        };
      });
    },
  );
}
