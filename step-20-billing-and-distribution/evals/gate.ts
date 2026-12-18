// The release gate's rule (step 18), kept free of file access so the tests
// can check it: compares an eval run's counts with the committed baseline.
// scripts/eval-gate.ts reads the files and calls it.

export interface Count {
  right: number;
  total: number;
}
export interface Baseline {
  model: string;
  choice: Count & { allowedDrop: number };
  widgets: Count & { allowedDrop: number };
  connector: Count & { allowedDrop: number };
}
export interface Run {
  model: string;
  url: string;
  choice: Count;
  widgets: Count;
  connector: Count;
}

/** The problems that should block a release; empty means it may go on. */
export function gate(baseline: Baseline, run: Run): string[] {
  const problems: string[] = [];
  if (run.model !== baseline.model) {
    problems.push(`the run used ${run.model}, but the baseline was recorded with ${baseline.model}: compare like with like (set EVAL_MODEL=${baseline.model})`);
  }
  for (const key of ["choice", "widgets", "connector"] as const) {
    const floor = baseline[key].right - baseline[key].allowedDrop;
    const got = run[key];
    if (got.total !== baseline[key].total) {
      problems.push(`${key}: the run had ${got.total} prompts, the baseline ${baseline[key].total}; update evals/baseline.json when the eval set changes`);
    } else if (got.right < floor) {
      problems.push(`${key}: ${got.right} of ${got.total}, below the floor of ${floor} (baseline ${baseline[key].right}, allowed drop ${baseline[key].allowedDrop})`);
    }
  }
  return problems;
}
