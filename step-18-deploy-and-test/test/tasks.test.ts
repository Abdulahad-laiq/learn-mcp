import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { ReportView } from "../src/reports/runs";
import { CONFIRMATION_EVENT } from "../src/reports/params";
import { CONFIRM_KEY, reportTask } from "../src/tasks/report-task";
import { choosePeriod } from "../src/tools/generate-sales-report";
import { connectTo, signUpAndConnect, type TestUser } from "./auth";
import { callTool, callToolAsTaskClient, mcpRequest, rpc, SLOW, taskRpc, TASKS_CLIENT, useToken } from "./mcp";
import { asTenant, withOwnerDb } from "./owner-db";

// Step 14: generate_sales_report as an MCP task. The Workflow runs for real in
// the local Workflows engine against the test's Neon branch, so these tests
// follow a real report from its task handle to its finished result.

function orgIdOf(user: TestUser): string {
  const payload = user.token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(payload)).org_id;
}

interface TaskReply {
  resultType?: string;
  taskId: string;
  status: string;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
  inputRequests?: Record<string, { method: string; params: { mode: string; message: string; requestedSchema: { properties: Record<string, unknown> } } }>;
  result?: { content: { type: string; text: string }[]; structuredContent: { report: { status: string; summary: { orders: number } | null } }; isError?: boolean };
  error?: { code: number; message: string };
}

let owner: TestUser; // owns company O, which has the demo sales
let O: string;
let year: number;
let expectedOrders: number;

