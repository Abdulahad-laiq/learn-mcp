import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db";
import { logInventoryEvent } from "../observability/events";
import { signedQuantity } from "../inventory/movement";
import { NotEnoughStock, recordMovement } from "../inventory/queries";
import { getTenant } from "../tenant";
import { toolError, withStorageErrors } from "./errors";
import { checkWriteLimit } from "./rate-limit";

const RecordStockMovementInput = z.object({
  sku: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9-]{0,31}$/, { error: "use the product's SKU, such as BR-5K (find_products gives it)." }),
  location: z.string().trim().min(1).max(100).default("Main stockroom").describe("The location's exact name."),
  reason: z.enum(["received", "sold", "adjusted", "returned"]).describe("received and returned add stock; sold takes it away; adjusted is a count correction (quantity may be negative)."),
  quantity: z
    .number()
    .int()
    .min(-100000)
    .max(100000)
    .refine((n) => n !== 0, { error: "quantity can't be 0." })
    .describe("How many units. Positive for received and returned; for sold give the units sold (positive); for adjusted, + or -."),
  note: z.string().trim().max(500).optional().describe("Optional, such as a delivery note number."),
  idempotency_key: z
    .string()
    .trim()
    .min(8)
    .max(64)
    .describe("A unique ID for this one movement (for example a UUID). Send the SAME key when retrying, so the movement is never counted twice."),
});

const RecordStockMovementOutput = z.object({
  status: z.enum(["recorded", "already_recorded"]),
  sku: z.string(),
  location: z.string(),
  on_hand: z.number().describe("Units on hand at that location after the movement."),
});

export function registerRecordStockMovement(server: McpServer): void {
  server.registerTool(
    "record_stock_movement",
    {
      title: "Record a stock movement",
      description:
        "Record stock received, sold, returned or adjusted after a count, for one product at one location, and update " +
        "the stock on hand. Safe to retry with the same idempotency_key. Stock can't go below zero.",
      inputSchema: RecordStockMovementInput,
      outputSchema: RecordStockMovementOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ sku, location, reason, quantity, note, idempotency_key }, ctx) => {
      const caller = getTenant(ctx);
      const limited = await checkWriteLimit(caller, "record_stock_movement");
      if (limited) return limited;
      const qtyChange = signedQuantity(reason, quantity);
      try {
        const result = await forTenant(caller, (db) =>
          recordMovement(db, caller.orgId, { sku, location, qtyChange, reason, note, userId: caller.userId, idempotencyKey: idempotency_key }),
        );
        if (result.status === "unknown_product") return toolError(`No product with SKU ${sku} in your catalog. Use find_products to get the right SKU.`);
        if (result.status === "unknown_location") return toolError(`No location named "${location}". Use get_stock_levels to see your locations.`);
        logInventoryEvent(caller, { event: "stock_movement", reason, outcome: result.status });
        const verb = result.status === "already_recorded" ? "was already recorded (same idempotency_key); nothing changed" : "recorded";
        return {
          content: [{ type: "text" as const, text: `Movement ${verb}: ${sku} at ${location} now has ${result.on_hand} on hand.` }],
          structuredContent: { status: result.status, sku: result.sku, location: result.location, on_hand: result.on_hand },
        };
      } catch (error) {
        if (error instanceof NotEnoughStock) {
          logInventoryEvent(caller, { event: "stock_movement", reason, outcome: "not_enough_stock" });
          return toolError(`Only ${error.onHand} of ${sku} are on hand at ${location}, so taking ${Math.abs(qtyChange)} would go below zero. Nothing was recorded. Check the count with the user.`);
        }
        return withStorageErrors("record_stock_movement", "Retry with the SAME idempotency_key: it can't be counted twice.", () => Promise.reject(error));
      }
    },
  );
}
