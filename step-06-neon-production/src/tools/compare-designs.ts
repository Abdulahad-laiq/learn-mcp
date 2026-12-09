import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getIdentity } from "../auth/identity";
import { forTenant } from "../db";
import { COMPARISON_NAMES, COMPARISONS, compareDesigns, MAX_ROWS } from "../sales/compare";
import { markdownTable } from "../sales/format";
import { withStorageErrors } from "./errors";

const CompareInput = z.object({
  question: z
    .enum(COMPARISON_NAMES)
    .describe(
      "What to compare:\n" + COMPARISON_NAMES.map((name) => `- ${name}: ${COMPARISONS[name].title}`).join("\n"),
    ),
});

const Rows = z.array(z.record(z.string(), z.unknown()));

const CompareOutput = z.object({
  question: z.enum(COMPARISON_NAMES),
  title: z.string(),
  flat: z.object({ rows: Rows, totalRows: z.int() }).describe("The answer from staging.flat_sales, the original spreadsheet."),
  normalized: z.object({ rows: Rows, totalRows: z.int() }).describe("The answer from the normalized tables."),
  differences: z.array(z.string()).describe("What differs, and which anomaly or normal form explains it."),
});

export function registerCompareDesigns(server: McpServer): void {
  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat spreadsheet with the normalized design",
      description:
        "Ask the same question of the original flat sales spreadsheet and of the normalized tables, and explain the differences: " +
        "update anomalies (a customer with two cities or emails, a product in two categories), lists of products in one cell " +
        "(first normal form), revenue that a simple SUM over the spreadsheet gets wrong, and prices that can't be told apart. " +
        "Use it when the user asks why the data was normalized, why the old spreadsheet gave different answers, " +
        "or what goes wrong with a flat design. For ordinary sales figures use answer_business_question instead.",
      inputSchema: CompareInput,
      outputSchema: CompareOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ question }, ctx) => {
      const caller = getIdentity(ctx);
      return withStorageErrors("compare_designs", "It only reads, so it is safe to try again.", async () => {
        const { flat, normalized, differences } = await forTenant(caller, (db) => compareDesigns(db, caller.orgId, question));
        const { title } = COMPARISONS[question];
        const text =
          `${title}\n\nDifferences:\n${differences.map((d) => `- ${d}`).join("\n")}\n\n` +
          `Flat spreadsheet:\n${markdownTable(flat, 10)}\n\nNormalized tables:\n${markdownTable(normalized, 10)}`;
        return {
          content: [{ type: "text", text }],
          structuredContent: {
            question,
            title,
            flat: { rows: flat.slice(0, MAX_ROWS), totalRows: flat.length },
            normalized: { rows: normalized.slice(0, MAX_ROWS), totalRows: normalized.length },
            differences,
          },
        };
      });
    },
  );
}
