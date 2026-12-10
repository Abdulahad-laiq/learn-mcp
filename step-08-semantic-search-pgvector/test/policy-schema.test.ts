import { describe, expect, it } from "vitest";
import { forTenant } from "../src/db";
import { testEmbedder } from "../src/embeddings/test-embedder";
import { splitPolicy } from "../src/policies/split";
import { replaceDocument } from "../src/policies/store";
import { asTenant, withOwnerDb } from "./owner-db";

// Migration 0010: pgvector, the policy tables and product descriptions,
// checked against the run's own migrated Postgres. Row-level security on the
// new tables is covered by the data matrix (test/matrix.ts lists them).

const DEMO = "org_demo_stockroom";

/** A vector literal of `n` numbers, such as '[0.01,0.01,...]'. */
const vector = (n: number) => `[${Array.from({ length: n }, () => "0.01").join(",")}]`;

/** Runs SQL as a company through the connector role and returns Postgres's error code, or "ok". */
async function codeOf(org: string, sql: string, params: unknown[]): Promise<string> {
  try {
    await forTenant({ orgId: org }, (db) => db.query(sql, params));
    return "ok";
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
}

describe("pgvector and the policy tables", () => {
  it("has the vector extension, and 1,024-number embedding columns to match bge-m3", async () => {
    const columns = await withOwnerDb(async (db) => {
      const ext = (await db.query("SELECT count(*)::int AS n FROM pg_extension WHERE extname = 'vector'")).rows[0].n;
      const cols = (
        await db.query(`
          SELECT c.relname || '.' || a.attname AS col, format_type(a.atttypid, a.atttypmod) AS type
          FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
          WHERE c.relname IN ('policy_passages', 'products') AND a.attname IN ('embedding', 'description_embedding')
          ORDER BY 1`)
      ).rows;
      return { ext, cols };
    });
    expect(columns.ext).toBe(1);
    expect(columns.cols).toEqual([
      { col: "policy_passages.embedding", type: "vector(1024)" },
      { col: "products.description_embedding", type: "vector(1024)" },
    ]);
  });

  it("refuses an embedding of the wrong length, so a mismatched model fails loudly instead of searching nonsense", async () => {
    const org = `org_vec_${crypto.randomUUID()}`;
    await forTenant({ orgId: org }, (db) =>
      db.query("INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, 'discounts', 'Discounts', 'test')", [org]),
    );
    const insert = "INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model) VALUES ($1, 'discounts', $2, 'A rule.', $3::vector, 'test')";
    // 22000 = data_exception: "expected 1024 dimensions, not 768".
    expect(await codeOf(org, insert, [org, 1, vector(768)])).toBe("22000");
    expect(await codeOf(org, insert, [org, 1, vector(1024)])).toBe("ok");
  });

  it("keeps a passage inside its own company's document (the company is part of the foreign key)", async () => {
    const a = `org_vec_${crypto.randomUUID()}`;
    const b = `org_vec_${crypto.randomUUID()}`;
    await asTenant(b, (db) => db.query("INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, 'returns', 'Returns', 'test')", [b]));
    // Company A has no 'returns' document, so it can't hang a passage on B's.
    // 23503 = foreign key violation.
    const code = await codeOf(
      a,
      "INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model) VALUES ($1, 'returns', 1, 'A rule.', $2::vector, 'test')",
      [a, vector(1024)],
    );
    expect(code).toBe("23503");
  });
});

describe("replaceDocument, as the connector role", () => {
  it("stores one passage per rule with its embedding, and a second load replaces the whole document", async () => {
    const org = `org_vec_${crypto.randomUUID()}`;
    const load = async (markdown: string) => {
      const policy = splitPolicy(markdown);
      const vectors = await testEmbedder.embed(policy.rules.map((r) => r.content));
      return forTenant({ orgId: org }, (db) => replaceDocument(db, org, "returns", policy, vectors, testEmbedder.model, "test"));
    };
    expect(await load("# Returns\n1. Unopened goods within 14 days.\n2. Opened goods only if damaged.\n3. Keep the invoice.")).toEqual({ version: 1, passages: 3 });
    expect(await load("# Returns\n1. Unopened goods within 7 days.\n2. Opened goods never.")).toEqual({ version: 2, passages: 2 });
    const rows = await forTenant({ orgId: org }, async (db) =>
      (await db.query("SELECT line, content, embedding_model, vector_dims(embedding) AS dims FROM policy_passages WHERE org_id = $1 ORDER BY line", [org])).rows,
    );
    expect(rows).toEqual([
      { line: 1, content: "Unopened goods within 7 days.", embedding_model: "test-lexicon-v1", dims: 1024 },
      { line: 2, content: "Opened goods never.", embedding_model: "test-lexicon-v1", dims: 1024 },
    ]);
  });
});

describe("product descriptions", () => {
  it("gives every sample product one plain sentence, and no embedding until npm run embed makes one", async () => {
    const rows = await forTenant({ orgId: DEMO }, async (db) =>
      (await db.query("SELECT name, description, description_embedding IS NULL AS no_embedding FROM products WHERE org_id = $1 ORDER BY name", [DEMO])).rows,
    );
    expect(rows).toHaveLength(13);
    for (const row of rows) {
      expect(row.description, row.name).toMatch(/^[A-Z].{10,200}\.$/);
      expect(row.no_embedding, row.name).toBe(true);
    }
  });

  it("are copied to a new company with the demo sales", async () => {
    const org = `org_desc_${crypto.randomUUID()}`;
    await withOwnerDb((db) => db.query("SELECT staging.copy_demo_sales($1)", [org]));
    const described = await forTenant({ orgId: org }, async (db) =>
      (await db.query("SELECT count(*) FILTER (WHERE description IS NOT NULL)::int AS n, count(*)::int AS total FROM products WHERE org_id = $1", [org])).rows[0],
    );
    expect(described).toEqual({ n: 13, total: 13 });
  });
});
