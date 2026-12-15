// Scoring the step 17 eval set (evals/prompts.json). Plain TypeScript, shared
// by `npm run evals` (scripts/evals.ts, a real model through the Claude API)
// and test/evals.test.ts (CI, no model: it checks the set still matches the
// server's tools), so both read an eval the same way.

export interface EvalExpect {
  tool: string;
  /** "*" = present; a string = appears in the value (any capitals); a number or boolean = equal. */
  args: Record<string, string | number | boolean>;
  /** The ui:// resource the expected tool shows, or null for none. */
  widget: string | null;
  /** Other tools that answer the prompt fairly too, because they overlap. */
  also_ok?: string[];
}

export interface EvalPrompt {
  id: string;
  persona: "manager" | "staff";
  prompt: string;
  expect: EvalExpect;
  /** Read-only prompts the MCP connector run really executes. */
  connector: boolean;
}

export interface EvalSet {
  about: string;
  prompts: EvalPrompt[];
}

/** The parts of a tools/list entry the evals read. */
export interface ListedTool {
  name: string;
  description?: string;
  inputSchema: { type: "object"; properties?: Record<string, unknown>; required?: string[] };
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
  _meta?: { ui?: { resourceUri?: string }; [key: string]: unknown };
}

export type Verdict = "pass" | "pass_alternative" | "wrong_args" | "wrong_tool" | "no_tool";

export interface Scored {
  id: string;
  verdict: Verdict;
  chosen: string | null;
  /** Expected arguments that were missing or didn't match. */
  argProblems: string[];
  widget: string | null;
  widgetOk: boolean;
}

/** The widget a tool shows, from its tools/list entry (MCP Apps: _meta.ui.resourceUri). */
export function widgetOf(tool: ListedTool | undefined): string | null {
  return tool?._meta?.ui?.resourceUri ?? null;
}

export function argProblems(expected: EvalExpect["args"], actual: Record<string, unknown>): string[] {
  const problems: string[] = [];
  for (const [key, want] of Object.entries(expected)) {
    const got = actual[key];
    if (got === undefined || got === null) {
      problems.push(`${key} missing`);
    } else if (want === "*") {
      continue;
    } else if (typeof want === "string") {
      const text = typeof got === "string" ? got : JSON.stringify(got);
      if (!text.toLowerCase().includes(want.toLowerCase())) problems.push(`${key}=${JSON.stringify(got)}, wanted "${want}"`);
    } else if (got !== want) {
      problems.push(`${key}=${JSON.stringify(got)}, wanted ${JSON.stringify(want)}`);
    }
  }
  return problems;
}

/** Scores one model choice against its eval. `chosen` is null when the model called no tool. */
export function score(prompt: EvalPrompt, chosen: { name: string; input: Record<string, unknown> } | null, tools: ListedTool[]): Scored {
  const byName = new Map(tools.map((t) => [t.name, t]));
  if (!chosen) return { id: prompt.id, verdict: "no_tool", chosen: null, argProblems: [], widget: null, widgetOk: prompt.expect.widget === null };
  const widget = widgetOf(byName.get(chosen.name));
  if (chosen.name !== prompt.expect.tool) {
    const alternative = prompt.expect.also_ok?.includes(chosen.name) ?? false;
    return { id: prompt.id, verdict: alternative ? "pass_alternative" : "wrong_tool", chosen: chosen.name, argProblems: [], widget, widgetOk: alternative && widget === prompt.expect.widget };
  }
  const problems = argProblems(prompt.expect.args, chosen.input);
  return {
    id: prompt.id,
    verdict: problems.length ? "wrong_args" : "pass",
    chosen: chosen.name,
    argProblems: problems,
    widget,
    widgetOk: widget === prompt.expect.widget,
  };
}

/**
 * Checks the eval set against the server's real tool list, with no model:
 * every expected tool and also_ok tool exists, every expected argument is in
 * that tool's input schema, the expected widget is the tool's own, and the
 * connector prompts only use read-only tools. Returns the problems found.
 */
export function checkSet(set: EvalSet, tools: ListedTool[]): string[] {
  const byName = new Map(tools.map((t) => [t.name, t]));
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const p of set.prompts) {
    if (ids.has(p.id)) problems.push(`${p.id}: duplicate id`);
    ids.add(p.id);
    const tool = byName.get(p.expect.tool);
    if (!tool) {
      problems.push(`${p.id}: no tool named ${p.expect.tool}`);
      continue;
    }
    for (const alt of p.expect.also_ok ?? []) if (!byName.has(alt)) problems.push(`${p.id}: also_ok names no tool ${alt}`);
    const properties = Object.keys(tool.inputSchema.properties ?? {});
    for (const arg of Object.keys(p.expect.args)) if (!properties.includes(arg)) problems.push(`${p.id}: ${p.expect.tool} has no argument ${arg}`);
    if (widgetOf(tool) !== p.expect.widget) problems.push(`${p.id}: ${p.expect.tool} shows ${widgetOf(tool)}, the eval expects ${p.expect.widget}`);
    if (p.connector && tool.annotations?.readOnlyHint !== true) problems.push(`${p.id}: the connector run may only use read-only tools, and ${p.expect.tool} isn't one`);
  }
  return problems;
}
