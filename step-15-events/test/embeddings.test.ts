import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { embedderFor, EMBEDDING_DIMENSIONS, EmbeddingError, TEST_EMBEDDING_MODEL, workersAiEmbedder } from "../src/embeddings";
import { concepts, testEmbedder } from "../src/embeddings/test-embedder";
import { checkVectors } from "../src/embeddings/vectors";
import { splitPolicy } from "../src/policies/split";

// The embed() helpers and the test embedder. No network: vitest.config.ts
// sets EMBEDDINGS=test and turns remote bindings off.

const cosine = (a: number[], b: number[]) => a.reduce((sum, x, i) => sum + x * b[i]!, 0); // vectors have length 1

/** A stand-in AI binding that returns whatever we tell it to. */
const fakeAi = (data: unknown) => ({ run: async () => ({ data }) }) as unknown as Ai;
const vectorOf = (n: number) => new Array<number>(n).fill(0.01);

describe("embedderFor", () => {
  it("uses the test embedder in tests, so no test reaches Workers AI", () => {
    expect(embedderFor(env as unknown as { EMBEDDINGS?: string }).model).toBe(TEST_EMBEDDING_MODEL);
  });

  it("uses bge-m3 through the AI binding otherwise", () => {
    expect(embedderFor({ AI: fakeAi([]) }).model).toBe("@cf/baai/bge-m3");
  });
});

describe("the bge-m3 embedder fails loudly unless every vector has 1,024 numbers", () => {
  it("accepts one 1,024-number vector per text", async () => {
    const vectors = await workersAiEmbedder(fakeAi([vectorOf(1024), vectorOf(1024)])).embed(["a", "b"]);
    expect(vectors.map((v) => v.length)).toEqual([1024, 1024]);
  });

  it("refuses a vector of the wrong size, too few vectors, or a value that is not a number", async () => {
    await expect(workersAiEmbedder(fakeAi([vectorOf(768)])).embed(["a"])).rejects.toThrow(/768 numbers.*expected 1024/);
    await expect(workersAiEmbedder(fakeAi([vectorOf(1024)])).embed(["a", "b"])).rejects.toThrow(/1 vectors for 2 texts/);
    await expect(workersAiEmbedder(fakeAi([[...vectorOf(1023), Number.NaN]])).embed(["a"])).rejects.toBeInstanceOf(EmbeddingError);
    expect(() => checkVectors(undefined, 1, "m")).toThrow(EmbeddingError);
  });
});

describe("the test embedder", () => {
  it("gives the same 1,024-number, length-1 vector for the same text, every time", async () => {
    const [a, b] = await testEmbedder.embed(["Can I give a new customer 15% off?", "Can I give a new customer 15% off?"]);
    expect(a).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(a).toEqual(b);
    expect(cosine(a!, a!)).toBeCloseTo(1, 10);
  });

  it("treats words with the same meaning as the same concept, and ignores amounts", () => {
    expect(concepts("Can I knock 20% off for a first-time buyer?")).toEqual(["knock", "discount", "new_customer", "customer"]);
    expect(concepts("refund")).toEqual(concepts("send it back"));
  });

  it("puts a question closer to the rule that answers it than to an unrelated rule", async () => {
    const [question, discountRule, creditRule] = await testEmbedder.embed([
      "How much off can I give a first-time buyer?",
      "A new customer's first order may get a discount of up to 15% off the list price.",
      "Overdue invoices are charged 2% interest per month.",
    ]);
    expect(cosine(question!, discountRule!)).toBeGreaterThan(cosine(question!, creditRule!));
  });
});

describe("splitPolicy: one passage per numbered rule", () => {
  it("reads the title and the rules, joining a wrapped line to its rule", () => {
    const policy = splitPolicy("# Returns\n\n1. Unopened goods within 14 days.\n2. Opened goods only if\n   damaged.\n");
    expect(policy).toEqual({
      title: "Returns",
      rules: [
        { line: 1, content: "Unopened goods within 14 days." },
        { line: 2, content: "Opened goods only if damaged." },
      ],
    });
  });

  it("refuses a document it can't cite correctly, and says what to fix", () => {
    expect(() => splitPolicy("1. No title.")).toThrow(/no title/);
    expect(() => splitPolicy("# Returns\nSome words.\n1. A rule.")).toThrow(/before rule 1/);
    expect(() => splitPolicy("# Title only")).toThrow(/no numbered rules/);
    expect(() => splitPolicy("# Gap\n1. One.\n3. Three.")).toThrow(/Number the rules 1, 2, 3/);
    expect(() => splitPolicy(`# Long\n1. ${"x".repeat(1001)}`)).toThrow(/limit is 1000/);
    expect(() => splitPolicy(`# Many\n${Array.from({ length: 51 }, (_, i) => `${i + 1}. Rule.`).join("\n")}`)).toThrow(/limit is 50/);
  });

  it("splits every sample policy in policies/ cleanly", () => {
    const files = import.meta.glob("../policies/*/*.md", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    expect(Object.keys(files)).toHaveLength(6);
    for (const [file, text] of Object.entries(files)) {
      const policy = splitPolicy(text);
      expect(policy.rules.length, file).toBeGreaterThanOrEqual(5);
    }
  });
});
