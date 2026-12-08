import { env } from "cloudflare:workers";
import { Client } from "pg";

/**
 * Runs `work` with a database connection to Neon, then always closes it.
 *
 * Why a new Client for every call, and no pool kept between requests: a
 * Worker must not hold state in memory between requests (book lesson 17.4),
 * and an open socket from one request can't be used by another. Neon's pooler
 * (the "-pooler" host in DATABASE_URL) keeps the real Postgres connections
 * warm, so opening ours is cheap. Step 6 moves this to Hyperdrive, which does
 * the same job closer to the Worker; only where the connection string comes
 * from changes.
 *
 * Every query inside `work` must pass values as parameters ($1, $2, ...),
 * never by building SQL strings, and must filter on the caller's org_id.
 */
export async function withDb<T>(work: (db: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: env.DATABASE_URL });

  // A Client emits "error" if the connection drops while it is idle (Neon
  // restarting a compute, a network blip). With no listener, Node-style
  // EventEmitters throw that as an unhandled error and the whole request
  // fails. With one, it is logged, and the query in progress (if any) still
  // rejects normally, so the tool can return a recoverable error.
  let closing = false;
  client.on("error", (error) => {
    // On Workers, closing the socket ourselves also emits "This socket has
    // been closed". That is expected, not a dropped connection, so skip it.
    if (!closing) console.error("Postgres connection error", error);
  });

  await client.connect();
  try {
    return await work(client);
  } finally {
    // Close even when `work` threw. A failed close must not hide the real result.
    closing = true;
    await client.end().catch((error: unknown) => console.error("Postgres close failed", error));
  }
}
