// npm run evals: the step 17 eval set (evals/prompts.json) against a real
// model through the Claude API, in two parts.
//
//   1. Choice only. Reads tools/list from the deployed server, sends each of
//      the 25 prompts to the Claude API with those tool definitions, and
//      scores the FIRST tool the model chooses, with its arguments. Nothing
//      runs: the model only says what it would call.
//   2. Connector run. The read-only prompts (connector: true) again, with the
//      deployed server attached through the Claude API's MCP connector, which
//      really calls the tools. Only read-only tools are allowed in this run,
//      so it can't change any data. The connector returns no widgets, so
//      widgets are checked in the manual pass (evals/manual-pass.md).
//
// Results go to evals/results.md, with the tokens used and an estimate of the
// cost. It needs, in .dev.vars (git-ignored; never paste them in a chat):
//   ANTHROPIC_API_KEY   a Claude API key (platform.claude.com, API credits)
//   EVAL_MCP_TOKEN      an access token for the deployed server, read-only, for
//                       a test user: `npm run eval:token` signs you in and saves it
// or, in CI (step 18), instead of EVAL_MCP_TOKEN:
//   EVAL_USER_EMAIL and EVAL_USER_PASSWORD   a TEST account on staging; the
//                       run signs it in with no browser (scripts/eval-sign-in.ts)
// Optional: EVAL_MCP_URL (default: this step's live /mcp), EVAL_MODEL (default
// claude-haiku-5-5, about $0.06 a run; set claude-opus-5-5 for the final result,
// about $2.20 a run, because it chooses tools best) and
// EVAL_MAX_COST (default 0.75 dollars: the run stops before it starts if its
// estimate is higher). Each run is added at the top of evals/results.md and
// earlier runs are kept below it, so a change can be compared with the last run.
// Step 18: it also writes evals/last-run.json (git-ignored), the numbers that
// `npm run evals:gate` compares with evals/baseline.json to block a release.
//
// With no API key it says so and stops without failing: the zero-cost route
// replaces this run with the full manual pass (docs/quratulain-zero-cost-ai-workflow.md).

import Anthropic from "@anthropic-ai/sdk";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { headlessToken } from "./eval-sign-in.ts";
import { type EvalPrompt, type EvalSet, type ListedTool, type Scored, checkSet, score, screensMatch, screensOf } from "../evals/score.ts";

// Step 19: which set to run and where its results go. The defaults are the
// step 17 set, which the release gate reads; the dashboard set is
//   npm run evals:dashboard   (--set evals/dashboard.json --results evals/dashboard-results.md)
function flag(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 && process.argv[at + 1] ? process.argv[at + 1]! : fallback;
}
const SET_FILE = flag("set", "evals/prompts.json");
const RESULTS_FILE = flag("results", "evals/results.md");
const IS_GATE_SET = SET_FILE === "evals/prompts.json";

const DEFAULT_URL = "https://learn-mcp-step-20.bispeerconsultants.workers.dev/mcp";
const MODEL = process.env.EVAL_MODEL || "claude-haiku-5-5";
// Dollars per million tokens (input, output), to estimate what a run cost.
const PRICES: Record<string, [number, number]> = {
  "claude-opus-5-5": [4, 20],
  "claude-sonnet-5-5": [2, 10],
  "claude-haiku-5-5": [0.1, 0.5],
};

const SYSTEM =
  "You are the assistant in Stockroom, back-office software for a small distributor in Pakistan. " +
  "The user is signed in to their own company. Use the tools to answer; pick the one tool that fits the request best. " +
  "Today is " + new Date().toISOString().slice(0, 10) + ".";

try {
  process.loadEnvFile(".dev.vars");
} catch {
  // No .dev.vars (CI, or a fresh clone): only real environment variables count.
}

