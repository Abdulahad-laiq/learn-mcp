import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db";
import { testEmbedder } from "../src/embeddings/test-embedder";
import { splitPolicy } from "../src/policies/split";
import { describedProducts, replaceDocument, saveProductEmbeddings } from "../src/policies/store";
import { signUpAndConnect, type TestUser } from "./auth";
import { callConfirmed, callTool, rpc, SLOW, useToken } from "./mcp";
import { withOwnerDb } from "./owner-db";
import { orgIdOf } from "./tenancy/companies";

// search_sales_policy and find_products, called through /mcp like Claude or
// ChatGPT would, with the test embedder (vitest.config.ts sets EMBEDDINGS=test).
//
//   Ayesha's company: the company-a policies (new customers up to 15% off)
//   Bilal's company:  the company-b policies (new customers up to 10% off)
//   Sara's company:   no policies loaded at all
// The cross-company proof is in test/tenancy/cross-tenant.test.ts.

const POLICY_FILES = import.meta.glob("../policies/*/*.md", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

/** Loads policies/<set>/*.md for a company, the way npm run embed does, with the test embedder. */
async function loadPolicies(orgId: string, set: string): Promise<void> {
  for (const [file, text] of Object.entries(POLICY_FILES)) {
    const match = new RegExp(`/policies/${set}/([a-z0-9-]+)\\.md$`).exec(file);
    if (!match) continue;
    const policy = splitPolicy(text);
    const vectors = await testEmbedder.embed(policy.rules.map((r) => r.content));
    await forTenant({ orgId }, (db) => replaceDocument(db, orgId, match[1]!, policy, vectors, testEmbedder.model, "test"));
  }
}

async function embedProducts(orgId: string): Promise<void> {
  const products = await forTenant({ orgId }, (db) => describedProducts(db, orgId));
  const vectors = await testEmbedder.embed(products.map((p) => p.description));
  await forTenant({ orgId }, (db) => saveProductEmbeddings(db, orgId, products, vectors, testEmbedder.model));
}

interface Passage {
  document_id: string;
  line: number;
  content: string;
  similarity: number;
  citation: string;
}

async function search(question: string) {
  const reply = await callTool("search_sales_policy", { question });
  expect(reply.result.isError, JSON.stringify(reply.result.content)).toBeFalsy();
  return reply.result.structuredContent as { abstained: boolean; passages: Passage[]; threshold: number; message?: string };
}

let ayesha: TestUser;
let bilal: TestUser;
let sara: TestUser;

beforeAll(async () => {
  [ayesha, bilal, sara] = await Promise.all([signUpAndConnect("Ayesha"), signUpAndConnect("Bilal"), signUpAndConnect("Sara")]);
  await loadPolicies(orgIdOf(ayesha), "company-a");
  await loadPolicies(orgIdOf(bilal), "company-b");
  await withOwnerDb((db) => db.query("SELECT staging.copy_demo_sales($1)", [orgIdOf(ayesha)]));
  await embedProducts(orgIdOf(ayesha));
}, SLOW);

describe("the tool list", () => {
  it("offers both search tools, read-only, with no company or user input", async () => {
    useToken(ayesha.token);
    const { result } = await rpc<{ tools: { name: string; description: string; annotations?: { readOnlyHint?: boolean }; inputSchema: { properties?: object } }[] }>("tools/list");
    for (const name of ["search_sales_policy", "find_products"]) {
      const tool = result.tools.find((t) => t.name === name)!;
      expect(tool.annotations?.readOnlyHint, name).toBe(true);
      expect(Object.keys(tool.inputSchema.properties ?? {}).join(","), name).not.toMatch(/org|company|user|tenant/i);
      expect(tool.description, name).toMatch(/cite|name the product/i);
    }
  });
});

describe("search_sales_policy", () => {
  it("finds the rule for a question in the user's own words, and cites it", async () => {
    useToken(ayesha.token);
    const result = await search("Can I knock 20% off for a first-time buyer?");
    expect(result.abstained).toBe(false);
    expect(result.passages.length).toBeGreaterThanOrEqual(1);
    expect(result.passages.length).toBeLessThanOrEqual(3);
    expect(result.passages[0]).toMatchObject({ document_id: "discounts", line: 1, citation: "Discounts, rule 1" });
    expect(result.passages[0]!.content).toContain("15%");
    // Closest first, and every one above the threshold.
    const sims = result.passages.map((p) => p.similarity);
    expect(sims).toEqual([...sims].sort((a, b) => b - a));
    for (const s of sims) expect(s).toBeGreaterThanOrEqual(result.threshold);
  }, SLOW);

  it("gives each company its own rule for the same question", async () => {
    useToken(bilal.token);
    const result = await search("Can I knock 20% off for a first-time buyer?");
    expect(result.passages[0]).toMatchObject({ document_id: "discounts", line: 1 });
    expect(result.passages[0]!.content).toContain("10%");
    expect(JSON.stringify(result)).not.toContain("15%");
  }, SLOW);

  it("abstains when the policies don't answer the question, returning no passage at all", async () => {
    useToken(ayesha.token);
    const result = await search("What is the capital of France?");
    expect(result).toMatchObject({ abstained: true, passages: [] });
    expect(result.message).toMatch(/policies don't cover it/);
  }, SLOW);

  it("says so plainly when the company has no policies loaded", async () => {
    useToken(sara.token);
    const reply = await callTool("search_sales_policy", { question: "Can I give a discount?" });
    expect(reply.result.isError).toBe(true);
    expect(JSON.stringify(reply.result.content)).toMatch(/no sales policies loaded/);
  }, SLOW);

  it("refuses to compare with passages another model made, and says how to fix it", async () => {
    const org = orgIdOf(sara);
    const policy = splitPolicy("# Returns\n1. Unopened goods within 14 days.");
    const vectors = await testEmbedder.embed(policy.rules.map((r) => r.content));
    await forTenant({ orgId: org }, (db) => replaceDocument(db, org, "returns", policy, vectors, "some-older-model", "test"));
    useToken(sara.token);
    const reply = await callTool("search_sales_policy", { question: "Can a customer return goods?" });
    expect(reply.result.isError).toBe(true);
    expect(JSON.stringify(reply.result.content)).toMatch(/different model.*npm run embed/);
  }, SLOW);

  it("refuses a question that is too short or too long, saying how to fix it", async () => {
    useToken(ayesha.token);
    for (const question of ["", "ab", "x".repeat(501)]) {
      const reply = await callTool("search_sales_policy", { question });
      expect(Boolean(reply.result?.isError) || Boolean((reply as { error?: unknown }).error), question.slice(0, 10)).toBe(true);
    }
  }, SLOW);
});

describe("find_products", () => {
  it("finds a product by what it is for, not its name", async () => {
    useToken(ayesha.token);
    const reply = await callTool("find_products", { description: "something to wash plates" });
    expect(reply.result.isError).toBeFalsy();
    const result = reply.result.structuredContent as { abstained: boolean; products: { name: string; similarity: number }[] };
    expect(result.abstained).toBe(false);
    expect(result.products[0]!.name).toBe("Dishwashing Liquid 750ml");
  }, SLOW);

  it("abstains when nothing in the catalog fits", async () => {
    useToken(ayesha.token);
    const reply = await callTool("find_products", { description: "a laptop with plenty of RAM" });
    expect(reply.result.structuredContent).toMatchObject({ abstained: true, products: [] });
  }, SLOW);

  it("points to npm run embed when the company's products haven't been embedded", async () => {
    useToken(bilal.token);
    const reply = await callTool("find_products", { description: "something to wash plates" });
    expect(reply.result.isError).toBe(true);
    expect(JSON.stringify(reply.result.content)).toMatch(/npm run embed/);
  }, SLOW);
});

describe("add_policy_document", () => {
  it("lets an owner add a document, finds its rules, and replaces the whole document on a second call", async () => {
    useToken(ayesha.token);
    const first = await callConfirmed("add_policy_document", {
      document_id: "warranty",
      text: "# Warranty\n\n1. Electrical goods carry a 12 month warranty from delivery.\n2. Warranty claims need the original invoice.",
    });
    expect(first.result.isError, JSON.stringify(first.result.content)).toBeFalsy();
    expect(first.result.structuredContent).toEqual({ document_id: "warranty", title: "Warranty", version: 1, passages: 2 });
    expect((await search("How long is the warranty on electrical goods?")).passages[0]).toMatchObject({ document_id: "warranty", line: 1 });

    const second = await callConfirmed("add_policy_document", { document_id: "warranty", text: "# Warranty\n1. Warranty claims are handled by the supplier." });
    expect(second.result.structuredContent).toMatchObject({ version: 2, passages: 1 });
    // The old rules are gone: only the new version's one rule is stored.
    const rows = await forTenant({ orgId: orgIdOf(ayesha) }, async (db) =>
      (await db.query("SELECT line, content FROM policy_passages WHERE org_id = $1 AND document_id = 'warranty'", [orgIdOf(ayesha)])).rows,
    );
    expect(rows).toEqual([{ line: 1, content: "Warranty claims are handled by the supplier." }]);
  }, SLOW);

  it("refuses a member with a clear 403, and stores nothing", async () => {
    const mina = await signUpAndConnect("Mina");
    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?").bind(mina.userId, orgIdOf(mina)).run();
    useToken(mina.token);
    const reply = await callConfirmed("add_policy_document", { document_id: "returns", text: "# Returns\n1. Anything goes." });
    expect(reply.result.isError).toBe(true);
    expect(JSON.stringify(reply.result.content)).toMatch(/Forbidden \(403\).*your role in this company is member/);
    const stored = await forTenant({ orgId: orgIdOf(mina) }, async (db) => (await db.query("SELECT count(*)::int AS n FROM policy_documents WHERE org_id = $1", [orgIdOf(mina)])).rows[0].n);
    expect(stored).toBe(0);
  }, SLOW);

  it("refuses a document that is too large or badly formatted, says what to fix, and changes nothing", async () => {
    useToken(bilal.token);
    const tooLong = await callConfirmed("add_policy_document", { document_id: "big", text: `# Big\n1. ${"x".repeat(20_001)}` });
    expect(JSON.stringify(tooLong)).toMatch(/too large: the limit is 20000 characters/);
    const tooMany = await callConfirmed("add_policy_document", { document_id: "big", text: `# Big\n${Array.from({ length: 51 }, (_, i) => `${i + 1}. Rule ${i + 1}.`).join("\n")}` });
    expect(tooMany.result.isError).toBe(true);
    expect(JSON.stringify(tooMany.result.content)).toMatch(/51 rules; the limit is 50.*Nothing was changed/);
    const gap = await callConfirmed("add_policy_document", { document_id: "discounts", text: "# Discounts\n1. One.\n3. Three." });
    expect(JSON.stringify(gap.result.content)).toMatch(/Number the rules 1, 2, 3/);
    // Bilal's discounts document is still the company-b one, untouched.
    expect((await search("Can I knock 20% off for a first-time buyer?")).passages[0]!.content).toContain("10%");
  }, SLOW);
});
