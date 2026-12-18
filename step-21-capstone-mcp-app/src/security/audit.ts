import { currentTraceId } from "../observability/trace";
import type { TenantContext } from "../tenant";

// Step 16: the audit log. One JSON line per tool call (and per refused
// request), written with console.log, which Workers Logs keeps and lets you
// search by field (observability is on in cloudflare.config.ts).
//
// What a line holds: who (company, user and app IDs, and the role they had),
// what (the tool), when, how it ended and how long it took. What it never
// holds: arguments, results, tokens, emails, names, phone numbers, CSV text or
// error messages from the database. IDs are opaque; to find the person behind
// one, an admin looks them up in the sign-in database, which has its own
// access rules (book lesson 18.16).
//
// Step 17 makes this the server's structured log of every tool call (one line
// per call, so nothing is logged twice). It adds error_type, a short fixed
// label for WHY a call didn't end "ok", so failures can be counted by kind,
// and trace_id, so a log line leads to its trace (OBSERVABILITY.md).

export type AuditOutcome =
  /** The tool did its work. */
  | "ok"
  /** The tool answered with a recoverable error (bad input, not found, rate limited, forbidden...). */
  | "error"
  /** A destructive tool asked for a confirmation; nothing has changed yet. */
  | "confirmation_requested"
  /** The handler threw: a bug, logged with its error name only. */
  | "failed";

/**
 * Why a call didn't end "ok", as a fixed label, never the message, which can
 * quote what the user typed. Read from the fixed start of the tool's own
 * error text (src/tools/errors.ts writes them in a fixed form).
 */
export type ErrorType =
  | "forbidden"
  | "rate_limited"
  /** Step 20: the company's plan has no room left this month. */
  | "plan_limit"
  | "storage_unavailable"
  | "invalid_input"
  | "not_found"
  | "confirmation_needed"
  | "tool_error"
  | `exception:${string}`;

export interface AuditEntry {
  audit: "tool_call";
  at: string;
  request_id: string;
  org_id: string;
  user_id: string;
  client_id: string;
  role: string;
  tool: string;
  outcome: AuditOutcome;
  /** null when the outcome is "ok". */
  error_type: ErrorType | null;
  ms: number;
  /** The Workers trace this call belongs to, when the request was traced. */
  trace_id: string | null;
}

export function auditToolCall(
  caller: TenantContext,
  tool: string,
  outcome: AuditOutcome,
  startedAt: number,
  errorType: ErrorType | null = null,
): AuditEntry {
  const entry: AuditEntry = {
    audit: "tool_call",
    at: new Date(startedAt).toISOString(),
    request_id: caller.requestId,
    org_id: caller.orgId,
    user_id: caller.userId,
    client_id: caller.clientId,
    role: caller.role,
    tool,
    outcome,
    error_type: outcome === "ok" ? null : (errorType ?? "tool_error"),
    ms: Date.now() - startedAt,
    trace_id: currentTraceId() ?? null,
  };
  console.log(JSON.stringify(entry));
  return entry;
}

/** The error type of a tool result that isn't "ok", from the fixed start of its text. */
export function errorTypeOf(result: unknown): ErrorType | null {
  const r = result as { isError?: boolean; resultType?: string; content?: { text?: string }[] } | undefined;
  if (r?.resultType === "input_required") return "confirmation_needed";
  if (!r?.isError) return null;
  const text = r.content?.[0]?.text ?? "";
  if (text.startsWith("Confirmation needed")) return "confirmation_needed";
  if (text.startsWith("Forbidden (403)")) return "forbidden";
  if (text.startsWith("Plan limit reached") || text.includes("couldn't check your plan")) return "plan_limit";
  if (text.startsWith("Rate limit reached") || text.includes("couldn't check your rate limit")) return "rate_limited";
  if (text.includes("data store could not be reached")) return "storage_unavailable";
  // The SDK's own message for arguments that fail the tool's Zod schema.
  if (/^(MCP error -32602|Input validation error|Invalid arguments)/i.test(text)) return "invalid_input";
  if (/^No [a-z_ ]+\b.*\b(found|started by you)\b|\bnot found\b/i.test(text)) return "not_found";
  return "tool_error";
}

/**
 * A request refused before any tool ran: no token, a bad token, a missing
 * scope, or a user who is no longer a member. No user ID for a bad token,
 * because a token we couldn't verify tells us nothing we can trust.
 */
export function auditRefusal(status: number, reason: string, details: { org_id?: string; user_id?: string } = {}): void {
  console.log(JSON.stringify({ audit: "refused", at: new Date().toISOString(), status, reason, ...details }));
}

/**
 * Work with no person behind it: bookkeeping the server does by itself, such
 * as marking an import's dead-lettered rows failed, or fanning a company's
 * events out to its subscribers. It runs under its own named service identity,
 * never borrowing the user who happened to start something earlier, with the
 * least it needs: the connector role (no BYPASSRLS), scoped to ONE company by
 * forTenant(), and no right to change anything a person owns (book lesson 20.14).
 * The audit line says so.
 */
export const SERVICE_ACTORS = {
  importDeadLetters: "service:import-dead-letters",
  eventPublisher: "service:event-publisher",
} as const;

export function auditService(actor: (typeof SERVICE_ACTORS)[keyof typeof SERVICE_ACTORS], action: string, orgId: string, requestId: string): void {
  console.log(JSON.stringify({ audit: "service_action", at: new Date().toISOString(), actor, action, org_id: orgId, request_id: requestId }));
}