const apiKey = process.env.ANTHROPIC_API_KEY;
if (!apiKey) {
  console.log(
    "npm run evals: no ANTHROPIC_API_KEY in .dev.vars, so the automated eval did not run (it needs Claude API credits).\n" +
      "Nothing failed. The zero-cost route: run all 25 prompts by hand in claude.ai, Claude Desktop and ChatGPT and fill in evals/manual-pass.md,\n" +
      "and say in NOTES.md why the automated run was skipped.",
  );
  process.exit(0);
}
const mcpUrl = process.env.EVAL_MCP_URL ?? DEFAULT_URL;
let mcpToken = process.env.EVAL_MCP_TOKEN;
if (!mcpToken && process.env.EVAL_USER_EMAIL && process.env.EVAL_USER_PASSWORD) {
  // CI: sign the staging test account in, with no browser. The token stays in memory.
  mcpToken = await headlessToken(mcpUrl, process.env.EVAL_USER_EMAIL, process.env.EVAL_USER_PASSWORD, process.env.EVAL_ORG_ID || undefined);
  console.log(`Signed in the eval test account to ${new URL(mcpUrl).host} (read-only token).`);
}
if (!mcpToken) {
  console.error("npm run evals: no EVAL_MCP_TOKEN in .dev.vars. Run npm run eval:token first: it signs you in and saves one.");
  process.exit(1);
}

const set = JSON.parse(readFileSync(SET_FILE, "utf8")) as EvalSet;
const client = new Anthropic({ apiKey });
const usage = { input: 0, output: 0 };

