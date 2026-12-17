// npm run evals:gate: blocks a release when the eval pass rate drops (step 18).
//
// Reads the run that `npm run evals` just made (evals/last-run.json) and
// compares each count with the committed floor in evals/baseline.json:
//   choice     prompts where the model chose a right tool
//   widgets    prompts that need a widget and got the tool that shows it
//   connector  read-only prompts that really ran the right tool without error
// It exits 1 (so CI stops before production) when any count is more than its
// allowedDrop below the baseline, when the run used a different model, or when
// there is no run at all (no API key, or the run failed).
//
// Why allow 1 on choice and 0 elsewhere: the model is not fully repeatable, so
// one of 30 choices can flip between two runs of the same code (E17, E19 and
// E23 sit on that edge). A widget prompt or a real connector call failing means
// a customer would see something broken, so those may not drop at all.

import { existsSync, readFileSync } from "node:fs";
import { type Baseline, type Run, gate } from "../evals/gate.ts";

{
  const baseline = JSON.parse(readFileSync("evals/baseline.json", "utf8")) as Baseline;
  if (!existsSync("evals/last-run.json")) {
    console.error("Release BLOCKED: no eval run to check (evals/last-run.json is missing). Did npm run evals run, with ANTHROPIC_API_KEY set?");
    process.exit(1);
  }
  const run = JSON.parse(readFileSync("evals/last-run.json", "utf8")) as Run;
  const problems = gate(baseline, run);
  const line = (k: "choice" | "widgets" | "connector") => `${k} ${run[k].right}/${run[k].total} (baseline ${baseline[k].right}/${baseline[k].total})`;
  console.log(`Eval run against ${new URL(run.url).host} with ${run.model}: ${line("choice")}, ${line("widgets")}, ${line("connector")}.`);
  if (problems.length) {
    console.error(`Release BLOCKED: the eval run does not meet the baseline.\n- ${problems.join("\n- ")}\nSee evals/results.md for which prompts failed.`);
    process.exit(1);
  }
  console.log("Release gate passed: no eval count fell below its baseline.");
}
