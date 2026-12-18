import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { z } from "zod";
import { tenantKey, type TenantContext } from "../tenant";

// Each company's own settings (book lesson 19.11). Neon is the source of
// truth (company_settings, migration 0009, under row-level security); Workers
// KV keeps a copy under org:<orgId>:settings so most reads skip the database.
// The key comes only from tenantKey(ctx, "settings"): no tool input ever
// names a key, so one company can't read or clear another's cache entry.

/** The settings a company can change. One Zod schema: the type, the check and the JSON Schema. */
export const CompanySettings = z.object({
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/, { error: "must be a three-letter ISO 4217 code in capitals, such as PKR or USD." })
    .describe("The company's currency, as a three-letter ISO 4217 code such as PKR, USD or AED."),
  fiscal_year_start_month: z
    .int({ error: "must be a whole number from 1 to 12." })
    .min(1)
    .max(12)
    .describe("The month the financial year starts: 1 for January, 7 for July."),
  sales_threshold: z
    .number({ error: "must be a number." })
    .min(0, { error: "can't be negative." })
    .max(1_000_000_000_000, { error: "is too large." })
    .multipleOf(0.01, { error: "can have at most two decimal places." })
    .describe("An order whose total is at or above this amount, in the company's currency, counts as a large sale."),
});
export type CompanySettings = z.infer<typeof CompanySettings>;

/** What a read returns: the settings (null if none are saved yet) and when they last changed. */
export const StoredSettings = z.object({
  settings: CompanySettings.nullable(),
  updated_at: z.string().nullable(),
});
export type StoredSettings = z.infer<typeof StoredSettings>;

/** How long a cached copy may live. An update clears it at once (where KV allows, see clearCachedSettings). */
const CACHE_TTL_SECONDS = 300;

/** org:<orgId>:settings, for the caller's company only. */
export function settingsKey(ctx: Pick<TenantContext, "orgId">): string {
  return tenantKey(ctx, "settings");
}

/** Reads the company's row. Run inside forTenant(), which sets the company. */
export async function readSettings(db: Client, orgId: string): Promise<StoredSettings> {
  const { rows } = await db.query<{ currency: string; fiscal_year_start_month: number; sales_threshold: string; updated_at: Date }>(
    `SELECT currency, fiscal_year_start_month, sales_threshold, updated_at
       FROM company_settings WHERE org_id = $1`,
    [orgId],
  );
  const row = rows[0];
  if (!row) return { settings: null, updated_at: null };
  return {
    settings: { currency: row.currency, fiscal_year_start_month: row.fiscal_year_start_month, sales_threshold: Number(row.sales_threshold) },
    updated_at: row.updated_at.toISOString(),
  };
}

/**
 * Saves a change. With no row yet, every field is needed (there is no shared
 * default to fill gaps from); with a row, only the fields given change.
 * Returns null if a field is missing for a first save, listing which.
 */
export async function writeSettings(
  db: Client,
  orgId: string,
  userId: string,
  change: Partial<CompanySettings>,
): Promise<StoredSettings | { missing: (keyof CompanySettings)[] }> {
  const current = await readSettings(db, orgId);
  const merged = { ...current.settings, ...change };
  const missing = (Object.keys(CompanySettings.shape) as (keyof CompanySettings)[]).filter((k) => merged[k] === undefined);
  if (missing.length) return { missing };
  const next = CompanySettings.parse(merged);
  const { rows } = await db.query<{ updated_at: Date }>(
    `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (org_id) DO UPDATE
       SET currency = EXCLUDED.currency,
           fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
           sales_threshold = EXCLUDED.sales_threshold,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()
     RETURNING updated_at`,
    [orgId, next.currency, next.fiscal_year_start_month, next.sales_threshold, userId],
  );
  return { settings: next, updated_at: rows[0]!.updated_at.toISOString() };
}

/**
 * The cached copy, or undefined on a miss. A cache that can't be read, or
 * holds something that doesn't match the schema, counts as a miss: the
 * database answers instead, so the cache can only ever make a read faster.
 */
export async function getCachedSettings(ctx: Pick<TenantContext, "orgId">): Promise<StoredSettings | undefined> {
  try {
    const cached = await env.CACHE.get(settingsKey(ctx), "json");
    const parsed = StoredSettings.safeParse(cached);
    return parsed.success && parsed.data.settings ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Caches a read. A company with no settings yet isn't cached, so its first save shows at once. */
export async function cacheSettings(ctx: Pick<TenantContext, "orgId">, stored: StoredSettings): Promise<void> {
  if (!stored.settings) return;
  try {
    await env.CACHE.put(settingsKey(ctx), JSON.stringify(stored), { expirationTtl: CACHE_TTL_SECONDS });
  } catch {
    // A cache that can't be written only makes the next read slower.
  }
}

/**
 * Clears the cached copy after an update. KV deletes reach the location that
 * made them at once, but other Cloudflare locations may still serve the old
 * copy for up to about 60 seconds (KV is eventually consistent).
 */
export async function clearCachedSettings(ctx: Pick<TenantContext, "orgId">): Promise<void> {
  await env.CACHE.delete(settingsKey(ctx));
}

/**
 * Step 19: the two settings the screens use, the currency every amount is
 * written in and the large-sale threshold the table highlights. Read from the
 * cache, or from Neon inside the caller's own transaction (db), then cached.
 * Null when the company hasn't saved settings yet: the screens then show
 * plain numbers and highlight nothing.
 */
export async function displaySettings(
  ctx: Pick<TenantContext, "orgId">,
  db: Client,
): Promise<{ currency: string | null; largeSale: number | null }> {
  let stored = await getCachedSettings(ctx);
  if (!stored) {
    stored = await readSettings(db, ctx.orgId);
    await cacheSettings(ctx, stored);
  }
  return { currency: stored.settings?.currency ?? null, largeSale: stored.settings?.sales_threshold ?? null };
}
