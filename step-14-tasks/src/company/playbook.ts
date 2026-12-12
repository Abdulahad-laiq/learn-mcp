import type { Client } from "pg";
import { z } from "zod";

// Each company's sales playbook (step 10, migration 0012): its monthly sales
// target, the product terms its people follow, and its sign-off steps. Neon
// is the source of truth, under row-level security; the company-playbook
// skill (src/skills/company-playbook.ts) is built from it on every request.
//
// An admin types these lines, and they end up in text the model reads. So
// they are kept as plain one-line DATA: no line breaks (a line can't start a
// new heading or section of the skill), no backticks (it can't close the code
// block it is quoted in), no angle brackets (it can't pretend to be markup),
// and short. That is not a filter for "bad words": it only keeps the text
// inside the box the skill puts it in. What keeps a line from acting as an
// instruction is the skill's fixed wording around it, and the server checks
// every action anyway (lesson 20.12).

/**
 * One line of a playbook: printable, one line, no `, < or >.
 * The control-character range is spelled out (\x00-\x1F, \x7F-\x9F) rather than \p{Cc}: the regex becomes a JSON Schema
 * "pattern", and ChatGPT loaded none of this server's tools while a pattern used a Unicode property escape.
 */
const PlaybookLine = z
  .string()
  .trim()
  .min(1, { error: "can't be empty." })
  .max(200, { error: "must be at most 200 characters." })
  .regex(/^[^\x00-\x1F\x7F-\x9F`<>]+$/, { error: "must be one line of plain text, without line breaks, backticks (`) or angle brackets (< >)." });

/** The playbook an admin can set. One Zod schema: the type, the check and the JSON Schema. */
export const CompanyPlaybook = z.object({
  monthly_revenue_target: z
    .number({ error: "must be a number." })
    .min(0, { error: "can't be negative." })
    .max(1_000_000_000_000, { error: "is too large." })
    .multipleOf(0.01, { error: "can have at most two decimal places." })
    .nullable()
    .describe("Revenue the company aims for each month, in its own currency (see get_company_settings). null for no target."),
  product_terms: z
    .array(PlaybookLine)
    .max(10, { error: "can have at most 10 lines." })
    .describe("Up to 10 short lines on the company's product and payment terms, such as 'Cash-and-carry customers pay on delivery.'"),
  sign_off_steps: z
    .array(PlaybookLine)
    .max(8, { error: "can have at most 8 lines." })
    .describe("Up to 8 short lines saying who must approve what, such as 'Orders at or above the large-sale threshold need the sales manager's OK.'"),
});
export type CompanyPlaybook = z.infer<typeof CompanyPlaybook>;

/** What a read returns: the playbook (null if none is saved), its version and when it last changed. */
export const StoredPlaybook = z.object({
  playbook: CompanyPlaybook.nullable(),
  version: z.number().nullable(),
  updated_at: z.string().nullable(),
});
export type StoredPlaybook = z.infer<typeof StoredPlaybook>;

const EMPTY: CompanyPlaybook = { monthly_revenue_target: null, product_terms: [], sign_off_steps: [] };

/** Reads the company's playbook. Run inside forTenant(), which sets the company. */
export async function readPlaybook(db: Client, orgId: string): Promise<StoredPlaybook> {
  const { rows } = await db.query<{
    monthly_revenue_target: string | null;
    product_terms: string[];
    sign_off_steps: string[];
    version: number;
    updated_at: Date;
  }>(
    `SELECT monthly_revenue_target, product_terms, sign_off_steps, version, updated_at
       FROM company_playbooks WHERE org_id = $1`,
    [orgId],
  );
  const row = rows[0];
  if (!row) return { playbook: null, version: null, updated_at: null };
  return {
    playbook: {
      monthly_revenue_target: row.monthly_revenue_target === null ? null : Number(row.monthly_revenue_target),
      product_terms: row.product_terms,
      sign_off_steps: row.sign_off_steps,
    },
    version: row.version,
    updated_at: row.updated_at.toISOString(),
  };
}

/**
 * Saves a change: only the fields given change, and a first save starts from
 * an empty playbook. Every save raises the version, even one that repeats the
 * same values, so the skill's content (and digest) always moves with a save.
 */
export async function writePlaybook(db: Client, orgId: string, userId: string, change: Partial<CompanyPlaybook>): Promise<StoredPlaybook> {
  const current = await readPlaybook(db, orgId);
  const next = CompanyPlaybook.parse({ ...EMPTY, ...current.playbook, ...change });
  const { rows } = await db.query<{ version: number; updated_at: Date }>(
    `INSERT INTO company_playbooks (org_id, monthly_revenue_target, product_terms, sign_off_steps, updated_by)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (org_id) DO UPDATE
       SET monthly_revenue_target = EXCLUDED.monthly_revenue_target,
           product_terms = EXCLUDED.product_terms,
           sign_off_steps = EXCLUDED.sign_off_steps,
           version = company_playbooks.version + 1,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()
     RETURNING version, updated_at`,
    [orgId, next.monthly_revenue_target, next.product_terms, next.sign_off_steps, userId],
  );
  return { playbook: next, version: rows[0]!.version, updated_at: rows[0]!.updated_at.toISOString() };
}
