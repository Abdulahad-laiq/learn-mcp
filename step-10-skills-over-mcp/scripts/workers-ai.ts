// bge-m3 on Workers AI, called from YOUR MACHINE (the embed and eval
// scripts), through Cloudflare's REST API. The Worker itself uses its AI
// binding instead (src/embeddings/index.ts) and holds no token.
//
// The token and account come from .dev.vars (git-ignored), under names
// Wrangler doesn't read: WORKERS_AI_API_TOKEN and WORKERS_AI_ACCOUNT_ID.
// Wrangler picks up a CLOUDFLARE_API_TOKEN it finds in the environment or a
// .env file and uses it for deploys too, so a narrow Workers AI token stored
// under that name would quietly become your deploy credential.
//
// EMBEDDINGS=test selects the test embedder instead, with no network at all.

import { testEmbedder } from "../src/embeddings/test-embedder.ts";
import { BGE_M3, checkVectors, EmbeddingError, type Embedder } from "../src/embeddings/vectors.ts";

const BATCH = 50;

export function restEmbedder(accountId: string, token: string): Embedder {
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${BGE_M3}`;
  return {
    model: BGE_M3,
    async embed(texts) {
      const vectors: number[][] = [];
      for (let i = 0; i < texts.length; i += BATCH) {
        const batch = texts.slice(i, i + BATCH);
        const response = await fetch(url, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ text: batch }),
        });
        const body = (await response.json().catch(() => ({}))) as { success?: boolean; errors?: { message?: string }[]; result?: { data?: unknown } };
        if (!response.ok || !body.success) {
          // Cloudflare's own error text (never the token).
          const why = body.errors?.map((e) => e.message).join("; ") || `HTTP ${response.status}`;
          throw new EmbeddingError(`Workers AI refused the request: ${why}. Check WORKERS_AI_API_TOKEN and WORKERS_AI_ACCOUNT_ID in .dev.vars.`);
        }
        vectors.push(...checkVectors(body.result?.data, batch.length, BGE_M3));
      }
      return vectors;
    },
  };
}

/** The test embedder with EMBEDDINGS=test, otherwise bge-m3 with the token from .dev.vars. */
export function scriptEmbedder(): Embedder {
  if (process.env.EMBEDDINGS === "test") return testEmbedder;
  const token = process.env.WORKERS_AI_API_TOKEN?.trim();
  const account = process.env.WORKERS_AI_ACCOUNT_ID?.trim();
  if (!token || !account) {
    throw new EmbeddingError(
      "Set WORKERS_AI_API_TOKEN and WORKERS_AI_ACCOUNT_ID in .dev.vars (see .dev.vars.example), or EMBEDDINGS=test to use the test embedder.",
    );
  }
  return restEmbedder(account, token);
}
