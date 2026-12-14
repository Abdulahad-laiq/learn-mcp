import { introspectWorkflowInstance, type WorkflowInstanceIntrospector } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db";
import { APPROVAL_EVENT, PARAMS_VERSION, yearPeriod, type SalesReportParams } from "../src/reports/params";
import { loadReport } from "../src/reports/store";
import { mergePages, type PageTotals } from "../src/reports/totals";
import { connectTo, signUpAndConnect, type TestUser } from "./auth";
import { callConfirmed, callTool, rpc, SLOW, useToken } from "./mcp";
import { asTenant, withOwnerDb } from "./owner-db";

// Step 13: the sales report Workflow, run for real in the local Workflows
// engine against the test's Neon branch. The introspector lets a test make a
// step fail on purpose, so retries and failures happen exactly when the test
// says, with the retry delays switched off so the run takes seconds.

function orgIdOf(user: TestUser): string {
  const payload = user.token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(payload)).org_id;
}

let owner: TestUser; // owns company O, which has the demo sales
let O: string;
let year: number;
/** The year's totals, worked out by one plain SQL query, to check the Workflow's paging and adding up. */
let expected: { orders: number; revenueCents: number; units: number };

beforeAll(async () => {
  owner = await signUpAndConnect("Rania Reporter");
  O = orgIdOf(owner);
  await withOwnerDb((db) => db.query("SELECT staging.copy_demo_sales($1)", [O]));
  await asTenant(O, async (db) => {
    year = (await db.query("SELECT extract(year FROM max(order_date))::int AS y FROM orders WHERE org_id = $1", [O])).rows[0].y;
    const { rows } = await db.query(
      `SELECT (SELECT count(*) FROM orders WHERE org_id = $1 AND extract(year FROM order_date) = $2)::int AS orders,
              coalesce(sum(round(i.quantity * i.unit_price * 100)), 0)::bigint AS cents,
              coalesce(sum(i.quantity), 0)::int AS units
         FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
        WHERE o.org_id = $1 AND extract(year FROM o.order_date) = $2`,
      [O, year],
    );
    expected = { orders: rows[0].orders, revenueCents: Number(rows[0].cents), units: rows[0].units };
  });
}, SLOW);

function paramsFor(user: TestUser, orgId: string, reportId: string, forYear = year): SalesReportParams {
  return { kind: "sales-report", version: PARAMS_VERSION, tenant: { orgId, userId: user.userId, requestId: "test" }, reportId, period: yearPeriod(forYear), confirmed: false };
}

async function reportRow(orgId: string, reportId: string) {
  return forTenant({ orgId }, (db) => loadReport(db, orgId, reportId));
}

describe("adding up the pages", () => {
  const page = (over: Partial<PageTotals>): PageTotals => ({ lastOrderId: 1, done: false, orders: 0, byMonth: [], byProduct: [], byCustomer: [], ...over });

  it("adds two pages exactly, in whole cents, whatever their order", () => {
    const a = page({
      orders: 2,
      byMonth: [{ month: "2026-01", orders: 2, units: 3, revenueCents: 1010 }],
      byProduct: [{ productId: 7, name: "Tea", units: 3, revenueCents: 1010 }],
      byCustomer: [{ customerId: 1, name: "Ali", orders: 2, revenueCents: 1010 }],
    });
    const b = page({
      orders: 1,
      done: true,
      byMonth: [{ month: "2026-12", orders: 1, units: 1, revenueCents: 20 }],
      byProduct: [{ productId: 7, name: "Tea", units: 1, revenueCents: 20 }],
      byCustomer: [{ customerId: 1, name: "Ali", orders: 1, revenueCents: 20 }],
    });
    const report = mergePages(yearPeriod(2026), [a, b]);
    expect(report).toMatchObject({ orders: 3, units: 4, revenueCents: 1030, products: 1, customers: 1 });
    expect(report.byMonth).toHaveLength(12);
    expect(report.byMonth[0]).toMatchObject({ month: "2026-01", orders: 2 });
    expect(report.byMonth[11]).toMatchObject({ month: "2026-12", revenueCents: 20 });
    expect(report.topCustomers[0]).toMatchObject({ name: "Ali", orders: 3, revenueCents: 1030 });
    expect(mergePages(yearPeriod(2026), [b, a])).toEqual(report);
  });

  it("lists at most ten products and customers, biggest first", () => {
    const byProduct = Array.from({ length: 15 }, (_, i) => ({ productId: i, name: `P${i}`, units: 1, revenueCents: i * 100 }));
    const report = mergePages(yearPeriod(2026), [page({ byProduct })]);
    expect(report.topProducts).toHaveLength(10);
    expect(report.topProducts[0]!.productId).toBe(14);
    expect(report.products).toBe(15);
  });
});

