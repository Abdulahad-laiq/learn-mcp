import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { BATCH_ROWS, MAX_CSV_CHARS, MAX_ROWS, REQUIRED_COLUMNS } from "../imports/csv";
import { startImport } from "../imports/producer";
import { getTenant, isAdmin } from "../tenant";
import { forbidden, toolError, withStorageErrors } from "./errors";
import { billed } from "../billing/listing";
import { largeShare, reserveUsage } from "../billing/meter";
import { safeErrorSummary } from "../safe-error";
import { checkWriteLimit } from "./rate-limit";
import { ConfirmationTokenField, confirmFirst } from "../security/confirm";

// Step 12: start a bulk import of past orders. The tool only checks the file
// and puts its rows on the queue; the Worker's queue consumer writes them in
// the background (src/imports/consumer.ts). So it answers in a second with an
// import ID, whatever the file's size, and get_import_status reports progress.

const BulkImportOrdersInput = z.object({
  csv: z
    .string()
    .min(1, "the CSV is empty.")
    .max(MAX_CSV_CHARS, `the CSV is longer than ${MAX_CSV_CHARS} characters. Split it into smaller files.`)
    .describe(
      `The orders as CSV text, header line first. Columns, in any order: ${REQUIRED_COLUMNS.join(", ")}, and optionally unit_price. ` +
        "One line per product in an order; lines with the same order_ref are one order and must share order_date (YYYY-MM-DD) and customer. " +
        "Customer and product names must already exist in the company. quantity is a whole number from 1 to 10000. " +
        "unit_price is what that order paid; leave it empty to use today's catalog price.",
    ),
  confirmation_token: ConfirmationTokenField,
});

const BulkImportOrdersOutput = z.object({
  import_id: z.string().describe("Pass this to get_import_status to follow the import."),
  rows: z.number().describe("Data rows in the file (order lines)."),
  orders: z.number().describe("Distinct order_ref values."),
  batches: z.number().describe("Queue messages the rows were split into."),
  rows_not_queued: z.number().describe("Rows that could not be queued and are already marked failed (usually 0)."),
});

export function registerBulkImportOrders(server: McpServer): void {
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Bulk import orders from CSV",
      description:
        "Start importing many past orders for the user's company from CSV text (for example years of orders exported from an old system). " +
        `Up to ${MAX_ROWS} rows; an order may have up to ${BATCH_ROWS} lines. ` +
        "It checks the header and size, then imports the rows IN THE BACKGROUND and returns an import_id at once: the orders are not " +
        "there yet when this returns. Call get_import_status with the import_id to see rows imported, rows failed with reasons, and " +
        "when it has finished. Rows with problems (an unknown customer, a bad date) are skipped and reported, and the rest are imported. " +
        "Each call starts a NEW import, so calling it twice with the same file imports the orders twice: if you're not sure an import " +
        "started, check get_import_status (with no import_id it lists the user's recent imports) before calling again. " +
        "Only company admins and owners may import. Confirm with the user before calling.",
      inputSchema: BulkImportOrdersInput,
      outputSchema: BulkImportOrdersOutput,
      // It adds orders and never changes or deletes existing ones; a second
      // call with the same file is a second import (not idempotent).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args, ctx) => {
      const { csv } = args;
      const caller = getTenant(ctx);
      // The role read from the membership table on this request. The consumer
      // checks it AGAIN before every batch, in case it changes mid-import.
      if (!isAdmin(caller)) return forbidden("bulk_import_orders", caller.role);
      // Step 16: imported orders can't be removed with this server's tools,
      // and a second call imports them twice, so the person confirms first.
      const lines = Math.max(0, csv.split(/\r?\n/).filter((l) => l.trim() !== "").length - 1);
      // Step 20: the rows count against the plan's monthly import rows. The
      // confirmation below already asks; on a large share it also says how much.
      let shareSentence = "";
      if (lines > 0) {
        let share;
        try {
          share = await largeShare(billed(ctx), "bulk_import_orders", "import_rows", lines);
        } catch (error) {
          console.error(`bulk_import_orders plan check failed: ${safeErrorSummary(error)}`);
          return toolError("The server couldn't check your plan's usage just now, so bulk_import_orders did not run and nothing was changed. Try again in a few seconds.");
        }
        if (share.kind === "over") return share.error;
        if (share.kind === "large") shareSentence = ` ${share.sentence}`;
      }
      const confirm = await confirmFirst(ctx, {
        tool: "bulk_import_orders",
        args,
        summary: `Import ${lines} order line(s) from this CSV into your company, in the background. Imported orders can't be removed with these tools, and importing the same file again adds them twice.${shareSentence}`,
        word: "IMPORT",
      });
      if (confirm) return confirm;
      // Step 11: the per-user write limit (src/tools/rate-limit.ts).
      const limited = await checkWriteLimit(caller, "bulk_import_orders");
      if (limited) return limited;
      // Step 20: count the rows against the plan; given back if nothing was queued.
      const reserved = lines > 0 ? await reserveUsage(billed(ctx), "import_rows", lines, "bulk_import_orders") : undefined;
      if (reserved && !reserved.ok) return reserved.error;
      const release = async () => {
        if (reserved?.ok) await reserved.hold.release();
      };
      return withStorageErrors(
        "bulk_import_orders",
        "The import may or may not have started: call get_import_status with no import_id to see the recent imports before trying again.",
        async () => {
          const started = await startImport(caller, csv, reserved?.ok ? reserved.hold.planId : undefined).catch(async (error: unknown) => {
            await release();
            throw error;
          });
          if (!started.ok) {
            await release();
            return toolError(`Nothing was imported: ${started.problem}`);
          }
          const notQueued = started.notQueuedRows
            ? ` ${started.notQueuedRows} row(s) could not be queued and are already marked failed; get_import_status lists them.`
            : "";
          return {
            content: [
              {
                type: "text",
                text:
                  `Import ${started.importId} started: ${started.rows} row(s) in ${started.orders} order(s), split into ${started.batches} batch(es) ` +
                  `that are being imported in the background.${notQueued} Call get_import_status with this import_id to follow it; small imports ` +
                  "usually finish within a minute.",
              },
            ],
            structuredContent: {
              import_id: started.importId,
              rows: started.rows,
              orders: started.orders,
              batches: started.batches,
              rows_not_queued: started.notQueuedRows,
            },
          };
        },
      );
    },
  );
}
