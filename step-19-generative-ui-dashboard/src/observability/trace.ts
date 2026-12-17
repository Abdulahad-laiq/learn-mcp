import * as workers from "cloudflare:workers";
import { safeErrorSummary } from "../safe-error";

// Step 17: custom spans (Workers traces, open beta). Cloudflare traces every
// request and its platform calls (fetch, KV, D1...) by itself; a custom span
// wraps OUR work, such as one tenant transaction, one queue send or one
// Workflow call, so a trace shows where a tool call spent its time.
//
// One helper, used everywhere, so every span has the same attribute names:
//   org_id, request_id, tool, queue, workflow, messages, tier, binding.
// Never a value a person typed, a name, an email or SQL: spans are kept for
// days and seen by whoever reads the dashboard (OBSERVABILITY.md).
//
// Trace context does NOT cross a queue or a Workflow by itself (Cloudflare's
// docs, "known limitations"). The tenant envelope already carries request_id
// to the consumer and the Workflow, and both put it on their spans and log
// lines, so one search for the request_id finds all the parts of one call.

export type SpanAttributes = Record<string, string | number | boolean | undefined>;

type TracingApi = { enterSpan: Tracing["enterSpan"]; getActiveSpan?: () => Span | undefined };

/**
 * `tracing` from cloudflare:workers, if this runtime has it. Read through the
 * namespace, not a named import, because a named import of an export the
 * runtime lacks (an older local runtime) would fail when the module loads.
 */
function tracingApi(): TracingApi | undefined {
  const tracing = (workers as unknown as { tracing?: TracingApi }).tracing;
  return typeof tracing?.enterSpan === "function" ? tracing : undefined;
}

/**
 * Runs `work` inside a span named `name`. The span ends when the promise
 * settles; on an error it is marked "error" with the safe summary (the error
 * code and table, never the message, which can quote rows), and the error is
 * thrown on unchanged. With tracing off or missing, it just runs `work`.
 */
export async function withSpan<T>(name: string, attributes: SpanAttributes, work: () => Promise<T>): Promise<T> {
  const tracing = tracingApi();
  if (!tracing) return work();
  return tracing.enterSpan(name, async (span) => {
    for (const [key, value] of Object.entries(attributes)) {
      if (value !== undefined) span.setAttribute(key, value);
    }
    try {
      return await work();
    } catch (error) {
      span.setAttribute("error.type", error instanceof Error ? error.name : "unknown");
      span.setStatus({ code: "error", message: safeErrorSummary(error) });
      throw error;
    }
  });
}

/** The current trace's ID, for a log line, so a log search leads to the trace. */
export function currentTraceId(): string | undefined {
  try {
    const span = tracingApi()?.getActiveSpan?.();
    const id = span?.spanContext().traceId;
    // An all-zero ID means "not traced" (tracing off, or not sampled).
    return id && !/^0+$/.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}
