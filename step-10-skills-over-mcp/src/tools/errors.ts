import { safeErrorSummary } from "../safe-error";

// Errors the tools return to the model. A tool never throws: it returns
// isError with a message that says what went wrong and what to do next, so
// the model can recover (fix its input, call another tool, or retry) instead
// of hitting a dead end. Internal details (stack traces, database messages) go to
// the Worker's logs, never to the model.

export interface ToolError {
  [key: string]: unknown;
  isError: true;
  content: { type: "text"; text: string }[];
}

export function toolError(text: string): ToolError {
  return { isError: true, content: [{ type: "text", text }] };
}

/**
 * Runs a tool's work and turns an unexpected failure (for example the database
 * being briefly unreachable) into a recoverable error. `retryHint` tells the model
 * whether retrying is safe for this tool.
 */
export async function withStorageErrors<T>(
  tool: string,
  retryHint: string,
  work: () => Promise<T>,
): Promise<T | ToolError> {
  try {
    return await work();
  } catch (error) {
    // The code and table, never the message: Postgres messages can quote rows (safe-error.ts).
    console.error(`${tool} failed: ${safeErrorSummary(error)}`);
    return toolError(`The server's data store could not be reached just now, so ${tool} did not finish. ${retryHint}`);
  }
}

/**
 * The 403-style error for a tool the caller's role doesn't allow. The role
 * comes from the tenant context (read from the membership table on this
 * request), so a demotion takes effect on the next call. It says what to do
 * instead and that retrying won't help.
 */
export function forbidden(tool: string, role: string, allowed = "company admins and owners"): ToolError {
  return toolError(
    `Forbidden (403): ${tool} is only for ${allowed}, and your role in this company is ${role}. ` +
      "Ask an admin of your company to do it, or to change your role. Retrying won't help.",
  );
}
