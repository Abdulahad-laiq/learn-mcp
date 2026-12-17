import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { clearCachedSettings, CompanySettings, writeSettings } from "../company/settings";
import { forTenant } from "../db";
import { getTenant, isAdmin } from "../tenant";
import { forbidden, toolError, withStorageErrors } from "./errors";
import { checkWriteLimit } from "./rate-limit";
import { ConfirmationTokenField, confirmFirst } from "../security/confirm";

// Every field optional: change only what the admin asked to change. The first
// save needs all three, because there is no shared default to fill gaps from.
const UpdateCompanySettingsInput = CompanySettings.partial()
  .extend({ confirmation_token: ConfirmationTokenField })
  .refine(({ confirmation_token: _token, ...change }) => Object.keys(change).length > 0, {
    error: "give at least one setting to change: currency, fiscal_year_start_month or sales_threshold.",
  });

const UpdateCompanySettingsOutput = z.object({
  settings: CompanySettings,
  updated_at: z.string().describe("When this change was saved (ISO 8601)."),
});

export function registerUpdateCompanySettings(server: McpServer): void {
  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Change the user's company settings: currency (ISO 4217 code such as PKR), fiscal_year_start_month (1 to 12) " +
        "and sales_threshold (the order total, in that currency, from which a sale counts as large). Give only the " +
        "settings to change; the first time, give all three. Only company admins and owners may use it; for anyone " +
        "else it returns a permission error, so don't retry. Confirm the new values with the user before calling.",
      inputSchema: UpdateCompanySettingsInput,
      outputSchema: UpdateCompanySettingsOutput,
      // It overwrites the previous values (not additive), and saving the same
      // values twice leaves the same result.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const { confirmation_token: _token, ...change } = args;
      const caller = getTenant(ctx);
      // The role read from the membership table on this request.
      if (!isAdmin(caller)) return forbidden("update_company_settings", caller.role);
      // Step 16: the old values are overwritten, so the person confirms first.
      const confirm = await confirmFirst(ctx, {
        tool: "update_company_settings",
        args,
        summary: `Change your company settings: ${Object.entries(change)
          .map(([k, v]) => `${k} to ${v}`)
          .join(", ")}. The old values are replaced for everyone in the company.`,
        word: "UPDATE",
      });
      if (confirm) return confirm;
      // Step 11: the per-user write limit (src/tools/rate-limit.ts).
      const limited = await checkWriteLimit(caller, "update_company_settings");
      if (limited) return limited;
      return withStorageErrors("update_company_settings", "Check get_company_settings before retrying.", async () => {
        const result = await forTenant(caller, (db) => writeSettings(db, caller.orgId, caller.userId, change));
        if ("missing" in result) {
          return toolError(
            `Your company has no settings yet, so the first save needs all three. Missing: ${result.missing.join(", ")}. ` +
              "Ask the user for them and call again with every setting.",
          );
        }
        // Saved in Neon first, then the cached copy is dropped, so the next read
        // fetches the new values.
        await clearCachedSettings(caller);
        const s = result.settings!;
        return {
          content: [
            {
              type: "text",
              text: `Saved. Currency ${s.currency}; financial year starts in month ${s.fiscal_year_start_month}; large sales from ${s.sales_threshold} ${s.currency}.`,
            },
          ],
          structuredContent: { settings: s, updated_at: result.updated_at! },
        };
      });
    },
  );
}
