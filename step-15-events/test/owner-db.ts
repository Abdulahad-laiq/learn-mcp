import { env } from "cloudflare:workers";
import { Client } from "pg";

/**
 * Runs `work` as the database OWNER, which can change the schema and run the
 * seed function. Only tests use this, to set up and inspect things the Worker
 * itself may not do. The Worker goes through forTenant() (src/db.ts) as the
 * least-privilege connector role, so a test that passes through forTenant() is
 * proof of what the real server can do.
 */
export async function withOwnerDb<T>(work: (db: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: (env as unknown as { TEST_OWNER_DATABASE_URL: string }).TEST_OWNER_DATABASE_URL });
  client.on("error", () => undefined);
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

/**
 * The owner connection, as one company: BEGIN, set_config('app.tenant_id', ..., true),
 * the work, COMMIT. Tests that look at or change a company's rows as the owner
 * use this, because row-level security shows a statement only the company set
 * for its transaction. (On Neon the owner role bypasses RLS anyway; setting the
 * company keeps these tests correct on a plain Postgres too.)
 */
export async function asTenant<T>(orgId: string, work: (db: Client) => Promise<T>): Promise<T> {
  return withOwnerDb(async (db) => {
    await db.query("BEGIN");
    try {
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const result = await work(db);
      await db.query("COMMIT");
      return result;
    } catch (error) {
      await db.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  });
}
