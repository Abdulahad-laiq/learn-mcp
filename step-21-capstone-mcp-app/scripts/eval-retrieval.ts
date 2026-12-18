// The measured run of the retrieval question set (book lesson 19.16), with
// the REAL model, bge-m3 on Workers AI.
//
//   npm run eval:retrieval                       the threshold the server uses
//   npm run eval:retrieval -- --threshold 0.55   try another threshold
//   npm run eval:retrieval -- --hybrid           also try search by words for product codes
//
// It loads each policy set (policies/company-a, company-b) for its own eval
// company (org_eval_company_a, ...) on the DEV branch (OWNER_DATABASE_URL in
// .dev.vars), embeds every question, runs the same nearest-rules query the
// tool runs (src/search/search.ts), inside that company's transaction, and
// scores it with evals/retrieval.ts. It exits with an error if either number
// is below the pass mark in evals/retrieval.json.
//
// CI runs the same questions with the test embedder (test/retrieval-eval.test.ts).
// EMBEDDINGS=test npm run eval:retrieval does the same here, with no network.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { fuse, score, summarize, type EvalQuestion, type Hit, type QuestionSet, type Scored } from "../evals/retrieval.ts";
import { replaceDocument } from "../src/policies/store.ts";
import { nearestPassages, thresholdsFor } from "../src/search/search.ts";
import { asCompany, readPolicySet } from "./embed.ts";
import { neonConnectionString } from "./migrate.ts";
import { scriptEmbedder } from "./workers-ai.ts";

const QUESTIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "evals", "retrieval.json");

/** Each policy set gets its own eval company, so the run never touches a real company's documents. */
export const evalOrg = (set: string) => `org_eval_${set.replace(/-/g, "_")}`;

function option(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : undefined;
}

/** Product codes in a question, such as BR-5K: letters, a hyphen, then digits and letters. */
export function codesIn(question: string): string[] {
  return question.match(/\b[A-Z]{1,4}-\d+[A-Z]?\b/g) ?? [];
}

/** Search by words (Postgres full-text search) for the codes in a question. */
async function byWords(db: pg.Client, orgId: string, codes: string[]): Promise<{ document_id: string; line: number }[]> {
  if (codes.length === 0) return [];
  // 'simple': no stemming and no stop words, so a code stays exactly as typed.
  const { rows } = await db.query<{ document_id: string; line: number }>(
    `SELECT document_id, line FROM policy_passages
      WHERE org_id = $1 AND to_tsvector('simple', content) @@ plainto_tsquery('simple', $2)
      ORDER BY ts_rank(to_tsvector('simple', content), plainto_tsquery('simple', $2)) DESC
      LIMIT 3`,
    [orgId, codes.join(" ")],
  );
  return rows;
}

function line(s: Scored, threshold: number): string {
  const expect = s.question.expect === "abstain" ? "abstain" : `${s.question.expect.document}:${s.question.expect.line}`;
  const got = s.question.expect === "abstain" ? (s.passed ? "abstained" : `returned ${s.topRule}`) : s.rank ? `rank ${s.rank}` : `missed (best ${s.topRule})`;
  const top = s.top === null ? "  -  " : s.top.toFixed(3);
  const mark = s.passed ? "ok  " : "FAIL";
  return `${mark} ${s.question.id.padEnd(3)} top ${top}${s.top !== null && s.top < threshold ? " (below)" : "        "}  expect ${expect.padEnd(15)} ${got.padEnd(26)} ${s.question.question}`;
}

