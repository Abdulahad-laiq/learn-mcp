import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getIdentity } from "../auth/identity";
import { forTenant } from "../db";
import { describeTables, NORMALIZED_TABLES, TABLE_NAMES } from "../sales/schema-info";
import { withStorageErrors } from "./errors";

const DescribeSchemaInput = z.object({
  tables: z
    .array(z.enum(TABLE_NAMES))
    .min(1)
    .max(TABLE_NAMES.length)
    .optional()
    .describe(
      "Which tables to describe. Leave it out for the five sales tables (categories, customers, products, orders, order_items). " +
        "Add flat_sales for the original flat spreadsheet.",
    ),
});

const DescribeSchemaOutput = z.object({
  tables: z.array(
    z.object({
      table: z.string(),
      about: z.string().describe("What one row of this table is."),
      rowsInYourCompany: z.int().describe("How many rows the user's company has in this table."),
      columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
      primaryKey: z.array(z.string()).describe("The columns that identify one row."),
      foreignKeys: z
        .array(z.object({ columns: z.array(z.string()), references: z.string() }))
        .describe("Columns that must match a row in another table, written table(columns)."),
      unique: z.array(z.array(z.string())).describe("Column sets no two rows may share."),
      checks: z.array(z.string()).describe("CHECK rules every row must pass."),
    }),
  ),
});

export function registerDescribeSchema(server: McpServer): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describe the sales database's tables: what each row is, the columns and their types, the primary key, " +
        "foreign keys (how the tables link), UNIQUE and CHECK rules, and how many rows the user's company has. " +
        "Use it when the user asks how the data is organized, what a table holds, how customers, orders and products relate, " +
        "or why the design is normalized. It returns no data rows: use answer_business_question for figures.",
      inputSchema: DescribeSchemaInput,
      outputSchema: DescribeSchemaOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ tables }, ctx) => {
      const caller = getIdentity(ctx);
      return withStorageErrors("describe_schema", "It only reads, so it is safe to try again.", async () => {
        const info = await forTenant(caller, (db) => describeTables(db, caller.orgId, tables ?? NORMALIZED_TABLES));
        const text = info
          .map((t) => {
            const fks = t.foreignKeys.map((fk) => `(${fk.columns.join(", ")}) -> ${fk.references}`).join("; ") || "none";
            const cols = t.columns.map((c) => `${c.name} ${c.type}${c.nullable ? "" : " not null"}`).join(", ");
            return (
              `**${t.table}** (${t.rowsInYourCompany} rows in your company): ${t.about}\n` +
              `  columns: ${cols}\n  primary key: (${t.primaryKey.join(", ") || "none"})\n  foreign keys: ${fks}`
            );
          })
          .join("\n\n");
        return { content: [{ type: "text", text }], structuredContent: { tables: info } };
      });
    },
  );
}