describe("the sales report Workflow", () => {
  it(
    "reads the year in pages, adds it up exactly and saves a ready report owned by the user",
    async () => {
      const reportId = crypto.randomUUID();
      await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
      await env.SALES_REPORTS.create({ id: reportId, params: paramsFor(owner, O, reportId) });
      // Built and saved; the run now waits for an admin (the next describe).
      await instance.waitForStepResult({ name: "save report" });

      const row = await reportRow(O, reportId);
      expect(row).toMatchObject({ status: "ready", stage: "waiting_for_approval", created_by: owner.userId, year });
      expect(row!.pages_read).toBeGreaterThanOrEqual(1);
      expect(row!.totals).toMatchObject({ period: yearPeriod(year), ...expected });
      expect(row!.totals!.byMonth).toHaveLength(12);
      expect(row!.totals!.topProducts.length).toBeGreaterThan(0);
    },
    SLOW,
  );

  it(
    "retries a page read that fails, and finishes with the same totals",
    async () => {
      const reportId = crypto.randomUUID();
      await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
      await instance.modify(async (m) => {
        await m.disableRetryDelays();
        // Neon "asleep" twice; the step has 5 retries, so the third try works.
        await m.mockStepError({ name: "read orders page 1" }, new Error("connection timeout"), 2);
      });
      await env.SALES_REPORTS.create({ id: reportId, params: paramsFor(owner, O, reportId) });
      await instance.waitForStepResult({ name: "save report" });
      expect((await reportRow(O, reportId))!.totals).toMatchObject(expected);
    },
    SLOW,
  );

  it(
    "marks the report failed, in words safe to show, when a step fails on every retry",
    async () => {
      const reportId = crypto.randomUUID();
      await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
      await instance.modify(async (m) => {
        await m.disableRetryDelays();
        await m.mockStepError({ name: "read orders page 1" }, new Error("connection to ep-secret-host refused"));
      });
      await env.SALES_REPORTS.create({ id: reportId, params: paramsFor(owner, O, reportId) });
      await instance.waitForStatus("errored");
      const row = await reportRow(O, reportId);
      expect(row).toMatchObject({ status: "failed", totals: null });
      expect(row!.reason).toMatch(/could not be built/);
      expect(row!.reason).not.toMatch(/ep-secret-host/);
    },
    SLOW,
  );

  it(
    "builds nothing for a user who was removed from the company after asking",
    async () => {
      const leaver = await signUpAndConnect("Laila Leaver");
      await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)")
        .bind(crypto.randomUUID(), O, leaver.userId, new Date().toISOString())
        .run();
      // Removed before the run starts: the "check access" step reads membership now.
      await env.AUTH_DB.prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?").bind(O, leaver.userId).run();

      const reportId = crypto.randomUUID();
      await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
      await env.SALES_REPORTS.create({ id: reportId, params: paramsFor(leaver, O, reportId) });
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toMatchObject({ status: "refused" });
      const row = await reportRow(O, reportId);
      expect(row).toMatchObject({ status: "refused", totals: null });
      expect(row!.reason).toMatch(/no longer a member/);
    },
    SLOW,
  );

  it(
    "keeps a report inside its company: another company can't see it",
    async () => {
      const reportId = crypto.randomUUID();
      await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
      await env.SALES_REPORTS.create({ id: reportId, params: paramsFor(owner, O, reportId) });
      await instance.waitForStepResult({ name: "save report" });
      const other = await signUpAndConnect("Omar Other");
      expect(await reportRow(orgIdOf(other), reportId)).toBeUndefined();
    },
    SLOW,
  );

  it(
    "fails at once, without retrying, when the params are not valid",
    async () => {
      const reportId = crypto.randomUUID();
      await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
      await env.SALES_REPORTS.create({ id: reportId, params: { ...paramsFor(owner, O, reportId), period: { from: "1850-01", to: "1850-12" } } });
      await instance.waitForStatus("errored");
      expect((await instance.getError()).message).toMatch(/params are not valid/);
    },
    SLOW,
  );
});

type Report = { report_id: string; status: string; current_step: string; started_by_you: boolean; error: string | null; summary: { orders: number; revenue: string; top_products: unknown[] } | null };

