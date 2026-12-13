import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { z } from "zod";

// Step 14: the wire shapes of the MCP Tasks extension, version 2026-07-28
// (https://modelcontextprotocol.io/extensions/tasks/overview). The SDK knows
// the method names but has no helper for the extension yet, so the shapes the
// server sends and accepts are written out here, in one place.
//
// The lifecycle, in short:
//   1. A client that supports Tasks says so in the _meta of each request.
//   2. For such a client, a slow tool answers at once with a task handle
//      (resultType "task") instead of its result.
//   3. The client asks tasks/get every pollIntervalMs. The status is working,
//      input_required, completed, failed or cancelled (the last three never change).
//   4. A completed task carries the tool's result; a failed one an error.
//   5. tasks/update answers an input_required task; tasks/cancel stops one.
// There is no tasks/list (nobody can enumerate tasks) and no tasks/result
// (the result comes with tasks/get); both were in the older 2025 draft.

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";

/** The key under _meta where a request names the capabilities its client has. */
const CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";

/** How often a client should ask about a report: often enough to see each page, rarely enough not to load the server. */
export const POLL_INTERVAL_MS = 5_000;

export type TaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled";

/** What every task answer carries. */
export interface Task {
  taskId: string;
  status: TaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  /** How long the task may be kept, from createdAt; null is "as long as the report row exists". */
  ttlMs: number | null;
  pollIntervalMs?: number;
}

/** tasks/get's answer: the task, plus its result, error or questions depending on the status. */
export type DetailedTask = Task & {
  /** completed: the tool's normal result (a CallToolResult). */
  result?: Record<string, unknown>;
  /** failed: what went wrong, as a JSON-RPC error. */
  error?: { code: number; message: string };
  /** input_required: what the client must ask the user, keyed by a name it answers with tasks/update. */
  inputRequests?: Record<string, { method: string; params: Record<string, unknown> }>;
};

/** The task handle a tool returns instead of its result. */
export type CreateTaskResult = Task & { resultType: "task" };

/** tasks/get, tasks/update and tasks/cancel all name the task the same way. */
export const TaskIdParams = z.looseObject({ taskId: z.string().min(1).max(200) });

/** Did the client that sent THIS request say it supports Tasks? It is per request: no session remembers it. */
export function clientSupportsTasks(ctx: unknown): boolean {
  const envelope = (ctx as { mcpReq?: { envelope?: Record<string, unknown> } }).mcpReq?.envelope;
  const capabilities = envelope?.[CLIENT_CAPABILITIES] as { extensions?: Record<string, unknown> } | undefined;
  return capabilities?.extensions?.[TASKS_EXTENSION] !== undefined;
}

/** The spec's answer to a tasks/* request from a client that didn't declare the extension. */
export function missingTasksCapability(): ProtocolError {
  return new ProtocolError(ProtocolErrorCode.MissingRequiredClientCapability, "This request needs the Tasks extension (io.modelcontextprotocol/tasks).", {
    requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } },
  });
}

/**
 * The one answer for a task this caller may not see: one that doesn't exist,
 * belongs to another company, or (for a plain member) to a colleague. The
 * same words for all three, so guessing IDs teaches nothing.
 */
export function taskNotFound(): ProtocolError {
  return new ProtocolError(ProtocolErrorCode.InvalidParams, "Failed to retrieve task: Task not found");
}

/** Postgres timestamptz text ("2026-12-12 13:20:01.12+00") as ISO 8601. */
export function isoTime(value: string): string {
  const date = new Date(value.replace(" ", "T").replace(/([+-]\d\d)$/, "$1:00"));
  return Number.isNaN(date.getTime()) ? value : date.toISOString();
}
