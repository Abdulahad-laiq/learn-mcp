import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { withSpan } from "../src/observability/trace";
import { errorTypeOf } from "../src/security/audit";
import { signUpAndConnect, type TestUser } from "./auth";
import { callTool, SLOW, useToken } from "./mcp";

// Step 17: the structured log line every tool call writes (src/security/audit.ts)
// and the span helper (src/observability/trace.ts).

let sana: TestUser;

beforeAll(async () => {
  sana = await signUpAndConnect("Sana Logs");
}, SLOW);

afterEach(() => vi.restoreAllMocks());

/** The audit lines console.log printed while `work` ran. */
async function auditLines(work: () => Promise<unknown>): Promise<Record<string, unknown>[]> {
  const log = vi.spyOn(console, "log");
  await work();
  const lines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('"audit":"tool_call"'));
  log.mockRestore();
  return lines.map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe("the tool-call log line", () => {
  it("has every field, as data, for a call that worked", async () => {
    useToken(sana.token);
    const [entry] = await auditLines(() => callTool("get_company_settings", {}));
    expect(entry).toMatchObject({ audit: "tool_call", tool: "get_company_settings", user_id: sana.userId, outcome: "ok", error_type: null });
    expect(Object.keys(entry!).sort()).toEqual(
      ["audit", "at", "client_id", "error_type", "ms", "org_id", "outcome", "request_id", "role", "tool", "trace_id", "user_id"].sort(),
    );
    expect(typeof entry!.ms).toBe("number");
    expect(entry!.request_id).toMatch(/\S/);
  }, SLOW);

  it("says why a call failed, as a fixed label, and never quotes the arguments", async () => {
    useToken(sana.token);
    // An import ID nobody started: a recoverable "not found" error.
    const [entry] = await auditLines(() => callTool("get_import_status", { import_id: "0b8f6c1e-2d0a-4c9b-9a51-3f1c2b7d4e61" }));
    expect(entry).toMatchObject({ tool: "get_import_status", outcome: "error", error_type: "not_found" });
    expect(JSON.stringify(entry)).not.toContain("0b8f6c1e-2d0a-4c9b-9a51-3f1c2b7d4e61");
  }, SLOW);

  it("labels each kind of tool error", () => {
    const err = (text: string) => ({ isError: true, content: [{ type: "text", text }] });
    expect(errorTypeOf({ content: [] })).toBeNull();
    expect(errorTypeOf(err("Forbidden (403): bulk_import_orders is only for company admins and owners"))).toBe("forbidden");
    expect(errorTypeOf(err("Rate limit reached (429): try again in 5 seconds"))).toBe("rate_limited");
    expect(errorTypeOf(err("The server's data store could not be reached just now, so list_orders did not finish."))).toBe("storage_unavailable");
    expect(errorTypeOf(err("No import abc started by you in this company."))).toBe("not_found");
    expect(errorTypeOf(err("Confirmation needed: ..."))).toBe("confirmation_needed");
    expect(errorTypeOf({ resultType: "input_required" })).toBe("confirmation_needed");
    expect(errorTypeOf(err("Something else went wrong."))).toBe("tool_error");
  });
});

describe("withSpan", () => {
  it("returns the work's result, and passes its error on unchanged", async () => {
    await expect(withSpan("test.ok", { org_id: "org_x" }, async () => 42)).resolves.toBe(42);
    const boom = new TypeError("boom");
    await expect(withSpan("test.fail", {}, async () => Promise.reject(boom))).rejects.toBe(boom);
  });
});
