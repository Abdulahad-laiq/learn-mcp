// Errors the tools return to the model. A tool never throws: it returns
// isError with a message that says what went wrong and what to do next, so
// the model can recover (fix its input, call another tool, or retry) instead
// of hitting a dead end. Internal details (stack traces, KV messages) go to
// the Worker's logs, never to the model.

export interface ToolError {
  [key: string]: unknown;
  isError: true;
  content: { type: "text"; text: string }[];
}

export function toolError(text: string): ToolError {
  return { isError: true, content: [{ type: "text", text }] };
}

/** The ID matched no note. */
export function noteNotFound(id: string): ToolError {
  return toolError(
    `No note has the ID ${id}. It may have been deleted, or the ID may be mistyped. ` +
      "Call list_notes to see the notes that exist and their IDs.",
  );
}

/**
 * Runs a tool's work and turns an unexpected failure (for example KV being
 * briefly unreachable) into a recoverable error. `retryHint` tells the model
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
    console.error(`${tool} failed`, error);
    return toolError(`The notes store could not be reached just now, so ${tool} did not finish. ${retryHint}`);
  }
}
