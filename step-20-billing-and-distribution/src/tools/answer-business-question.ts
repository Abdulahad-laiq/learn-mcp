import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getTenant } from "../tenant";
import { forTenant } from "../db";
import { markdownTable } from "../sales/format";
import { answerQuestion, QUESTION_NAMES, QUESTIONS } from "../sales/questions";
import { displaySettings } from "../company/settings";
import { shows, widgetMeta } from "../widgets/resources";
import { base, TableView, type Format } from "../widgets/views";
import { toolError, withStorageErrors } from "./errors";

// The model never writes SQL here: it picks a question by name, and the date
// range and limit go to Postgres as parameters.

const isoDate = z.iso.date({ error: "must be a date written YYYY-MM-DD, such as 2026-03-01." });

const AnswerInput = z.object({
  question: z
    .enum(QUESTION_NAMES)
    .describe(
      "Which question to answer:\n" +
        QUESTION_NAMES.map((name) => `- ${name}: ${QUESTIONS[name].title}. Use for ${QUESTIONS[name].when}.`).join("\n"),
    ),
  from: isoDate.optional().describe("First day to include (YYYY-MM-DD). Leave it out to start from the first sale."),
  to: isoDate.optional().describe("Last day to include (YYYY-MM-DD). Leave it out to run to the latest sale."),
  limit: z
    .int({ error: "must be a whole number from 1 to 50." })
    .min(1)
    .max(50)
    .default(10)
    .describe("For top_products and best_customers: how many to return, 1 to 50. Defaults to 10."),
});

const AnswerOutput = z.object({
  question: z.enum(QUESTION_NAMES),
  title: z.string(),
  period: z.object({ from: z.string().nullable(), to: z.string().nullable() }),
  rows: z.array(z.record(z.string(), z.unknown())).describe("The answer, one object per row. Money is in the company's currency."),
  view: TableView.describe("What the table widget draws (step 19's widget library)."),
});

/** How a column is written, from its name in the reviewed SQL. */
function formatOf(column: string): Format {
  if (/revenue|price|total|order_value|largest/.test(column)) return "money";
  if (/^(orders|units)$/.test(column)) return "count";
  if (/last_|first_|_date|month/.test(column)) return "date";
  return "text";
}

/** A short header for a SQL column name: "last_order" -> "Last order". */
function labelOf(column: string): string {
  const words = column.replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function registerAnswerBusinessQuestion(server: McpServer): void {
  // Step 19: a registerAppTool now, so the answer shows as the library's table.
  registerAppTool(
    server,
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answer one of ten fixed sales questions from the user's company's normalized sales data: revenue by month, " +
        "top products, best customers, revenue by category or city, average order value, price changes, inactive customers, " +
        "unsold products, or sales by weekday. Optionally limit it to a date range. For revenue by month, top products or best " +
        "customers, call get_sales_summary instead: it answers the same question and shows a chart. Use this tool for the other " +
        "seven questions, or when the user asks for a plain table rather than a chart. If no question fits, say so rather than stretching one. Revenue uses the price each order actually paid, in the company's currency (get_company_settings)." +
        shows("table"),
      inputSchema: AnswerInput,
      outputSchema: AnswerOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: widgetMeta("table"),
    },
    async ({ question, from, to, limit }, ctx) => {
      const caller = getTenant(ctx);
      if (from && to && from > to) {
        return toolError(`"from" (${from}) is after "to" (${to}). Swap them, or leave one out, and try again.`);
      }
      return withStorageErrors("answer_business_question", "It only reads, so it is safe to try again.", async () => {
        const [rows, { currency }] = await forTenant(caller, async (db) => [
          await answerQuestion(db, caller.orgId, question, { from, to, limit }),
          await displaySettings(caller, db),
        ]);
        const { title } = QUESTIONS[question];
        const period = from || to ? ` (${from ?? "first sale"} to ${to ?? "latest sale"})` : " (all sales)";
        const empty =
          rows.length === 0
            ? "\nNo rows match this question for this period. (If the company has no sales data at all, describe_schema shows 0 rows in every table.)"
            : "";
        return {
          content: [{ type: "text", text: `${title}${period}:\n\n${markdownTable(rows)}${empty}` }],
          structuredContent: {
            question,
            title,
            period: { from: from ?? null, to: to ?? null },
            rows,
            view: {
              kind: "table" as const,
              ...base(title, from || to ? { from: from ?? null, to: to ?? null } : null, currency, null),
              columns: Object.keys(rows[0] ?? {}).slice(0, 8).map((key) => ({ key, label: labelOf(key), format: formatOf(key) })),
              // The rows are already in the result: the view points at them.
              rows: null,
              rowsFrom: "rows",
              highlight: null,
              more: null,
            },
          },
        };
      });
    },
  );
}
