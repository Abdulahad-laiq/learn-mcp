import { describe, expect, it } from "vitest";
import { score, summarize, type QuestionSet } from "../evals/retrieval";
import questionSet from "../evals/retrieval.json";
import { forTenant } from "../src/db";
import { testEmbedder } from "../src/embeddings/test-embedder";
import { splitPolicy } from "../src/policies/split";
import { replaceDocument } from "../src/policies/store";
import { nearestPassages, thresholdsFor } from "../src/search/search";
import { SLOW } from "./mcp";
import { asTenant } from "./owner-db";

// The retrieval question set in CI (book lesson 19.16): the same twelve
// questions as npm run eval:retrieval, scored the same way (evals/retrieval.ts),
// but with the test embedder, so it needs no network, login or money. The
// build fails if "found in the top three" or "abstained when it should"
// drops below the pass mark in evals/retrieval.json, for example after a
// change to a policy, the search query, the threshold or the embedder.
//
// The measured numbers for the real model come from npm run eval:retrieval.

const set = questionSet as QuestionSet;
const files = import.meta.glob("../policies/*/*.md", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
// A company of its own for each policy set, new on every run.
const run = crypto.randomUUID().slice(0, 8);
const orgFor = (policySet: string) => `org_eval_${policySet.replace(/-/g, "_")}_${run}`;

describe("the retrieval question set, with the test embedder", () => {
  it("finds the right rule in the top three, and abstains when it should, at or above the pass mark", async () => {
    const threshold = thresholdsFor(testEmbedder.model).policy;

    // Load each policy set for its company, as npm run embed does.
    for (const policySet of [...new Set(set.questions.map((q) => q.set))]) {
      const documents = Object.entries(files)
        .filter(([path]) => path.includes(`/${policySet}/`))
        .map(([path, text]) => ({ documentId: path.split("/").pop()!.replace(/\.md$/, ""), policy: splitPolicy(text) }));
      expect(documents.length, policySet).toBeGreaterThan(0);
      await asTenant(orgFor(policySet), async (db) => {
        for (const { documentId, policy } of documents) {
          const vectors = await testEmbedder.embed(policy.rules.map((r) => r.content));
          await replaceDocument(db, orgFor(policySet), documentId, policy, vectors, testEmbedder.model, "eval");
        }
      });
    }

    // Ask each question as its company, through the tool's own query.
    const scored = [];
    for (const q of set.questions) {
      const [vector] = await testEmbedder.embed([q.question]);
      const hits = await forTenant({ orgId: orgFor(q.set) }, (db) => nearestPassages(db, orgFor(q.set), vector!, testEmbedder.model, 3));
      scored.push(score(q, hits, threshold));
    }
    const summary = summarize(scored, set.pass_mark);
    const failed = scored.filter((s) => !s.passed).map((s) => `${s.question.id}: ${s.question.question} (best ${s.topRule} at ${s.top})`);

    expect(summary.foundInTopThree, `found in the top three; missed: ${failed.join("; ")}`).toBeGreaterThanOrEqual(set.pass_mark.found_in_top_three);
    expect(summary.abstainedWhenItShould, `abstained when it should; missed: ${failed.join("; ")}`).toBeGreaterThanOrEqual(set.pass_mark.abstained_when_it_should);
  }, SLOW);

  it("has the shape the eval expects: six questions per company, five answerable and one off-topic", () => {
    for (const policySet of ["company-a", "company-b"]) {
      const questions = set.questions.filter((q) => q.set === policySet);
      expect(questions).toHaveLength(6);
      expect(questions.filter((q) => q.expect === "abstain")).toHaveLength(1);
      // Every expected rule really exists in that company's policies.
      for (const q of questions) {
        if (q.expect === "abstain") continue;
        const { document, line } = q.expect;
        const text = files[`../policies/${policySet}/${document}.md`];
        expect(text, `${q.id}: ${document}.md`).toBeDefined();
        expect(splitPolicy(text!).rules.some((r) => r.line === line), `${q.id}: ${document} rule ${line}`).toBe(true);
      }
    }
  });
});