/** tools/list from the deployed server, the way a client asks for it (2026-07-28: no initialize). */
async function listTools(): Promise<ListedTool[]> {
  const response = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      authorization: `Bearer ${mcpToken}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/list",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "learn-mcp-evals", version: "1.0.0" },
        },
      },
    }),
  });
  if (!response.ok) throw new Error(`tools/list answered ${response.status}. The token may have expired: run npm run eval:token again.`);
  const text = await response.text();
  const json = response.headers.get("content-type")?.includes("text/event-stream")
    ? text.split("\n").find((l) => l.startsWith("data:"))!.slice(5)
    : text;
  return (JSON.parse(json) as { result: { tools: ListedTool[] } }).result.tools;
}

/** Part 1: which tool and arguments the model would choose, without running anything. */
async function choose(prompt: EvalPrompt, tools: ListedTool[]): Promise<{ name: string; input: Record<string, unknown> } | null> {
  const response = await client.beta.messages.create({
    model: MODEL,
    max_tokens: 4000,
    system: SYSTEM,
    // The MCP tool definitions, as a client would hand them to the model.
    tools: tools.map((t) => ({ name: t.name, description: t.description ?? "", input_schema: t.inputSchema })),
    // If a safety classifier declines, the API retries on a fallback model.
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    messages: [{ role: "user", content: prompt.prompt }],
  });
  usage.input += response.usage.input_tokens;
  usage.output += response.usage.output_tokens;
  // Tool calls come back as tool_use blocks; read the first one's name and input.
  for (const block of response.content) {
    if (block.type === "tool_use") return { name: block.name, input: block.input as Record<string, unknown> };
  }
  return null;
}

/** Part 2: the prompt with the server attached through the MCP connector; the tools really run. */
async function connectorRun(prompt: EvalPrompt, readOnly: string[]): Promise<{ called: string[]; errors: number }> {
  const response = await client.beta.messages.create({
    model: MODEL,
    max_tokens: 8000,
    system: SYSTEM,
    mcp_servers: [{ type: "url", url: mcpUrl, name: "stockroom", authorization_token: mcpToken }],
    // An allowlist: only the read-only tools, so this run can't change data.
    tools: [{ type: "mcp_toolset", mcp_server_name: "stockroom", default_config: { enabled: false }, configs: Object.fromEntries(readOnly.map((n) => [n, { enabled: true }])) }],
    betas: ["mcp-client-2025-11-20", "server-side-fallback-2026-07-01"],
    fallbacks: "default",
    messages: [{ role: "user", content: prompt.prompt }],
  });
  usage.input += response.usage.input_tokens;
  usage.output += response.usage.output_tokens;
  const called = response.content.flatMap((b) => (b.type === "mcp_tool_use" ? [b.name] : []));
  const errors = response.content.filter((b) => b.type === "mcp_tool_result" && b.is_error).length;
  return { called, errors };
}

const tools = await listTools();
const setProblems = checkSet(set, tools);
if (setProblems.length) {
  console.error(`The eval set doesn't match the server's tools:\n${setProblems.join("\n")}`);
  process.exit(1);
}

// Estimate before spending: every request carries the whole tool list (about
// 4 characters per token), plus a little for the prompt and the answer.
{
  const [inP, outP] = PRICES[MODEL] ?? [0, 0];
  const perRequest = JSON.stringify(tools).length / 4 + 600;
  const requests = set.prompts.length + set.prompts.filter((p) => p.connector).length * 2;
  const estimate = (requests * perRequest * inP + requests * 300 * outP) / 1_000_000;
  const max = Number(process.env.EVAL_MAX_COST ?? "0.75");
  console.log(`Estimated cost with ${MODEL}: about $${estimate.toFixed(2)} (limit $${max.toFixed(2)}).`);
  if (!PRICES[MODEL]) console.log("No price known for this model, so the estimate is $0: check the bill afterwards.");
  if (estimate > max) {
    console.error(`Stopping: the estimate is over EVAL_MAX_COST. Use a cheaper EVAL_MODEL or raise EVAL_MAX_COST.`);
    process.exit(1);
  }
}

console.log(`Part 1: ${set.prompts.length} prompts, choice only, model ${MODEL}`);
const scored: (Scored & { prompt: EvalPrompt })[] = [];
for (const p of set.prompts) {
  const s = score(p, await choose(p, tools), tools);
  scored.push({ ...s, prompt: p });
  console.log(`${p.id} ${s.verdict.padEnd(16)} ${s.chosen ?? "-"}${s.argProblems.length ? ` (${s.argProblems.join("; ")})` : ""}`);
}

const readOnly = tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name);
const connectorPrompts = set.prompts.filter((p) => p.connector);
console.log(`\nPart 2: ${connectorPrompts.length} read-only prompts through the MCP connector`);
const connector: { p: EvalPrompt; called: string[]; errors: number; ok: boolean; screens: ReturnType<typeof screensMatch> | null }[] = [];
for (const p of connectorPrompts) {
  const run = await connectorRun(p, readOnly);
  const ok = run.called.includes(p.expect.tool) && run.errors === 0;
  // Step 19: the combination of screens the whole answer showed.
  const screens = p.screens ? screensMatch(p.screens, screensOf(run.called, tools)) : null;
  connector.push({ p, ...run, ok, screens });
  console.log(
    `${p.id} ${ok ? "pass" : "FAIL"}  called: ${run.called.join(", ") || "nothing"}${run.errors ? `, ${run.errors} error(s)` : ""}` +
      (screens ? `  screens: ${screens.ok ? "ok" : `missing ${screens.missing.join(", ")}`}` : ""),
  );
}
const short = (uri: string) => uri.replace("ui://stockroom/", "").replace(".html", "");

const [inPrice, outPrice] = PRICES[MODEL] ?? [0, 0];
const cost = (usage.input * inPrice + usage.output * outPrice) / 1_000_000;
const passes = scored.filter((s) => s.verdict === "pass" || s.verdict === "pass_alternative").length;
const widgetChecks = scored.filter((s) => s.prompt.expect.widget !== null);
const lines = [
  "# Eval results (automated run)",
  "",
  "The newest run is first; earlier runs are kept below it. When two runs used different models, a difference can come from the model as well as from a change to the tools.",
  "",
  `## Run ${new Date().toISOString().slice(0, 10)} with \`${MODEL}\``,
  "",
  `Run ${new Date().toISOString()} with \`${IS_GATE_SET ? "npm run evals" : `npm run evals -- --set ${SET_FILE}`}\`, model \`${MODEL}\`, against ${mcpUrl.replace(/\/\/[^/]+/, "//<your-server>")}.`,
  "",
  `- **Choice only:** ${passes} of ${scored.length} chose a right tool (${scored.filter((s) => s.verdict === "pass").length} the expected one); widgets right in ${widgetChecks.filter((s) => s.widgetOk).length} of ${widgetChecks.length} that need one.`,
  `- **MCP connector run:** ${connector.filter((c) => c.ok).length} of ${connector.length} called the expected tool without an error.`,
  ...(connector.some((c) => c.screens)
    ? [`- **Screens (whole answer):** ${connector.filter((c) => c.screens?.ok).length} of ${connector.filter((c) => c.screens).length} showed every expected screen.`]
    : []),
  `- **Tokens:** ${usage.input} in, ${usage.output} out${PRICES[MODEL] ? `, about $${cost.toFixed(2)}` : ""}.`,
  "",
  "### Part 1: choice only",
  "",
  "| ID | Persona | Expected | Chosen | Verdict | Argument problems | Widget |",
  "| --- | --- | --- | --- | --- | --- | --- |",
  ...scored.map(
    (s) =>
      `| ${s.id} | ${s.prompt.persona} | ${s.prompt.expect.tool} | ${s.chosen ?? "-"} | ${s.verdict} | ${s.argProblems.join("; ") || "-"} | ${s.prompt.expect.widget ? (s.widgetOk ? "ok" : "wrong") : "-"} |`,
  ),
  "",
  "### Part 2: MCP connector (read-only tools only)",
  "",
  "| ID | Expected | Called | Result | Screens expected | Screens check |",
  "| --- | --- | --- | --- | --- | --- |",
  ...connector.map(
    (c) =>
      `| ${c.p.id} | ${c.p.expect.tool} | ${c.called.join(", ") || "-"} | ${c.ok ? "pass" : "fail"} | ${(c.p.screens ?? []).map(short).join(", ") || "-"} | ` +
      `${c.screens ? (c.screens.ok ? "ok" : `missing ${c.screens.missing.map(short).join(", ")}`) + (c.screens.extra.length ? `; extra ${c.screens.extra.map(short).join(", ")}` : "") : "-"} |`,
  ),
  "",
];
// Keep earlier runs: everything in the old file after its intro, one heading level down where needed.
if (existsSync(RESULTS_FILE)) {
  const old = readFileSync(RESULTS_FILE, "utf8");
  const start = old.indexOf("\n## Run ");
  const earlier = start >= 0 ? old.slice(start + 1) : old.replace(/^# Eval results \(automated run\)\n/, "## Earlier run\n").replace(/^## (Reading|Part)/gm, "### $1");
  lines.push("", earlier.trimEnd(), "");
}
writeFileSync(RESULTS_FILE, lines.join("\n"));
// The numbers the release gate reads (npm run evals:gate).
const summary = {
  at: new Date().toISOString(),
  model: MODEL,
  url: mcpUrl,
  choice: { right: passes, total: scored.length },
  widgets: { right: widgetChecks.filter((s) => s.widgetOk).length, total: widgetChecks.length },
  connector: { right: connector.filter((c) => c.ok).length, total: connector.length },
  costDollars: Number(cost.toFixed(4)),
};
// Only the step 17 set feeds the release gate: another set never moves its floor.
if (IS_GATE_SET) writeFileSync("evals/last-run.json", JSON.stringify(summary, null, 2) + "\n");
console.log(`\nWrote ${RESULTS_FILE}. Tokens: ${usage.input} in, ${usage.output} out${PRICES[MODEL] ? `, about $${cost.toFixed(2)}` : ""}.`);
