import { testEmbedder } from "./test-embedder.ts";
import { BGE_M3, checkVectors, EmbeddingError, type Embedder } from "./vectors.ts";
import { withSpan } from "../observability/trace";

export { EMBEDDING_DIMENSIONS, EmbeddingError, toPgVector, type Embedder } from "./vectors.ts";
export { TEST_EMBEDDING_MODEL } from "./test-embedder.ts";

/** bge-m3 accepts up to 100 texts per call; we send fewer, in batches. */
const BATCH = 50;

/**
 * The real model, bge-m3, through the Worker's AI binding (cloudflare.config.ts).
 * The binding carries the account and the permission, so the Worker holds
 * no API token.
 */
export function workersAiEmbedder(ai: Ai): Embedder {
  return {
    model: BGE_M3,
    async embed(texts) {
      const vectors: number[][] = [];
      for (let i = 0; i < texts.length; i += BATCH) {
        const batch = texts.slice(i, i + BATCH);
        // Instruction 7: a span per Workers AI call, so a slow search shows
        // whether the time went to the model or to Neon. Only counts, no text.
        const result = (await withSpan("ai.embed", { model: BGE_M3, texts: batch.length }, () => ai.run(BGE_M3, { text: batch }))) as { data?: unknown };
        vectors.push(...checkVectors(result?.data, batch.length, BGE_M3));
      }
      return vectors;
    },
  };
}

/**
 * The embedder for this Worker: bge-m3, unless EMBEDDINGS is "test", which
 * selects the test embedder (vitest.config.ts sets it, so tests and CI need
 * no network). Set nowhere else: a deployed server always uses the real model.
 */
export function embedderFor(env: { AI?: Ai; EMBEDDINGS?: string }): Embedder {
  if (env.EMBEDDINGS === "test") return testEmbedder;
  if (!env.AI) throw new EmbeddingError("The AI binding is missing from cloudflare.config.ts, so nothing can be embedded.");
  return workersAiEmbedder(env.AI);
}
