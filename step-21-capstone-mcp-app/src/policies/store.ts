import type { Client } from "pg";
import { toPgVector } from "../embeddings/vectors.ts";
import type { SplitPolicy } from "./split.ts";

// Writing a company's policy documents and product embeddings. The caller
// passes a connection that is already inside that company's transaction
// (forTenant() in the Worker; the embed script sets the company the same
// way), so row-level security keeps every statement to that one company.
// Shared by scripts/embed.ts and the add_supplier_document tool.

/**
 * Replaces one document as a whole: the document row (its version goes up)
 * and ALL its passages, so the stored rules and their numbers always match
 * one version of the document. Embed first, then call this: no network call
 * happens while the transaction is open.
 */
export async function replaceDocument(
  db: Client,
  orgId: string,
  documentId: string,
  policy: SplitPolicy,
  vectors: number[][],
  model: string,
  updatedBy: string,
): Promise<{ version: number; passages: number }> {
  if (vectors.length !== policy.rules.length) throw new Error("replaceDocument needs one vector per rule");
  const { rows } = await db.query<{ version: number }>(
    `INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id, document_id)
       DO UPDATE SET title = EXCLUDED.title, version = policy_documents.version + 1, updated_at = now(), updated_by = EXCLUDED.updated_by
     RETURNING version`,
    [orgId, documentId, policy.title, updatedBy],
  );
  await db.query("DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2", [orgId, documentId]);
  for (const [i, rule] of policy.rules.entries()) {
    await db.query(
      `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
       VALUES ($1, $2, $3, $4, $5::vector, $6)`,
      [orgId, documentId, rule.line, rule.content, toPgVector(vectors[i]!), model],
    );
  }
  return { version: rows[0]!.version, passages: policy.rules.length };
}

/** The company's products that have a description, for embedding. */
export async function describedProducts(db: Client, orgId: string): Promise<{ product_id: number; description: string }[]> {
  const { rows } = await db.query<{ product_id: number; description: string }>(
    "SELECT product_id, description FROM products WHERE org_id = $1 AND description IS NOT NULL ORDER BY product_id",
    [orgId],
  );
  return rows;
}

/** Stores each product's description embedding, with the model that made it. */
export async function saveProductEmbeddings(db: Client, orgId: string, products: { product_id: number }[], vectors: number[][], model: string): Promise<void> {
  for (const [i, p] of products.entries()) {
    await db.query(
      "UPDATE products SET description_embedding = $3::vector, description_embedding_model = $4 WHERE org_id = $1 AND product_id = $2",
      [orgId, p.product_id, toPgVector(vectors[i]!), model],
    );
  }
}
