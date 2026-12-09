import { env } from "cloudflare:workers";
import { Client } from "pg";
import { safeErrorSummary } from "./safe-error";

/** Who the database work is for: the company from the verified token. Identity has this shape. */
export interface TenantContext {
  orgId: string;
}

/**
 * Runs `work` as one company, in one transaction. EVERY tool, resource and
 * prompt that touches business data goes through this and nothing else; only
 * this file may call withConnection(), and test/architecture.test.ts fails
 * if any other file under src/ opens a connection itself.
 *
 * What it does, in order:
 *   BEGIN
 *   SELECT set_config('app.tenant_id', $1, true)    the company, from the verified token
 *   ...work: the tool's queries...
 *   COMMIT                                          (ROLLBACK if work throws)
 *
 * The `true` makes the setting local to this transaction, so it disappears at
 * COMMIT or ROLLBACK. That matters because of pooling: Hyperdrive lends a real
 * connection for the length of a transaction and then hands it to someone else
 * (book lesson 19.9). A company set for the whole session would still be set
 * for the next request on that connection; a transaction-local one cannot be.
 * The row-level security policies (migration 0007) compare every row's org_id
 * to this setting, so a query that forgets its own `WHERE org_id = $1` still
 * cannot see or write another company's rows.
 *
 * The company is passed as a parameter ($1), never put into the SQL text.
 */
export async function forTenant<T>(ctx: TenantContext, work: (db: Client) => Promise<T>): Promise<T> {
  // An empty company would set nothing (every row has a non-empty org_id), but
  // refuse it loudly: it means a bug upstream, not "no data".
  if (typeof ctx.orgId !== "string" || ctx.orgId.trim() === "") {
    throw new Error("forTenant needs a company (orgId) from the verified token");
  }
  return withConnection(async (db) => {
    await db.query("BEGIN");
    try {
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [ctx.orgId]);
      const result = await work(db);
      await db.query("COMMIT");
      return result;
    } catch (error) {
      await db.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  });
}

/**
 * Opens a connection to Neon through Hyperdrive, runs `work`, always closes it.
 * A connection with no company set sees no rows; the way to get one that does
 * is forTenant(). Only this file calls it.
 *
 * What pooling changes: opening a Postgres connection from a Worker costs
 * several network round trips (TCP, TLS, authentication), and every request is
 * a fresh Worker, so without a pool each request pays that, and many requests
 * at once open many connections, which Postgres limits. Hyperdrive keeps a
 * pool of already-open connections to Neon, so `client.connect()` here is a
 * short hop to Hyperdrive, not a full handshake with Neon, and Neon sees a
 * steady few connections instead of one per request. We still create a Client
 * per request and close it at the end: a Worker keeps no state between
 * requests (book lesson 17.4), and "closing" hands the real connection back to
 * Hyperdrive's pool.
 */
export async function withConnection<T>(work: (db: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });

  // A Client emits "error" if the connection drops while it is idle (Neon
  // restarting a compute, a network blip). With no listener, Node-style
  // EventEmitters throw that as an unhandled error and the whole request
  // fails. With one, it is logged, and the query in progress (if any) still
  // rejects normally, so the tool can return a recoverable error.
  let closing = false;
  client.on("error", (error) => {
    // On Workers, closing the socket ourselves also emits "This socket has
    // been closed". That is expected, not a dropped connection, so skip it.
    // Logged without the message: see safe-error.ts.
    if (!closing) console.error("Postgres connection error:", safeErrorSummary(error));
  });

  await client.connect();
  try {
    return await work(client);
  } finally {
    // Close even when `work` threw. A failed close must not hide the real result.
    closing = true;
    await client.end().catch((error: unknown) => console.error("Postgres close failed:", safeErrorSummary(error)));
  }
}