beforeAll(async () => {
  owner = await signUpAndConnect("Tariq Tasks");
  O = orgIdOf(owner);
  await withOwnerDb((db) => db.query("SELECT staging.copy_demo_sales($1)", [O]));
  await asTenant(O, async (db) => {
    year = (await db.query("SELECT extract(year FROM max(order_date))::int AS y FROM orders WHERE org_id = $1", [O])).rows[0].y;
    expectedOrders = (await db.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND extract(year FROM order_date) = $2", [O, year])).rows[0].n;
  });
}, SLOW);

/** Asks tasks/get until the task reaches one of these statuses (by default a final one), the way a client polls. */
async function waitForTask(taskId: string, until = ["completed", "failed", "cancelled"]): Promise<TaskReply> {
  let task: TaskReply | undefined;
  for (let n = 0; n < 60; n++) {
    if (n) await new Promise((r) => setTimeout(r, 1000));
    const reply = await taskRpc("tasks/get", { taskId });
    expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
    task = reply.result as unknown as TaskReply;
    if (until.includes(task.status)) return task;
  }
  throw new Error(`Task ${taskId} still ${task?.status} after 60 s`);
}

describe("choosing the period", () => {
  const now = new Date("2026-12-12T10:00:00Z");

  it("defaults to last calendar year, and fills in a missing end", () => {
    expect(choosePeriod({}, now)).toEqual({ from: "2025-01", to: "2025-12" });
    expect(choosePeriod({ from_month: "2026-03" }, now)).toEqual({ from: "2026-03", to: "2026-11" });
    expect(choosePeriod({ to_month: "2026-06" }, now)).toEqual({ from: "2025-07", to: "2026-06" });
  });

  it("refuses a future month, a backwards range and more than 36 months, saying what to do", () => {
    expect(choosePeriod({ from_month: "2026-01", to_month: "2027-01" }, now)).toMatch(/hasn't started yet/);
    expect(choosePeriod({ from_month: "2026-05", to_month: "2026-01" }, now)).toMatch(/Swap them/);
    expect(choosePeriod({ from_month: "2023-01", to_month: "2026-01" }, now)).toMatch(/at most 36/);
    expect(choosePeriod({ from_month: "2023-02", to_month: "2026-01" }, now)).toEqual({ from: "2023-02", to: "2026-01" });
  });
});

describe("a report row seen as a task", () => {
  const row = (over: Partial<ReportView>): ReportView => ({
    report_id: "0b8f6c1e-2d0a-4c9b-9a51-3f1c2b7d4e60",
    created_by: "u1",
    year: 2025,
    period_from: "2025-01",
    period_to: "2025-12",
    status: "building",
    stage: "reading_orders",
    pages_read: 3,
    orders_in_period: null,
    totals: null,
    reason: null,
    decided_by: null,
    decided_at: null,
    created_at: "2026-12-12 10:00:00.5+00",
    updated_at: "2026-12-12 10:00:09+00",
    run_status: "running",
    run_error: null,
    ...over,
  });
  const totals = { period: { from: "2025-01", to: "2025-12" }, orders: 1, units: 1, revenueCents: 100, byMonth: [{ month: "2025-01", orders: 1, units: 1, revenueCents: 100 }], topProducts: [], topCustomers: [], products: 1, customers: 1 };

  it("is working while it builds, with progress in the status message and ISO times", () => {
    const task = reportTask(row({}), "u1");
    expect(task).toMatchObject({ taskId: row({}).report_id, status: "working", ttlMs: null, pollIntervalMs: 5000, createdAt: "2026-12-12T10:00:00.500Z" });
    expect(task.statusMessage).toMatch(/3 page\(s\)/);
  });

  it("is completed once built, carrying the report as a tool result", () => {
    const task = reportTask(row({ status: "ready", stage: "waiting_for_approval", totals, run_status: "waiting" }), "u1");
    expect(task.status).toBe("completed");
    expect(task.result).toMatchObject({ structuredContent: { report: { status: "ready", summary: { orders: 1 } } } });
    expect(task.result).not.toHaveProperty("isError");
  });

  it("is failed for a failed report or an errored run, and cancelled for a terminated one", () => {
    expect(reportTask(row({ status: "failed", reason: "The database kept failing." }), "u1")).toMatchObject({ status: "failed", error: { code: -32603, message: "The database kept failing." } });
    expect(reportTask(row({ run_status: "errored" }), "u1").status).toBe("failed");
    expect(reportTask(row({ run_status: "gone" }), "u1").status).toBe("failed");
    expect(reportTask(row({ run_status: "terminated" }), "u1").status).toBe("cancelled");
  });

  it("asks only the user who started a long report, stating its size, and shows progress as page X of Y", () => {
    const waiting = row({ status: "awaiting_confirmation", period_from: "2024-01", period_to: "2025-12", pages_read: 0, orders_in_period: 1234 });
    const mine = reportTask(waiting, "u1");
    expect(mine.status).toBe("input_required");
    const form = mine.inputRequests![CONFIRM_KEY] as { method: string; params: { mode: string; message: string } };
    expect(form).toMatchObject({ method: "elicitation/create", params: { mode: "form" } });
    expect(form.params.message).toMatch(/24 months/);
    expect(form.params.message).toMatch(/1,234 order/);
    const colleague = reportTask(waiting, "admin");
    expect(colleague.status).toBe("input_required");
    expect(colleague).not.toHaveProperty("inputRequests");

    expect(reportTask(row({ pages_read: 2, orders_in_period: 1234 }), "u1").statusMessage).toMatch(/page 2 of 3 \(1000 of 1234 orders\)/);
  });

  it("is completed with isError when the user lost the right to it", () => {
    const task = reportTask(row({ status: "refused", reason: "No longer a member." }), "u1");
    expect(task).toMatchObject({ status: "completed", statusMessage: "No longer a member.", result: { isError: true } });
  });
});

describe("generate_sales_report", () => {
  it(
    "announces the Tasks extension and lists the tool beside the step 13 fallback tools",
    async () => {
      useToken(owner.token);
      const discover = await rpc<{ capabilities: { extensions?: Record<string, unknown> } }>("server/discover");
      expect(discover.result.capabilities.extensions).toHaveProperty(["io.modelcontextprotocol/tasks"]);
      const { result } = await rpc<{ tools: { name: string; annotations: Record<string, boolean> }[] }>("tools/list");
      const names = result.tools.map((t) => t.name);
      expect(names).toEqual(expect.arrayContaining(["generate_sales_report", "start_sales_report", "get_report_status"]));
      expect(result.tools.find((t) => t.name === "generate_sales_report")!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    },
    SLOW,
  );

  it(
    "gives a Tasks client a task handle at once, which tasks/get follows to the finished report",
    async () => {
      useToken(owner.token);
      const started = await callToolAsTaskClient("generate_sales_report", { from_month: `${year}-01`, to_month: `${year}-12` });
      expect(started.error, JSON.stringify(started.error)).toBeUndefined();
      const handle = started.result as unknown as TaskReply;
      expect(handle).toMatchObject({ resultType: "task", status: "working", ttlMs: null, pollIntervalMs: 5000 });
      expect(handle.taskId).toMatch(/^[0-9a-f-]{36}$/);

      // The task exists before the handle arrives: tasks/get finds it straight away.
      const first = await taskRpc("tasks/get", { taskId: handle.taskId });
      expect(first.error).toBeUndefined();
      expect(first.result).toMatchObject({ taskId: handle.taskId, resultType: "complete" });

      const done = await waitForTask(handle.taskId);
      expect(done.status).toBe("completed");
      expect(done.result!.structuredContent.report).toMatchObject({ status: "ready", summary: { orders: expectedOrders } });
      expect(done.result!.content[0]!.text).toContain(String(year));

      // The fallback tool sees the same report: one run, two ways to follow it.
      const status = await callTool("get_report_status", { report_id: handle.taskId });
      expect((status.result.structuredContent as { reports: { status: string }[] }).reports[0]!.status).toBe("ready");
    },
    SLOW,
  );

  it(
    "gives a client without Tasks a report_id to follow with get_report_status (the fallback)",
    async () => {
      useToken(owner.token);
      const started = await callTool("generate_sales_report", { from_month: `${year}-07`, to_month: `${year}-12` });
      expect(started.result.isError, started.result.content[0]?.text).toBeFalsy();
      expect(started.result).not.toHaveProperty("taskId");
      const { report_id, period, follow_with } = started.result.structuredContent as { report_id: string; period: unknown; follow_with: string };
      expect(period).toEqual({ from: `${year}-07`, to: `${year}-12` });
      expect(follow_with).toBe("get_report_status");
      expect(started.result.content[0]!.text).toContain("get_report_status");

      const status = await callTool("get_report_status", { report_id });
      expect((status.result.structuredContent as { reports: { period: unknown }[] }).reports[0]!.period).toEqual(period);
    },
    SLOW,
  );

  it(
    "refuses a bad period as a tool error the model can fix",
    async () => {
      useToken(owner.token);
      const reply = await callToolAsTaskClient("generate_sales_report", { from_month: "2020-01", to_month: "2024-12" });
      expect(reply.result).toMatchObject({ isError: true });
      expect(JSON.stringify(reply.result)).toMatch(/at most 36/);
    },
    SLOW,
  );
});

describe("tasks/get", () => {
  it(
    "answers an unknown or malformed task ID with the spec's 'Task not found'",
    async () => {
      useToken(owner.token);
      for (const taskId of [crypto.randomUUID(), "not-a-task"]) {
        const reply = await taskRpc("tasks/get", { taskId });
        expect(reply.error).toMatchObject({ code: -32602, message: "Failed to retrieve task: Task not found" });
      }
    },
    SLOW,
  );

  it(
    "refuses another company's task with the very same answer as a task that doesn't exist",
    async () => {
      useToken(owner.token);
      const handle = (await callToolAsTaskClient("generate_sales_report", {})).result as unknown as TaskReply;
      expect(handle.taskId).toBeDefined();

      const stranger = await signUpAndConnect("Sadia Stranger"); // a company of her own
      useToken(stranger.token);
      const theirs = await taskRpc("tasks/get", { taskId: handle.taskId });
      const missing = await taskRpc("tasks/get", { taskId: crypto.randomUUID() });
      expect(theirs.result).toBeUndefined();
      expect(theirs.error).toEqual(missing.error);
    },
    SLOW,
  );

  it(
    "is refused to a client that didn't declare the Tasks extension",
    async () => {
      useToken(owner.token);
      const response = await exports.default.fetch("http://localhost/mcp", mcpRequest("tasks/get", { taskId: crypto.randomUUID() }));
      const body = JSON.parse((await response.text()).replace(/^[\s\S]*?data:\s*/, "").split("\n")[0]!) as { error?: { code: number } };
      expect(body.error?.code).toBe(-32021);
      // And with the capability, the same request is answered normally (here: not found).
      const declared = await exports.default.fetch("http://localhost/mcp", mcpRequest("tasks/get", { taskId: crypto.randomUUID() }, 999_999, TASKS_CLIENT));
      expect(await declared.text()).toContain("-32602");
    },
    SLOW,
  );
});

// Step 14, prompt 4: a long report asks first, and any report can be cancelled.
describe("confirming a long report, and cancelling", () => {
  /** A report over 24 months, started as a Tasks client, waiting for its starter's yes. */
  async function startLongReport(): Promise<string> {
    const started = await callToolAsTaskClient("generate_sales_report", { from_month: `${year - 1}-01`, to_month: `${year}-12` });
    expect(started.error, JSON.stringify(started.error)).toBeUndefined();
    const { taskId } = started.result as unknown as TaskReply;
    const waiting = await waitForTask(taskId, ["input_required", "completed", "failed", "cancelled"]);
    expect(waiting.status).toBe("input_required");
    return taskId;
  }

  async function reportRow(reportId: string) {
    return asTenant(O, async (db) => (await db.query("SELECT status, reason FROM sales_reports WHERE report_id = $1", [reportId])).rows[0] as { status: string; reason: string | null });
  }

  it(
    "moves a report over a year to input_required with a form stating its size, and builds it once the user says yes",
    async () => {
      useToken(owner.token);
      const taskId = await startLongReport();
      const waiting = (await taskRpc("tasks/get", { taskId })).result as unknown as TaskReply;
      const form = waiting.inputRequests![CONFIRM_KEY]!;
      expect(form.method).toBe("elicitation/create");
      expect(form.params.mode).toBe("form");
      expect(form.params.message).toMatch(/24 months/);
      expect(form.params.message).toMatch(/order/);
      expect(form.params.requestedSchema.properties).toHaveProperty("confirm");

      const answered = await taskRpc("tasks/update", { taskId, inputResponses: { [CONFIRM_KEY]: { action: "accept", content: { confirm: true } } } });
      expect(answered.error, JSON.stringify(answered.error)).toBeUndefined();
      expect(answered.result).toMatchObject({});
      const done = await waitForTask(taskId);
      expect(done.status).toBe("completed");
      expect(done.result!.structuredContent.report.status).toBe("ready");
    },
    SLOW,
  );

  it(
    "cancels the report when the user says no",
    async () => {
      useToken(owner.token);
      const taskId = await startLongReport();
      await taskRpc("tasks/update", { taskId, inputResponses: { [CONFIRM_KEY]: { action: "accept", content: { confirm: false } } } });
      const done = await waitForTask(taskId);
      expect(done).toMatchObject({ status: "cancelled" });
      expect(done.statusMessage).toMatch(/chose not to build/);
    },
    SLOW,
  );

  it(
    "takes the answer only from the user who started it, in the same company",
    async () => {
      useToken(owner.token);
      const taskId = await startLongReport();
      const yes = { [CONFIRM_KEY]: { action: "accept", content: { confirm: true } } };

      // A colleague in the same company: refused, and the report keeps waiting.
      const colleague = await signUpAndConnect("Kamran Colleague");
      await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'admin', ?)")
        .bind(crypto.randomUUID(), O, colleague.userId, new Date().toISOString())
        .run();
      useToken(await connectTo(colleague, O));
      const theirs = await taskRpc("tasks/update", { taskId, inputResponses: yes });
      expect(theirs.error).toMatchObject({ code: -32602, message: expect.stringMatching(/Only the user who started/) });

      // Another company: the same "Task not found" as a task that doesn't exist.
      const stranger = await signUpAndConnect("Sana Stranger");
      useToken(stranger.token);
      const strangers = await taskRpc("tasks/update", { taskId, inputResponses: yes });
      expect(strangers.error).toMatchObject({ code: -32602, message: "Failed to retrieve task: Task not found" });

      useToken(owner.token);
      expect((await reportRow(taskId)).status).toBe("awaiting_confirmation");
      await taskRpc("tasks/cancel", { taskId });
    },
    SLOW,
  );

  it(
    "cancels with a clear reason when the starter was removed from the company while it waited",
    async () => {
      const leaver = await signUpAndConnect("Laila Leaving");
      await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)")
        .bind(crypto.randomUUID(), O, leaver.userId, new Date().toISOString())
        .run();
      useToken(await connectTo(leaver, O));
      const taskId = await startLongReport();

      // Removed while the report waits. Their token no longer gets them in, so
      // the yes they gave just before is sent to the run directly.
      await env.AUTH_DB.prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?").bind(O, leaver.userId).run();
      await (await env.SALES_REPORTS.get(taskId)).sendEvent({
        type: CONFIRMATION_EVENT,
        payload: { decision: "confirm", userId: leaver.userId, orgId: O, requestId: "test" },
      });

      let row = await reportRow(taskId);
      for (let n = 0; n < 60 && row.status === "awaiting_confirmation"; n++) {
        await new Promise((r) => setTimeout(r, 1000));
        row = await reportRow(taskId);
      }
      expect(row.status).toBe("cancelled");
      expect(row.reason).toMatch(/removed from the company while it waited/);
    },
    SLOW,
  );

  it(
    "terminates the Workflow run on tasks/cancel, and the task reads cancelled",
    async () => {
      useToken(owner.token);
      const taskId = await startLongReport();
      const ack = await taskRpc("tasks/cancel", { taskId });
      expect(ack.error, JSON.stringify(ack.error)).toBeUndefined();
      expect((await (await env.SALES_REPORTS.get(taskId)).status()).status).toBe("terminated");
      const task = (await taskRpc("tasks/get", { taskId })).result as unknown as TaskReply;
      expect(task.status).toBe("cancelled");
      expect(task.statusMessage).toMatch(/Cancelled by you/);
      expect((await reportRow(taskId)).status).toBe("cancelled");
    },
    SLOW,
  );

  it(
    "won't let another company cancel a task",
    async () => {
      useToken(owner.token);
      const taskId = await startLongReport();
      const stranger = await signUpAndConnect("Saad Stranger");
      useToken(stranger.token);
      const reply = await taskRpc("tasks/cancel", { taskId });
      expect(reply.error).toMatchObject({ code: -32602, message: "Failed to retrieve task: Task not found" });
      useToken(owner.token);
      expect((await reportRow(taskId)).status).toBe("awaiting_confirmation");
      expect((await (await env.SALES_REPORTS.get(taskId)).status()).status).not.toBe("terminated");
      await taskRpc("tasks/cancel", { taskId });
    },
    SLOW,
  );

  it(
    "asks a client without Tasks to confirm in two calls: the first starts nothing and states the size",
    async () => {
      useToken(owner.token);
      const args = { from_month: `${year - 1}-01`, to_month: `${year}-12` };
      const first = await callTool("generate_sales_report", args);
      expect(first.result.structuredContent).toMatchObject({ status: "needs_confirmation", months: 24, confirm_with: "confirm_large" });
      expect(first.result.content[0]!.text).toMatch(/Nothing started yet/);

      const second = await callTool("generate_sales_report", { ...args, confirm_large: true });
      const { report_id } = second.result.structuredContent as { report_id: string };
      expect(report_id).toMatch(/^[0-9a-f-]{36}$/);
      // Confirmed already, so it never waits for a form: it goes straight to building.
      let row = await reportRow(report_id);
      for (let n = 0; n < 60 && !["ready", "failed"].includes(row.status); n++) {
        expect(row.status).not.toBe("awaiting_confirmation");
        await new Promise((r) => setTimeout(r, 1000));
        row = await reportRow(report_id);
      }
      expect(row.status).toBe("ready");
    },
    SLOW,
  );
});
