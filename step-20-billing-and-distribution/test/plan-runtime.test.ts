import { introspectWorkflowInstance } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { currentPlan, recordCheckoutSession } from "../src/billing/store";
import { hmacHex } from "../src/billing/webhook";
import { forTenant } from "../src/db";
import { handleImportBatch } from "../src/imports/consumer";
import { parseOrdersCsv, toBatches } from "../src/imports/csv";
import { batchMessages } from "../src/imports/messages";
import { importStatus, insertImport } from "../src/imports/store";
import { PARAMS_VERSION, yearPeriod, type SalesReportParams } from "../src/reports/params";
import { loadReport } from "../src/reports/store";
import { ALL_SCOPES, signUpAndConnect, type TestUser } from "./auth";
import { SLOW } from "./mcp";
import { asTenant, withOwnerDb } from "./owner-db";

// Step 20, prompt 5: a cancellation while a report or an import is queued
// stops the work at its next run-time check, instead of finishing on a plan
// the company no longer has (src/billing/runtime.ts).
//
// Each company pays for Business and then cancels, both through signed
// webhook events (no Stripe call), exactly as Stripe would send them.

const BASE = "http://localhost";
const WEBHOOK_SECRET = (env as unknown as { STRIPE_WEBHOOK_SECRET: string }).STRIPE_WEBHOOK_SECRET;
/** Event times that only go forward, so no event here is "older than the last change" by accident. */
let clock = Math.floor(Date.now() / 1000) - 3600;
const tick = () => (clock += 10);
const ids = (prefix: string) => `${prefix}_test${crypto.randomUUID().replace(/-/g, "")}`;

function orgIdOf(user: TestUser): string {
  const payload = user.token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(payload)).org_id;
}

async function deliver(event: Record<string, unknown>): Promise<void> {
  const body = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const header = `t=${t},v1=${await hmacHex(WEBHOOK_SECRET, `${t}.${body}`)}`;
  const response = await exports.default.fetch(`${BASE}/stripe/webhook`, { method: "POST", headers: { "stripe-signature": header, "content-type": "application/json" }, body });
  expect(response.status).toBe(200);
}

/** The company buys Business on Stripe; returns its subscription ID. */
async function subscribe(orgId: string, owner: TestUser): Promise<{ subscription: string; at: number }> {
  const sessionId = ids("cs");
  const subscription = ids("sub");
  const at = tick();
  await recordCheckoutSession(orgId, sessionId, "business", owner.userId);
  await deliver({
    id: ids("evt"),
    type: "checkout.session.completed",
    created: at,
    data: { object: { id: sessionId, object: "checkout.session", mode: "subscription", payment_status: "paid", customer: ids("cus"), subscription } },
  });
  expect((await currentPlan(orgId)).plan.id).toBe("business");
  return { subscription, at };
}

/** The company cancels: Stripe sends customer.subscription.deleted. */
async function cancel(orgId: string, sub: { subscription: string; at: number }): Promise<void> {
  const created = tick();
  await deliver({
    id: ids("evt"),
    type: "customer.subscription.deleted",
    created,
    data: { object: { id: sub.subscription, object: "subscription", customer: ids("cus"), status: "canceled", items: { data: [{ price: { lookup_key: "stockroom_business_monthly" }, current_period_end: created }] } } },
  });
  expect((await currentPlan(orgId)).plan.id).toBe("free");
}

function fakeBatch(bodies: unknown[]) {
  const messages = bodies.map((body, i) => ({ id: `m${i}`, timestamp: new Date(), body, attempts: 1, ack: vi.fn(), retry: vi.fn() }));
  return { batch: { queue: "learn-mcp-step-20-order-imports", messages, ackAll: vi.fn(), retryAll: vi.fn() } as unknown as MessageBatch<unknown>, messages };
}

let owner: TestUser;
let O: string;
let customer: string;
let product: string;
let year: number;

