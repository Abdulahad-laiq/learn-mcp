// What every embedder must hand back, and the check that it did.
//
// Plain TypeScript with no Worker or Node imports, so the Worker (src/) and
// the scripts on your machine (scripts/embed.ts) share exactly the same rules.

/**
 * bge-m3 returns 1,024 numbers per text, and the vector(1024) columns in
 * migration 0010 accept nothing else. One constant, so the model, the check
 * and the test embedder can't drift apart.
 */
export const EMBEDDING_DIMENSIONS = 1024;

/** The Workers AI model the server uses for every passage and every question. */
export const BGE_M3 = "@cf/baai/bge-m3";

/**
 * Turns texts into vectors, one per text, in the same order.
 *
 * `model` is stored next to every embedding (embedding_model in migration
 * 0010), and a search only compares rows made by the model it is using:
 * vectors from two different models are not comparable, even when they have
 * the same length.
 */
export interface Embedder {
  readonly model: string;
  embed(texts: string[]): Promise<number[][]>;
}

/** An embedder gave back something that isn't one 1,024-number vector per text. */
export class EmbeddingError extends Error {
  override name = "EmbeddingError";
}

/**
 * Fails loudly unless there is exactly one vector per text and every vector
 * has 1,024 finite numbers. A wrong-sized or broken vector stored quietly
 * would make every later search return nonsense with no error anywhere, so
 * this stops it at the door, before anything reaches the database.
 */
export function checkVectors(vectors: unknown, expectedCount: number, model: string): number[][] {
  if (!Array.isArray(vectors)) {
    throw new EmbeddingError(`${model} returned no list of vectors.`);
  }
  if (vectors.length !== expectedCount) {
    throw new EmbeddingError(`${model} returned ${vectors.length} vectors for ${expectedCount} texts.`);
  }
  vectors.forEach((vector: unknown, i) => {
    if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS) {
      const size = Array.isArray(vector) ? vector.length : typeof vector;
      throw new EmbeddingError(`${model} returned a vector of ${size} numbers for text ${i + 1}; expected ${EMBEDDING_DIMENSIONS}.`);
    }
    if (!vector.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new EmbeddingError(`${model} returned a vector with a value that is not a number, for text ${i + 1}.`);
    }
  });
  return vectors as number[][];
}

/**
 * pgvector's text form, '[0.1,0.2,...]', for a query parameter ($1::vector).
 * The numbers go in as a parameter, never into the SQL text.
 */
export function toPgVector(vector: number[]): string {
  return `[${vector.join(",")}]`;
}
