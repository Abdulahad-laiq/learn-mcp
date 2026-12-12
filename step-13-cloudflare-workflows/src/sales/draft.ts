import { forTenant, type TenantScope } from "../db";
import { suggest } from "./create-order";

// The Neon side of the draft order (step 11). The draft itself lives in the
// user's UserState Durable Object; these read the company's customers,
// products and prices so the draft holds only real names, and so view_draft
// can show what the order would cost right now. Nothing here writes.

export type NameCheck =
  | { ok: true; customer: string | undefined; products: Map<string, string> }
  | { ok: false; problems: string[] };

/**
 * Checks a customer name and product names against the caller's company, and
 * returns each one spelled as the catalog spells it (keyed by lower case).
 * Every problem comes back at once, with close matches, like create_order.
 */
export async function checkDraftNames(ctx: TenantScope, customer: string | undefined, products: string[]): Promise<NameCheck> {
  return forTenant(ctx, async (db) => {
    const problems: string[] = [];
    let customerName: string | undefined;
    if (customer !== undefined) {
      const { rows } = await db.query<{ name: string }>("SELECT name FROM customers WHERE org_id = $1 AND lower(name) = lower($2)", [ctx.orgId, customer]);
      if (rows.length === 1) customerName = rows[0]!.name;
      else problems.push(`No customer named "${customer}".${await suggest(db, "customers", ctx.orgId, customer)}`);
    }
    const wanted = [...new Set(products.map((p) => p.toLowerCase()))];
    const { rows } = await db.query<{ name: string }>("SELECT name FROM products WHERE org_id = $1 AND lower(name) = ANY($2::text[])", [ctx.orgId, wanted]);
    const found = new Map(rows.map((r) => [r.name.toLowerCase(), r.name]));
    for (const name of products) {
      if (!found.has(name.toLowerCase()) && !problems.some((p) => p.startsWith(`No product named "${name}"`))) {
        problems.push(`No product named "${name}".${await suggest(db, "products", ctx.orgId, name)}`);
      }
    }
    return problems.length > 0 ? { ok: false, problems } : { ok: true, customer: customerName, products: found };
  });
}

export interface PricedLine {
  product: string;
  quantity: number;
  /** The catalog price now, or null if the product has been deleted since it was added. */
  unit_price: number | null;
  line_total: number | null;
}

/** Today's catalog price for each draft line. The real price is fixed when the order is created. */
export async function priceDraft(ctx: TenantScope, lines: { product: string; quantity: number }[]): Promise<{ lines: PricedLine[]; estimated_total: number }> {
  if (lines.length === 0) return { lines: [], estimated_total: 0 };
  const prices = await forTenant(ctx, async (db) => {
    const { rows } = await db.query<{ name: string; list_price: number }>(
      "SELECT name, list_price::float8 AS list_price FROM products WHERE org_id = $1 AND lower(name) = ANY($2::text[])",
      [ctx.orgId, lines.map((l) => l.product.toLowerCase())],
    );
    return new Map(rows.map((r) => [r.name.toLowerCase(), r.list_price]));
  });
  const priced = lines.map((l) => {
    const unit_price = prices.get(l.product.toLowerCase()) ?? null;
    return { ...l, unit_price, line_total: unit_price === null ? null : Math.round(unit_price * l.quantity * 100) / 100 };
  });
  const estimated_total = Math.round(priced.reduce((sum, l) => sum + (l.line_total ?? 0), 0) * 100) / 100;
  return { lines: priced, estimated_total };
}