beforeAll(async () => {
  // A real new company: Free until it pays.
  owner = await signUpAndConnect("Cora Cancel", ALL_SCOPES, "free");
  O = orgIdOf(owner);
  await withOwnerDb((db) => db.query("SELECT staging.copy_demo_sales($1)", [O]));
  await asTenant(O, async (db) => {
    customer = (await db.query("SELECT name FROM customers WHERE org_id = $1 ORDER BY name LIMIT 1", [O])).rows[0].name;
    product = (await db.query("SELECT name FROM products WHERE org_id = $1 ORDER BY name LIMIT 1", [O])).rows[0].name;
    year = (await db.query("SELECT extract(year FROM max(order_date))::int AS y FROM orders WHERE org_id = $1", [O])).rows[0].y;
  });
}, SLOW);

describe("a cancellation while work is queued", () => {
  it("stops an import's remaining batches at the next batch's plan check", async () => {
    const sub = await subscribe(O, owner);
    // 60 one-line orders: two batches, counted on Business (as bulk_import_orders sends them).
    const csv = ["order_ref,order_date,customer,product,quantity", ...Array.from({ length: 60 }, (_, i) => `C-${i},2024-06-01,${customer},${product},1`)].join("\n");
    const parsed = parseOrdersCsv(csv);
    if (!parsed.ok) throw new Error(parsed.problem);
    const importId = crypto.randomUUID();
    const batches = toBatches(parsed.orders);
    await forTenant({ orgId: O }, (db) =>
      insertImport(db, O, { importId, createdBy: owner.userId, rowsTotal: parsed.rows, ordersTotal: parsed.orders.length, batchesTotal: batches.length }),
    );
    const messages = batchMessages({ orgId: O, userId: owner.userId, requestId: "test" }, importId, batches, "business");
    expect(messages.length).toBe(2);
    expect(messages[0]!.plan).toBe("business");

    await handleImportBatch(fakeBatch([messages[0]]).batch);
    await cancel(O, sub);
    const second = fakeBatch([messages[1]]);
    await handleImportBatch(second.batch);
    // Stopped, not retried: retrying would not bring the plan back.
    expect(second.messages[0]!.ack).toHaveBeenCalled();
    expect(second.messages[0]!.retry).not.toHaveBeenCalled();

    const status = await forTenant({ orgId: O }, (db) => importStatus(db, O, owner.userId, importId));
    expect(status).toMatchObject({ state: "refused", finished: true, rows_imported: 50, rows_failed: 10, failure_summary: [{ problem: "refused", rows: 10 }] });
    expect(status!.refused_reason).toMatch(/plan changed from Business to Free after this import started/);
  }, SLOW);

  it("stops a queued report at its run-time check, before it reads or saves anything", async () => {
    const sub = await subscribe(O, owner);
    // Counted on Business, then the company cancels before the run reaches its first check.
    await cancel(O, sub);
    const reportId = crypto.randomUUID();
    const params: SalesReportParams = {
      kind: "sales-report",
      version: PARAMS_VERSION,
      tenant: { orgId: O, userId: owner.userId, requestId: "test" },
      reportId,
      period: yearPeriod(year),
      confirmed: false,
      plan: "business",
    };
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
    await env.SALES_REPORTS.create({ id: reportId, params });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toMatchObject({ status: "refused" });
    const row = await forTenant({ orgId: O }, (db) => loadReport(db, O, reportId));
    expect(row).toMatchObject({ status: "refused", totals: null });
    expect(row!.reason).toMatch(/plan changed from Business to Free after this report started/);
  }, SLOW);

  it("lets work counted on Free go on: Free can't be cancelled further", async () => {
    // The company is on Free now. A report counted on Free passes the check.
    const reportId = crypto.randomUUID();
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
    await env.SALES_REPORTS.create({
      id: reportId,
      params: { kind: "sales-report", version: PARAMS_VERSION, tenant: { orgId: O, userId: owner.userId, requestId: "test" }, reportId, period: yearPeriod(year), confirmed: false, plan: "free" },
    });
    await instance.waitForStepResult({ name: "save report" });
    const row = await forTenant({ orgId: O }, (db) => loadReport(db, O, reportId));
    expect(row!.status).not.toBe("refused");
  }, SLOW);
});