/** Calls get_report_status until the report is no longer queued or building. */
async function waitForReport(reportId: string): Promise<Report> {
  let report: Report | undefined;
  for (let n = 0; n < 60; n++) {
    if (n) await new Promise((r) => setTimeout(r, 1000));
    const reply = await callTool("get_report_status", { report_id: reportId });
    report = (reply.result.structuredContent as { reports: Report[] }).reports[0];
    if (report && report.status !== "queued" && report.status !== "building") return report;
  }
  throw new Error(`report ${reportId} still ${report?.status} after a minute`);
}

/** Adds a user to company O with a role, and returns them. */
async function joinO(name: string, role: "member" | "admin"): Promise<TestUser> {
  const user = await signUpAndConnect(name);
  await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), O, user.userId, role, new Date().toISOString())
    .run();
  return user;
}

/** Starts a report as `starter` and waits until it is built and waiting for a decision. */
async function builtReport(starter: TestUser, before?: Parameters<WorkflowInstanceIntrospector["modify"]>[0]) {
  const reportId = crypto.randomUUID();
  const instance = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
  // Changes to the wait itself (a forced timeout) must be in place before the run reaches it.
  if (before) await instance.modify(before);
  await env.SALES_REPORTS.create({ id: reportId, params: paramsFor(starter, O, reportId) });
  await instance.waitForStepResult({ name: "save report" });
  return { reportId, instance };
}

const approval = (approver: TestUser, decision: "approve" | "reject" = "approve") => ({
  type: APPROVAL_EVENT,
  payload: { decision, approverId: approver.userId, requestId: "test" },
});

describe("waiting for approval", () => {
  it(
    "publishes the report when an admin approves, recording who and when",
    async () => {
      const { reportId, instance } = await builtReport(owner);
      await using _ = instance;
      await instance.modify(async (m) => m.mockEvent(approval(owner)));
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ reportId, status: "published" });
      const row = await reportRow(O, reportId);
      expect(row).toMatchObject({ status: "published", decided_by: owner.userId });
      expect(row!.decided_at).not.toBeNull();
    },
    SLOW,
  );

  it(
    "rejects the report when an admin rejects it",
    async () => {
      const { reportId, instance } = await builtReport(owner);
      await using _ = instance;
      await instance.modify(async (m) => m.mockEvent(approval(owner, "reject")));
      await instance.waitForStatus("complete");
      expect(await reportRow(O, reportId)).toMatchObject({ status: "rejected", decided_by: owner.userId });
    },
    SLOW,
  );

  it(
    "expires the report when nobody decides in time, and keeps its totals",
    async () => {
      const { reportId, instance } = await builtReport(owner, async (m) => m.forceEventTimeout({ name: "wait for approval" }));
      await using _ = instance;
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ reportId, status: "expired" });
      const row = await reportRow(O, reportId);
      expect(row).toMatchObject({ status: "expired", decided_by: null });
      expect(row!.totals).toMatchObject(expected);
    },
    SLOW,
  );

  it(
    "refuses to publish when the approver is no longer an admin at publishing time",
    async () => {
      const approver = await joinO("Dawood Demoted", "admin");
      const { reportId, instance } = await builtReport(owner);
      await using _ = instance;
      // Demoted after approving, before the publish step reads the role.
      await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?").bind(O, approver.userId).run();
      await instance.modify(async (m) => m.mockEvent(approval(approver)));
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toMatchObject({ status: "refused" });
      const row = await reportRow(O, reportId);
      expect(row).toMatchObject({ status: "refused", decided_by: null });
      expect(row!.reason).toMatch(/now a member, and only company admins and owners may approve/);
    },
    SLOW,
  );

  it(
    "refuses to publish when the user who asked was removed while it waited",
    async () => {
      const starter = await joinO("Sana Starter", "member");
      const { reportId, instance } = await builtReport(starter);
      await using _ = instance;
      await env.AUTH_DB.prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?").bind(O, starter.userId).run();
      await instance.modify(async (m) => m.mockEvent(approval(owner)));
      await instance.waitForStatus("complete");
      const row = await reportRow(O, reportId);
      expect(row).toMatchObject({ status: "refused" });
      expect(row!.reason).toMatch(/asked for this report is no longer a member/);
    },
    SLOW,
  );

  it(
    "refuses an approval event that isn't valid",
    async () => {
      const { reportId, instance } = await builtReport(owner);
      await using _ = instance;
      await instance.modify(async (m) => m.mockEvent({ type: APPROVAL_EVENT, payload: { decision: "maybe" } }));
      await instance.waitForStatus("complete");
      expect((await reportRow(O, reportId))!.reason).toMatch(/approval that arrived was not valid/);
    },
    SLOW,
  );
});

