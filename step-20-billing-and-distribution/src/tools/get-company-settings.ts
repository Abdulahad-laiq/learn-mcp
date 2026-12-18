import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { cacheSettings, CompanySettings, getCachedSettings, readSettings } from "../company/settings";
import { forTenant } from "../db";
import { getTenant } from "../tenant";
import { withStorageErrors } from "./errors";

const GetCompanySettingsInput = z.object({});

const GetCompanySettingsOutput = z.object({
  settings: CompanySettings.nullable().describe("The company's settings, or null if an admin hasn't saved any yet."),
  updated_at: z.string().nullable().describe("When they were last changed (ISO 8601), or null."),
});

export function registerGetCompanySettings(server: McpServer): void {
  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Read the user's company settings: its currency (ISO 4217 code), the month its financial year starts, " +
        "and the sales threshold (an order total at or above it counts as a large sale). Any member may read them. " +
        "Use it before answering in money terms or by financial year. If none are saved yet, say so; don't guess.",
      inputSchema: GetCompanySettingsInput,
      outputSchema: GetCompanySettingsOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args, ctx) => {
      const caller = getTenant(ctx);
      return withStorageErrors("get_company_settings", "It only reads, so it is safe to try again.", async () => {
        // The cache first (org:<orgId>:settings); on a miss, the company's own row.
        let stored = await getCachedSettings(caller);
        if (!stored) {
          stored = await forTenant(caller, (db) => readSettings(db, caller.orgId));
          await cacheSettings(caller, stored);
        }
        const s = stored.settings;
        const text = s
          ? `Currency ${s.currency}; financial year starts in month ${s.fiscal_year_start_month}; large sales from ${s.sales_threshold} ${s.currency}.`
          : "Your company has no settings saved yet. An admin can set them with update_company_settings.";
        return { content: [{ type: "text", text }], structuredContent: stored };
      });
    },
  );
}
