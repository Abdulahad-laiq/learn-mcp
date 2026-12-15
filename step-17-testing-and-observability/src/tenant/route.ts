import { z } from "zod";
import { TIERS, type Tier } from "./context";

/**
 * Where one company's business data lives: the tier, and for the dedicated
 * tier the name of the Hyperdrive binding that reaches its own database.
 * Read from the tenants table (migration 0008) by the router in src/db.ts.
 */
export interface TenantRoute {
  readonly tier: Tier;
  readonly databaseBinding: string | null;
}

/** Every company starts here: the shared database, with row-level security. */
export const SHARED_ROUTE: TenantRoute = Object.freeze({ tier: "shared", databaseBinding: null });

/** Only HYPERDRIVE_TENANT_* bindings can be a company's own database, never the shared HYPERDRIVE. */
export const TENANT_BINDING = /^HYPERDRIVE_TENANT_[A-Z0-9_]+$/;

const TenantRow = z
  .object({
    tier: z.enum(TIERS),
    database_binding: z.string().regex(TENANT_BINDING).nullable(),
  })
  .refine((row) => (row.tier === "dedicated") === (row.database_binding !== null), {
    error: "a dedicated company needs a database binding, and a shared one must not have one",
  });

/**
 * Turns the company's row in the tenants table (or no row) into a route.
 * No row means shared. A row that doesn't make sense throws: a dedicated
 * company's data must never be looked for in the shared database instead.
 * The table's CHECK constraints already refuse such rows; this is the
 * second wall.
 */
export function routeFromRow(row: unknown): TenantRoute {
  if (row === undefined || row === null) return SHARED_ROUTE;
  const parsed = TenantRow.safeParse(row);
  if (!parsed.success) throw new Error("The tenants table has an invalid row for this company");
  return Object.freeze({ tier: parsed.data.tier, databaseBinding: parsed.data.database_binding });
}
