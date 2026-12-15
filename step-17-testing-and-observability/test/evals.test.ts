import { describe, expect, it } from "vitest";
import { checkSet, type EvalSet, type ListedTool, score } from "../evals/score";
import evalSet from "../evals/prompts.json";
import { rpc, SLOW } from "./mcp";

// Step 17: the eval set in CI, with no model and no API key. A renamed tool or
// argument, or a widget moved to another tool, would make the evals measure
// nothing; this fails the build instead. The model's real choices are
// measured by `npm run evals` and the manual pass.

const set = evalSet as EvalSet;

describe("the eval set (evals/prompts.json)", () => {
  it("has 30 prompts from managers and staff", () => {
    expect(set.prompts).toHaveLength(30);
    expect(new Set(set.prompts.map((p) => p.persona))).toEqual(new Set(["manager", "staff"]));
    // The connector run is short, and read-only by design (checked below).
    expect(set.prompts.filter((p) => p.connector).length).toBeLessThanOrEqual(8);
  });

  it("still matches the server: every tool, argument and widget it names exists", async () => {
    const { result } = await rpc<{ tools: ListedTool[] }>("tools/list");
    expect(checkSet(set, result.tools)).toEqual([]);
  }, SLOW);

  it("scores a choice: right tool and arguments, an overlapping tool, wrong arguments, no tool", async () => {
    const { result } = await rpc<{ tools: ListedTool[] }>("tools/list");
    const e03 = set.prompts.find((p) => p.id === "E03")!;
    expect(score(e03, { name: "list_orders", input: { customer: "Al-Madina" } }, result.tools)).toMatchObject({ verdict: "pass", widgetOk: true });
    expect(score(e03, { name: "list_orders", input: { customer: "Khyber" } }, result.tools).verdict).toBe("wrong_args");
    expect(score(e03, { name: "get_sales_summary", input: {} }, result.tools).verdict).toBe("wrong_tool");
    expect(score(e03, null, result.tools).verdict).toBe("no_tool");
    const e02 = set.prompts.find((p) => p.id === "E02")!;
    expect(score(e02, { name: "answer_business_question", input: { question: "best_customers" } }, result.tools).verdict).toBe("pass_alternative");
  }, SLOW);
});
