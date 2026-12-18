import { describe, expect, it } from "vitest";
import { checkSet, type EvalSet, type ListedTool, score, screensMatch } from "../evals/score";
import dashboardSet from "../evals/dashboard.json";
import evalSet from "../evals/prompts.json";
import baseline from "../evals/baseline.json";
import { type Baseline, gate } from "../evals/gate";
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

// Step 18: the release gate. CI runs the evals against staging and blocks
// production when a count falls more than its allowed drop below the baseline.
describe("the release gate (evals/baseline.json)", () => {
  const base = baseline as Baseline;
  const run = (choice: number, widgets: number, connector: number, model = base.model) => ({
    model,
    url: "https://staging.example/mcp",
    choice: { right: choice, total: base.choice.total },
    widgets: { right: widgets, total: base.widgets.total },
    connector: { right: connector, total: base.connector.total },
  });

  it("matches the eval set, so a new prompt can't slip past it", () => {
    expect(base.choice.total).toBe(set.prompts.length);
    expect(base.widgets.total).toBe(set.prompts.filter((p) => p.expect.widget !== null).length);
    expect(base.connector.total).toBe(set.prompts.filter((p) => p.connector).length);
  });

  it("lets the recorded result, a better one and one flipped choice through", () => {
    expect(gate(base, run(27, 7, 6))).toEqual([]);
    expect(gate(base, run(30, 7, 6))).toEqual([]);
    expect(gate(base, run(26, 7, 6))).toEqual([]);
  });

  it("blocks a drop in choices, a broken widget or a failed connector call", () => {
    expect(gate(base, run(25, 7, 6))[0]).toMatch(/^choice: 25 of 30/);
    expect(gate(base, run(27, 6, 6))[0]).toMatch(/^widgets/);
    expect(gate(base, run(27, 7, 5))[0]).toMatch(/^connector/);
  });

  it("blocks a run with another model, which isn't comparable", () => {
    expect(gate(base, run(30, 7, 6, "claude-opus-5-5"))[0]).toMatch(/baseline was recorded with claude-haiku-5-5/);
  });
});

// Step 19: the dashboard eval set (evals/dashboard.json), checked the same way.
describe("the dashboard eval set (evals/dashboard.json)", () => {
  const dash = dashboardSet as EvalSet;

  it("has 20 prompts, two for each of the ten intents in DASHBOARD.md", () => {
    expect(dash.prompts).toHaveLength(20);
    for (let intent = 1; intent <= 10; intent++) {
      // Intent 6 gave one of its two prompts to the "no screen" check (intent 0).
      expect(dash.prompts.filter((p) => p.intent === intent).length, `intent ${intent}`).toBeGreaterThanOrEqual(intent === 6 ? 1 : 2);
    }
    expect(dash.prompts.some((p) => p.intent === 0 && p.screens?.length === 0)).toBe(true);
  });

  it("still matches the server: every tool, argument, widget and screen it names exists", async () => {
    const { result } = await rpc<{ tools: ListedTool[] }>("tools/list");
    expect(checkSet(dash, result.tools)).toEqual([]);
  }, SLOW);

  it("checks a whole answer's screens: all expected ones, extras only reported", () => {
    const kpi = "ui://stockroom/kpi-card.html";
    const chart = "ui://stockroom/chart.html";
    const table = "ui://stockroom/table.html";
    expect(screensMatch([kpi, chart], [chart, kpi])).toEqual({ ok: true, missing: [], extra: [] });
    expect(screensMatch([table, table], [table])).toMatchObject({ ok: false, missing: [table] });
    expect(screensMatch([kpi], [kpi, table])).toEqual({ ok: true, missing: [], extra: [table] });
  });
});
