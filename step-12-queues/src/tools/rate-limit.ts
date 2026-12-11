import { safeErrorSummary } from "../safe-error";
import { userState, WINDOW_MS, WRITE_LIMIT } from "../state";
import type { TenantContext } from "../tenant";
import { toolError, type ToolError } from "./errors";

// Step 11: the per-user rate limit on write tools. Every tool that changes
// data calls this first, before it checks roles or touches Neon:
//
//   const limited = await checkWriteLimit(caller, "create_order");
//   if (limited) return limited;
//
// The count lives in the caller's UserState Durable Object, so it is exact
// across every copy of the Worker (a count in KV could be a minute stale, and
// a count in the Worker's memory would be one per copy).

/** Undefined when the call may go ahead; otherwise the error to return to the model. */
export async function checkWriteLimit(caller: Pick<TenantContext, "orgId" | "userId">, tool: string): Promise<ToolError | undefined> {
  let slot;
  try {
    slot = await userState(caller).takeWriteSlot();
  } catch (error) {
    // Fail closed: if the limit can't be checked, the write doesn't happen.
    console.error(`${tool} rate-limit check failed: ${safeErrorSummary(error)}`);
    return toolError(`The server couldn't check your rate limit just now, so ${tool} did not run and nothing was changed. Try again in a few seconds.`);
  }
  if (slot.ok) return undefined;
  const seconds = Math.max(1, Math.ceil(slot.retryAfterMs / 1000));
  const at = new Date(Date.now() + seconds * 1000).toISOString().slice(11, 19);
  return toolError(
    `Rate limit reached (429): you can make at most ${WRITE_LIMIT} changes per ${WINDOW_MS / 1000} seconds, and you have used them all. ` +
      `${tool} did not run and nothing was changed. Try again in ${seconds} seconds (after ${at} UTC). ` +
      "Read-only tools such as view_draft and list_orders still work meanwhile.",
  );
}
