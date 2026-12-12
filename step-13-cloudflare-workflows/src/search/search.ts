import type { Client } from "pg";
// Explicit .ts paths: the eval script runs this file in Node too.
import { TEST_EMBEDDING_MODEL } from "../embeddings/test-embedder.ts";
import { BGE_M3, toPgVector } from "../embeddings/vectors.ts";

// Search by meaning: the queries. Like the other query modules, these take a
// connection from their caller, which is always inside forTenant(): the
// company is set for the transaction and row-level security hides every
// other company's rows. Each query ALSO says `WHERE org_id = $1`, a second
// lock, so a mistake in one of the two still leaves the other.
//
// Similarity is 1 - cosine distance: 1 means the same meaning, 0 unrelated.
// The ORDER BY is on the distance itself (`embedding <=> $2`), the form a
// vector index can use later (lesson 19.13), never on the similarity.

/**
 * The lowest similarity a result may have, per model and per kind of search.
 * Below it the tool abstains: the nearest passage isn't necessarily a right
 * one. Each model spreads its scores differently, so each gets its own
 * number. The test embedder uses 0.3, like the book's stand-in model.
 *
 * bge-m3 for policies: 0.55, tuned with the question set (npm run
 * eval:retrieval, 2026-12-10). The book's starting point, 0.5, let "How do I
 * reset my email password?" through at 0.531; every rule the set expects
 * scored at least 0.562. 0.55 sits between the two. The gap is narrow, so
 * re-run the eval after changing the policies or the model.
 *
 * Products need a higher bar with bge-m3: their one-sentence descriptions
 * all sit close together (checked on the dev branch, 2026-12-10: "something
 * to wash plates" found the dish liquid at 0.64, but "a laptop with plenty of
 * RAM" still reached the biscuits at 0.56, and "keeping vaccines cold" the
 * mango juice at 0.52). 0.6 keeps the right answers and abstains on those.
 */
export const THRESHOLDS: Record<string, { policy: number; product: number }> = {
  [BGE_M3]: { policy: 0.55, product: 0.6 },
  [TEST_EMBEDDING_MODEL]: { policy: 0.3, product: 0.3 },
};

export function thresholdsFor(model: string): { policy: number; product: number } {
  const t = THRESHOLDS[model];
  if (!t) throw new Error(`No search threshold is set for the model ${model}`);
  return t;
}

export interface PassageHit {
  document_id: string;
  document_title: string;
  line: number;
  content: string;
  similarity: number;
}

export interface ProductHit {
  name: string;
  category: string;
  list_price: number;
  description: string;
  similarity: number;
}

/** What the company has stored for this kind of search: rows made by our model, and by any other. */
export interface Coverage {
  sameModel: number;
  otherModel: number;
}

/**
 * With the HNSW index (migration 0011), the graph walk returns the nearest
 * vectors of ALL companies in the database, and the org_id filter runs after
 * it. With many companies, the first batch may hold none of the caller's
 * rows, and the search would return too few. Iterative scan (pgvector 0.8)
 * keeps walking until LIMIT rows pass the filter; strict_order keeps them in
 * exact distance order. SET LOCAL: only for this transaction, which is the
 * company's own (forTenant), so it never leaks into another request.
 */
async function filteredIndexScan(db: Client): Promise<void> {
  await db.query("SET LOCAL hnsw.iterative_scan = strict_order");
}

/** The `limit` passages nearest the question vector, for this company, made by this model. */
export async function nearestPassages(db: Client, orgId: string, vector: number[], model: string, limit: number): Promise<PassageHit[]> {
  await filteredIndexScan(db);
  const { rows } = await db.query<PassageHit>(
    `SELECT p.document_id, d.title AS document_title, p.line, p.content,
            round((1 - (p.embedding <=> $2::vector))::numeric, 3)::float8 AS similarity
       FROM policy_passages p
       JOIN policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
      WHERE p.org_id = $1 AND p.embedding_model = $3
      ORDER BY p.embedding <=> $2::vector
      LIMIT $4`,
    [orgId, toPgVector(vector), model, limit],
  );
  return rows;
}

export async function passageCoverage(db: Client, orgId: string, model: string): Promise<Coverage> {
  const { rows } = await db.query<Coverage>(
    `SELECT count(*) FILTER (WHERE embedding_model = $2)::int AS "sameModel",
            count(*) FILTER (WHERE embedding_model <> $2)::int AS "otherModel"
       FROM policy_passages WHERE org_id = $1`,
    [orgId, model],
  );
  return rows[0]!;
}

/** The `limit` products whose descriptions are nearest the request, for this company. */
export async function nearestProducts(db: Client, orgId: string, vector: number[], model: string, limit: number): Promise<ProductHit[]> {
  await filteredIndexScan(db);
  const { rows } = await db.query<ProductHit>(
    `SELECT p.name, c.name AS category, p.list_price::float8 AS list_price, p.description,
            round((1 - (p.description_embedding <=> $2::vector))::numeric, 3)::float8 AS similarity
       FROM products p
       JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE p.org_id = $1 AND p.description_embedding_model = $3
      ORDER BY p.description_embedding <=> $2::vector
      LIMIT $4`,
    [orgId, toPgVector(vector), model, limit],
  );
  return rows;
}

export async function productCoverage(db: Client, orgId: string, model: string): Promise<Coverage> {
  const { rows } = await db.query<Coverage>(
    `SELECT count(*) FILTER (WHERE description_embedding_model = $2)::int AS "sameModel",
            count(*) FILTER (WHERE description_embedding_model <> $2)::int AS "otherModel"
       FROM products WHERE org_id = $1`,
    [orgId, model],
  );
  return rows[0]!;
}
