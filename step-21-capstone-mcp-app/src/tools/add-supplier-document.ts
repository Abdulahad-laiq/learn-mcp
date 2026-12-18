import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db";
import { embedderFor } from "../embeddings";
import { safeErrorSummary } from "../safe-error";
import { MAX_DOCUMENT_LENGTH, MAX_RULES, PolicyFormatError, splitPolicy } from "../policies/split";
import { replaceDocument } from "../policies/store";
import { getTenant, isAdmin } from "../tenant";
import { forbidden, toolError, withStorageErrors } from "./errors";
import { checkWriteLimit } from "./rate-limit";
import { ConfirmationTokenField, confirmFirst } from "../security/confirm";

const AddSupplierDocumentInput = z.object({
  document_id: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, { error: "use lowercase letters, digits and hyphens, such as discounts or credit-terms." })
    .describe("A short name for the document, used in citations, such as discounts. Reusing a name REPLACES that document."),
  text: z
    .string()
    .min(1)
    .max(MAX_DOCUMENT_LENGTH, { error: `the document is too large: the limit is ${MAX_DOCUMENT_LENGTH} characters. Split it into smaller documents.` })
    .describe(`The whole document as markdown: a "# Title" line, then one numbered rule per line ("1. ...", "2. ..."), at most ${MAX_RULES} rules.`),
  confirmation_token: ConfirmationTokenField,
});

const AddSupplierDocumentOutput = z.object({
  document_id: z.string(),
  title: z.string(),
  version: z.number().describe("1 for a new document; higher when it replaced an earlier version."),
  passages: z.number().describe("How many rules were stored, one passage each."),
});

export function registerAddSupplierDocument(server: McpServer): void {
  server.registerTool(
    "add_supplier_document",
    {
      title: "Add or replace a supplier terms document",
      description:
        "Add a supplier terms document (a supplier's returns, payment, delivery or damaged-goods rules) to the user's company, or replace one: the whole document is stored as one numbered " +
        "rule per passage, so search_supplier_terms can find and cite each rule. Reusing a document_id replaces every rule of " +
        "the previous version. Only company admins and owners may use it; for anyone else it returns a permission error, so " +
        "don't retry. Show the user the title and rules, and confirm, before calling.",
      inputSchema: AddSupplierDocumentInput,
      outputSchema: AddSupplierDocumentOutput,
      // Destructive: it replaces the previous version's rules. Not idempotent:
      // each call adds a new version, even with the same text.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async (args, ctx) => {
      const { document_id, text } = args;
      const caller = getTenant(ctx);
      // The role read from the membership table on this request.
      if (!isAdmin(caller)) return forbidden("add_supplier_document", caller.role);
      // Step 16: a document with this id is replaced for the whole company, so
      // the person confirms by typing the id.
      const confirm = await confirmFirst(ctx, {
        tool: "add_supplier_document",
        args,
        summary: `Store the supplier terms document "${document_id}" for your company. If a document "${document_id}" already exists, every one of its rules is replaced, and search_supplier_terms cites the new rules from now on.`,
        word: document_id,
      });
      if (confirm) return confirm;
      // Step 11: the per-user write limit (src/tools/rate-limit.ts).
      const limited = await checkWriteLimit(caller, "add_supplier_document");
      if (limited) return limited;

      let policy;
      try {
        policy = splitPolicy(text);
      } catch (error) {
        if (error instanceof PolicyFormatError) return toolError(`The document can't be stored: ${error.message} Nothing was changed.`);
        throw error;
      }

      // Embed every rule BEFORE opening the transaction: no connection waits
      // on the model, and if the model fails nothing is written.
      const embedder = embedderFor(env as unknown as { AI?: Ai; EMBEDDINGS?: string });
      let vectors: number[][];
      try {
        vectors = await embedder.embed(policy.rules.map((r) => r.content));
      } catch (error) {
        console.error(`add_supplier_document: embedding failed: ${safeErrorSummary(error)}`);
        return toolError("The search model could not be reached just now, so the document was not stored. Nothing was changed; it is safe to try again.");
      }

      return withStorageErrors("add_supplier_document", "Nothing was changed if it failed, so it is safe to try again.", async () => {
        // One transaction: the document row and all its passages are replaced
        // together, or not at all. Row-level security keeps it to this company.
        const { version, passages } = await forTenant(caller, (db) =>
          replaceDocument(db, caller.orgId, document_id, policy, vectors, embedder.model, caller.userId),
        );
        const action = version === 1 ? "Added" : `Replaced (now version ${version})`;
        return {
          content: [{ type: "text", text: `${action}: "${policy.title}" (${document_id}), ${passages} rule(s). search_supplier_terms can find them now.` }],
          structuredContent: { document_id, title: policy.title, version, passages },
        };
      });
    },
  );
}
