import { safeErrorSummary } from "../safe-error";
import type { Embedder } from "../embeddings";
import { toolError, type ToolError } from "./errors";

// Recoverable errors for the search tools' embedding step.

/** Embeds the user's text, or returns a recoverable error if the model can't be reached. */
export async function embedQuestion(embedder: Embedder, text: string, tool: string): Promise<{ vector: number[] } | ToolError> {
  try {
    const [vector] = await embedder.embed([text]);
    return { vector: vector! };
  } catch (error) {
    // The error's kind only: the text the user typed stays out of the logs.
    console.error(`${tool}: embedding failed: ${safeErrorSummary(error)}`);
    return toolError(`The search model could not be reached just now, so ${tool} did not finish. It only reads, so it is safe to try again.`);
  }
}

/**
 * The company's rows were embedded by a different model than the server uses
 * now. Comparing across models gives nonsense, so the search refuses and
 * says how to fix it.
 */
export function staleEmbeddingsError(what: "supplier terms" | "product descriptions", model: string): ToolError {
  return toolError(
    `This company's ${what} were embedded with a different model than the search uses now (${model}), so they can't be ` +
      "compared. Tell the user the search needs updating; an admin must run npm run embed again. Retrying won't help.",
  );
}