async function main(): Promise<void> {
  const set = JSON.parse(readFileSync(QUESTIONS, "utf8")) as QuestionSet;
  const hybrid = process.argv.includes("--hybrid");
  const branch = option("branch");
  const url = branch ? neonConnectionString(branch) : process.env.OWNER_DATABASE_URL;
  if (!url) throw new Error("Set OWNER_DATABASE_URL (npm run eval:retrieval reads it from .dev.vars) or pass --branch <name>.");

  const embedder = scriptEmbedder();
  const threshold = option("threshold") ? Number(option("threshold")) : thresholdsFor(embedder.model).policy;
  if (!(threshold > 0 && threshold < 1)) throw new Error("--threshold must be a number between 0 and 1, such as 0.5");
  const all: EvalQuestion[] = [...set.questions, ...set.code_questions.questions];

  // 1. Load every policy set for its eval company, with this model.
  for (const policySet of [...new Set(all.map((q) => q.set))]) {
    const documents = readPolicySet(policySet);
    const vectors = await embedder.embed(documents.flatMap((d) => d.policy.rules.map((r) => r.content)));
    await asCompany(url, evalOrg(policySet), async (db) => {
      let next = 0;
      for (const { documentId, policy } of documents) {
        await replaceDocument(db, evalOrg(policySet), documentId, policy, vectors.slice(next, (next += policy.rules.length)), embedder.model, "eval");
      }
    });
  }

  // 2. Ask every question as its company: the same query as search_supplier_terms.
  const questionVectors = await embedder.embed(all.map((q) => q.question));
  const meaning = new Map<string, Hit[]>();
  const fused = new Map<string, Hit[]>();
  for (const [i, q] of all.entries()) {
    const org = evalOrg(q.set);
    await asCompany(url, org, async (db) => {
      // All rules, nearest first, so the fused list knows every rule's similarity.
      const hits = await nearestPassages(db, org, questionVectors[i]!, embedder.model, 100);
      meaning.set(q.id, hits);
      if (hybrid) fused.set(q.id, fuse(hits, await byWords(db, org, codesIn(q.question))));
    });
  }

  // 3. Score and report.
  const report = (label: string, questions: EvalQuestion[], results: Map<string, Hit[]>) => {
    const scored = questions.map((q) => score(q, results.get(q.id)!, threshold));
    console.log(`\n${label}`);
    for (const s of scored) console.log(`  ${line(s, threshold)}`);
    return scored;
  };
  console.log(`Model ${embedder.model}, threshold ${threshold}${branch ? `, branch ${branch}` : ", dev branch"}`);
  const scored = report("The question set (search by meaning, as the server does it):", set.questions, meaning);
  const summary = summarize(scored, set.pass_mark);

  // What thresholds would pass: above every off-topic question's best rule,
  // and at or below every answerable question's expected rule.
  const offTopTop = Math.max(...scored.filter((s) => s.question.expect === "abstain").map((s) => s.top ?? 0));
  const expectedLowest = Math.min(
    ...set.questions.filter((q) => q.expect !== "abstain").map((q) => {
      const e = q.expect as { document: string; line: number };
      return meaning.get(q.id)!.find((h) => h.document_id === e.document && h.line === e.line)?.similarity ?? 0;
    }),
  );
  console.log(
    `\nFound in the top three:    ${summary.foundInTopThree} of ${summary.answerable} (pass mark ${set.pass_mark.found_in_top_three})` +
      `\nAbstained when it should:  ${summary.abstainedWhenItShould} of ${summary.offTopic} (pass mark ${set.pass_mark.abstained_when_it_should})` +
      `\nOff-topic questions reach at most ${offTopTop.toFixed(3)}; the expected rules score at least ${expectedLowest.toFixed(3)}.` +
      (offTopTop < expectedLowest ? ` A threshold above ${offTopTop.toFixed(3)} and up to ${expectedLowest.toFixed(3)} separates them.` : " No threshold separates them all."),
  );

  if (hybrid) {
    const codes = set.code_questions.questions;
    const a = summarize(report("Product-code questions, search by meaning only:", codes, meaning), { found_in_top_three: 0, abstained_when_it_should: 0 });
    const b = summarize(report("Product-code questions, meaning plus words (fused):", codes, fused), { found_in_top_three: 0, abstained_when_it_should: 0 });
    const c = summarize(report("The question set again, meaning plus words (it must not get worse):", set.questions, fused), set.pass_mark);
    console.log(
      `\nCodes found in the top three: meaning only ${a.foundInTopThree} of ${a.answerable}, with words ${b.foundInTopThree} of ${b.answerable}.` +
        `\nQuestion set with words: found ${c.foundInTopThree} of ${c.answerable}, abstained ${c.abstainedWhenItShould} of ${c.offTopic}.`,
    );
  }

  console.log(summary.passed ? "\nPASS" : "\nFAIL: retrieval is below the pass mark.");
  if (!summary.passed) process.exitCode = 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