describe("the report tools", () => {
  it(
    "are annotated for what they do",
    async () => {
      useToken(owner.token);
      const { result } = await rpc<{ tools: { name: string; annotations: Record<string, boolean> }[] }>("tools/list");
      const byName = Object.fromEntries(result.tools.map((t) => [t.name, t.annotations]));
      expect(byName.start_sales_report).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
      expect(byName.get_report_status).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
      expect(byName.approve_report).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    },
    SLOW,
  );

  it(
    "start a report that returns its ID at once, then show its step and, when built, a summary",
    async () => {
      useToken(owner.token);
      const started = await callTool("start_sales_report", { year });
      expect(started.result.isError, started.result.content[0]?.text).toBeFalsy();
      const { report_id, status } = started.result.structuredContent as { report_id: string; status: string };
      expect(status).toBe("queued");
      // Recorded before the run starts, so it can be found straight away.
      expect(await reportRow(O, report_id)).toBeDefined();

      const report = await waitForReport(report_id);
      expect(report).toMatchObject({ status: "ready", current_step: "waiting_for_approval", started_by_you: true, error: null });
      expect(report.summary).toMatchObject({ orders: expected.orders });
      expect(report.summary!.top_products.length).toBeGreaterThan(0);
    },
    SLOW,
  );

  it(
    "refuse a year that hasn't started",
    async () => {
      useToken(owner.token);
      const reply = await callTool("start_sales_report", { year: new Date().getUTCFullYear() + 1 });
      expect(reply.result.isError).toBe(true);
      expect(reply.result.content[0]!.text).toMatch(/hasn't started yet/);
    },
    SLOW,
  );

  it(
    "show a member only their own reports, and an admin every report in the company",
    async () => {
      useToken(owner.token);
      const ownersId = ((await callTool("start_sales_report", { year })).result.structuredContent as { report_id: string }).report_id;
      await waitForReport(ownersId);

      // A member of the same company, connected to it.
      const member = await signUpAndConnect("Maha Member");
      await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)")
        .bind(crypto.randomUUID(), O, member.userId, new Date().toISOString())
        .run();
      useToken(await connectTo(member, O));
      const theirs = await callTool("get_report_status", { report_id: ownersId });
      expect(theirs.result.isError).toBe(true);
      expect(JSON.stringify((await callTool("get_report_status", {})).result)).not.toContain(ownersId);

      const membersId = ((await callTool("start_sales_report", { year })).result.structuredContent as { report_id: string }).report_id;
      expect((await waitForReport(membersId)).started_by_you).toBe(true);

      // The owner (an admin) sees the member's report too.
      useToken(owner.token);
      const seen = await callTool("get_report_status", { report_id: membersId });
      expect((seen.result.structuredContent as { reports: Report[] }).reports[0]).toMatchObject({ report_id: membersId, started_by_you: false });
    },
    SLOW,
  );

  it(
    "let an admin approve a ready report, which the run then publishes; a member may not approve",
    async () => {
      useToken(owner.token);
      const reportId = ((await callTool("start_sales_report", { year })).result.structuredContent as { report_id: string }).report_id;
      expect((await waitForReport(reportId)).status).toBe("ready");

      const member = await joinO("Mehwish Member", "member");
      useToken(await connectTo(member, O));
      const denied = await callConfirmed("approve_report", { report_id: reportId, decision: "approve" });
      expect(denied.result.isError).toBe(true);

      useToken(owner.token);
      const sent = await callConfirmed("approve_report", { report_id: reportId, decision: "approve" });
      expect(sent.result.isError, sent.result.content[0]?.text).toBeFalsy();
      let status = "ready";
      for (let n = 0; n < 60 && status === "ready"; n++) {
        if (n) await new Promise((r) => setTimeout(r, 1000));
        status = ((await callTool("get_report_status", { report_id: reportId })).result.structuredContent as { reports: Report[] }).reports[0]!.status;
      }
      expect(status).toBe("published");

      // Decided once, for good.
      const again = await callConfirmed("approve_report", { report_id: reportId, decision: "reject" });
      expect(again.result.isError).toBe(true);
      expect(again.result.content[0]!.text).toMatch(/is published, so there is nothing to decide/);
    },
    SLOW,
  );
});
