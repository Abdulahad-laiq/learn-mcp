import { env } from "cloudflare:workers";
import { Client } from "pg";
import { withSpan } from "./observability/trace";
import { safeErrorSummary } from "./safe-error";
import type { TenantContext } from "./tenant/context";
import { routeFromRow, TENANT_BINDING, type TenantRoute } from "./tenant/route";

/**
 * Who the database work is for: the company from the tenant context (the
 * verified token), and where its data lives. Tools pass the whole context from
 * getTenant(); a caller that passes only { orgId } (scripts' tests) gets the
 * route looked up here.
 */
export type TenantScope = Pick<TenantContext, "orgId"> & Partial<Pick<TenantContext, "tier" | "databaseBinding">>;

// THE TENANT ROUTER (TENANCY.md, section 2)
//
// One place turns a company into a database connection:
//   shared tier     the shared Neon database, through the HYPERDRIVE binding
//   dedicated tier  the company's own Neon database, through its own
//                   HYPERDRIVE_TENANT_* binding (cloudflare.config.ts)
// Both get the same migrations and the same row-level security, and both run
// the work through forTenant() below, so a tool can't tell which one it got,
// and a routing mistake still meets the row policies.

/**
 * Where a company's data lives, from the tenants table (migration 0008) in the
 * SHARED database. Read as that company (its row is the only one row-level
 * security lets this transaction see), by the connector role, read only.
 */
export async function routeFor(orgId: string): Promise<TenantRoute> {
  // Step 17: its own span, so a trace shows the routing lookup apart from the tool's work.
  const route = await withSpan("db.route_lookup", { org_id: orgId }, () =>
    inTransaction(sharedConnectionString(), orgId, async (db) => {
      const { rows } = await db.query("SELECT tier, database_binding FROM tenants WHERE org_id = $1", [orgId]);
      return routeFromRow(rows[0]);
    }),
  );
  // Fail here, at the start of the request, if this Worker can't reach the
  // company's database, rather than in the middle of a tool call.
  connectionStringFor(route);
  return route;
}

/** The connection string for a route. Never falls back to the shared database. */
function connectionStringFor(route: TenantRoute): string {
  if (route.tier === "shared") return sharedConnectionString();
  const binding = route.databaseBinding;
  if (!binding || !TENANT_BINDING.test(binding)) throw new Error("A dedicated company needs a HYPERDRIVE_TENANT_* binding");
  // Bindings are looked up by name, so the Env type can't list them all.
  const hyperdrive = (env as unknown as Record<string, unknown>)[binding] as Partial<Hyperdrive> | undefined;
  if (typeof hyperdrive?.connectionString !== "string") {
    // Refuse rather than use the shared database: this company's data isn't there.
    throw new Error(`The Hyperdrive binding ${binding} is not configured on this Worker`);
  }
  return hyperdrive.connectionString;
}

function sharedConnectionString(): string {
  return env.HYPERDRIVE.connectionString;
}

/**
 * Runs `work` as one company, in one transaction, in that company's database.
 * EVERY tool, resource and prompt that touches business data goes through
 * this and nothing else; only this file may call withConnection(), and
 * test/architecture.test.ts fails if any other file under src/ opens a
 * connection itself.
 *
 * What it does, in order:
 *   pick the database (the router above)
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
export async function forTenant<T>(ctx: TenantScope, work: (db: Client) => Promise<T>): Promise<T> {
  // An empty company would set nothing (every row has a non-empty org_id), but
  // refuse it loudly: it means a bug upstream, not "no data".
  if (typeof ctx.orgId !== "string" || ctx.orgId.trim() === "") {
    throw new Error("forTenant needs a company (orgId) from the verified token");
  }
  // The context already carries the route read at the start of this request;
  // anything else (tests, scripts) looks it up.
  const route = ctx.tier ? routeFromRow({ tier: ctx.tier, database_binding: ctx.databaseBinding ?? null }) : await routeFor(ctx.orgId);
  const connectionString = connectionStringFor(route);
  logRoute(ctx, route);
  // Step 17: one span per tenant transaction (connect, BEGIN, set_config, the
  // work, COMMIT), named the same everywhere, with the company and the
  // database it went to, never the SQL or the rows.
  const requestId = (ctx as TenantScope & { requestId?: string }).requestId;
  return withSpan(
    "db.transaction",
    { org_id: ctx.orgId, request_id: requestId, tier: route.tier, binding: route.databaseBinding ?? "HYPERDRIVE" },
    () => inTransaction(connectionString, ctx.orgId, work),
  );
}

/**
 * Step 20: runs `work` as one company in the SHARED database, whatever the
 * company's tier. Billing rows (plans, company_plans, checkout_sessions,
 * stripe_events, migration 0018) live there for every company, like the
 * tenants table, so a dedicated company's plan is found in the same place as
 * everyone else's. The same BEGIN, set_config, work, COMMIT as forTenant().
 */
export async function forBilling<T>(orgId: string, work: (db: Client) => Promise<T>): Promise<T> {
  if (typeof orgId !== "string" || orgId.trim() === "") {
    throw new Error("forBilling needs a company (orgId) from a verified source");
  }
  return withSpan("db.billing_transaction", { org_id: orgId }, () => inTransaction(sharedConnectionString(), orgId, work));
}

/**
 * Step 20: the webhook's ONE narrow lookup. A Stripe webhook arrives with no
 * signed-in user, so no company is set and forced row-level security hides
 * every billing row. This calls one of the two SECURITY DEFINER functions of
 * migration 0018, which return only the company a Checkout session or a
 * subscription belongs to (or null), and nothing else. The caller then sets
 * that company with forBilling() before it changes anything.
 */
export async function billingOrgFor(kind: "checkout_session" | "subscription", stripeId: string): Promise<string | null> {
  const fn = kind === "checkout_session" ? "billing_org_for_checkout_session" : "billing_org_for_subscription";
  return withConnection(async (db) => {
    // The function name is one of two fixed strings above, never input.
    const { rows } = await db.query(`SELECT ${fn}($1) AS org_id`, [stripeId]);
    const orgId = rows[0]?.org_id;
    return typeof orgId === "string" && orgId.trim() !== "" ? orgId : null;
  });
}

/**
 * One structured log line per tenant transaction: which company, which tier
 * and which Hyperdrive binding (so which Neon database) it went to. It goes to
 * Workers Logs (observability in cloudflare.config.ts) and `npx cf observability tail`, never
 * to the model: tool replies don't reveal the tier. Company first, per the
 * naming rule; no user data, no SQL, no connection string.
 */
function logRoute(ctx: TenantScope & { requestId?: string }, route: TenantRoute): void {
  console.log(
    JSON.stringify({
      event: "tenant_db",
      org_id: ctx.orgId,
      request_id: ctx.requestId ?? null,
      tier: route.tier,
      binding: route.databaseBinding ?? "HYPERDRIVE",
    }),
  );
}

/** BEGIN, set the company for this transaction only, the work, COMMIT (or ROLLBACK). */
async function inTransaction<T>(connectionString: string, orgId: string, work: (db: Client) => Promise<T>): Promise<T> {
  return withConnection(async (db) => {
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
  }, connectionString);
}

/**
 * Opens a connection to Neon through a Hyperdrive binding (the router picks
 * which; without one, the shared database), runs `work`, always closes it.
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
export async function withConnection<T>(work: (db: Client) => Promise<T>, connectionString: string = sharedConnectionString()): Promise<T> {
  const client = new Client({ connectionString });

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
