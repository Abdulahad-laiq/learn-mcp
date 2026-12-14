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

export type AuditOutcome =
  /** The tool did its work. */
  | "ok"
  /** The tool answered with a recoverable error (bad input, not found, rate limited, forbidden...). */
  | "error"
  /** A destructive tool asked for a confirmation; nothing has changed yet. */
  | "confirmation_requested"
  /** The handler threw: a bug, logged with its error name only. */
  | "failed";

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
  ms: number;
}

export function auditToolCall(caller: TenantContext, tool: string, outcome: AuditOutcome, startedAt: number): AuditEntry {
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
    ms: Date.now() - startedAt,
  };
  console.log(JSON.stringify(entry));
  return entry;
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
