// Scoring the retrieval question set (book lesson 19.16). Plain TypeScript,
// shared by the measured run on your machine (scripts/eval-retrieval.ts,
// bge-m3) and the CI run (test/retrieval-eval.test.ts, the test embedder),
// so both judge a question the same way.
//
// Two numbers, as in the book:
//   found in the top three    an answerable question's expected rule is among
//                             the (at most three) rules the tool would return,
//                             so it is above the threshold too
//   abstained when it should  an off-topic question's best rule is below the
//                             threshold, so the tool returns nothing
// The build fails if either drops below the pass mark in evals/retrieval.json.

export type Expect = { document: string; line: number } | "abstain";

export interface EvalQuestion {
  id: string;
  set: string;
  question: string;
  expect: Expect;
}

export interface QuestionSet {
  pass_mark: { found_in_top_three: number; abstained_when_it_should: number };
  questions: EvalQuestion[];
  code_questions: { questions: EvalQuestion[] };
}

/** One rule a search returned, nearest first. */
export interface Hit {
  document_id: string;
  line: number;
  similarity: number;
  /** Hybrid only: the rule contains the question's words, so it counts even below the threshold. */
  matchedWords?: boolean;
}

export interface Scored {
  question: EvalQuestion;
  passed: boolean;
  /** 1 to 3 where the expected rule came back, or null. */
  rank: number | null;
  /** The best rule's similarity, whatever it was. */
  top: number | null;
  /** The best rule, as document:line. */
  topRule: string | null;
}

export const TOP = 3;

/**
 * Scores one question from the nearest rules (at least the top three,
 * nearest first) and the threshold, exactly as search_sales_policy decides:
 * it returns the top three that reach the threshold, or abstains.
 */
export function score(question: EvalQuestion, hits: Hit[], threshold: number): Scored {
  const returned = hits.slice(0, TOP).filter((h) => h.similarity >= threshold || h.matchedWords);
  const best = hits[0];
  const base = { question, top: best?.similarity ?? null, topRule: best ? `${best.document_id}:${best.line}` : null };
  if (question.expect === "abstain") return { ...base, passed: returned.length === 0, rank: null };
  const { document, line } = question.expect;
  const at = returned.findIndex((h) => h.document_id === document && h.line === line);
  return { ...base, passed: at >= 0, rank: at >= 0 ? at + 1 : null };
}

export interface Summary {
  foundInTopThree: number;
  answerable: number;
  abstainedWhenItShould: number;
  offTopic: number;
  passed: boolean;
}

export function summarize(scored: Scored[], passMark: QuestionSet["pass_mark"]): Summary {
  const answerable = scored.filter((s) => s.question.expect !== "abstain");
  const offTopic = scored.filter((s) => s.question.expect === "abstain");
  const foundInTopThree = answerable.filter((s) => s.passed).length;
  const abstainedWhenItShould = offTopic.filter((s) => s.passed).length;
  return {
    foundInTopThree,
    answerable: answerable.length,
    abstainedWhenItShould,
    offTopic: offTopic.length,
    passed: foundInTopThree >= passMark.found_in_top_three && abstainedWhenItShould >= passMark.abstained_when_it_should,
  };
}

/**
 * Reciprocal rank fusion (lesson 19.14): each list gives a rule 1 / (60 + place),
 * and the sums decide the merged order. Used only by the search-by-words
 * experiment. The fused list keeps each rule's similarity from the meaning
 * search, so the threshold still means the same thing; a rule the words
 * search found is marked, and counts even below the threshold, because it
 * literally contains what the user typed (such as a product code).
 */
export function fuse(byMeaning: Hit[], byWords: { document_id: string; line: number }[]): Hit[] {
  const key = (h: { document_id: string; line: number }) => `${h.document_id}:${h.line}`;
  const scores = new Map<string, number>();
  byMeaning.forEach((h, i) => scores.set(key(h), (scores.get(key(h)) ?? 0) + 1 / (60 + i + 1)));
  byWords.forEach((h, i) => scores.set(key(h), (scores.get(key(h)) ?? 0) + 1 / (60 + i + 1)));
  const similarity = new Map(byMeaning.map((h) => [key(h), h.similarity]));
  const words = new Set(byWords.map(key));
  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([k]) => {
      const [document_id, line] = k.split(":");
      return { document_id: document_id!, line: Number(line), similarity: similarity.get(k) ?? 0, matchedWords: words.has(k) };
    });
}
