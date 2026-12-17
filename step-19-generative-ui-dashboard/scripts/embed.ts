// Loads a company's sales policies, one passage per numbered rule, with their
// embeddings, and embeds that company's product descriptions.
//
//   npm run embed -- --org <organization id> --set company-a
//       the dev branch (OWNER_DATABASE_URL in .dev.vars), for npm run dev
//   npm run embed:production -- --org <organization id> --set company-a
//       the step-19 branch, the one the deployed Worker reads
//   npm run embed:production -- --org <id>
//       no --set: only (re-)embed the company's product descriptions
//
// --set names a folder in policies/ (company-a, company-b). Each .md file in
// it becomes one document, replaced as a whole if the company already has it.
//
// Where the rows go: the script reads the company's tier from the tenants
// table, the same way the Worker's router does. A dedicated company's rows go
// to ITS OWN database (the tenant project, same branch name), so this needs
// --branch (npm run embed:production, or --branch step-19-dev for the dev branch).
//
// The embeddings come from bge-m3 on Workers AI through the REST API, with
// WORKERS_AI_API_TOKEN and WORKERS_AI_ACCOUNT_ID from .dev.vars
// (scripts/workers-ai.ts). EMBEDDINGS=test uses the test embedder instead.
//
// Order of work: read and split the files, embed everything (network), THEN
// open one transaction, set the company, write, COMMIT. Nothing is written if
// any step fails, and no transaction waits on the network.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { splitPolicy, type SplitPolicy } from "../src/policies/split.ts";
import { describedProducts, replaceDocument, saveProductEmbeddings } from "../src/policies/store.ts";
import { neonConnectionString } from "./migrate.ts";
import { tenantBindings, tenantProjectId } from "./tenants.ts";
import { scriptEmbedder } from "./workers-ai.ts";

export const POLICIES_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "policies");

export interface PolicyFile {
  documentId: string;
  policy: SplitPolicy;
}

/** Reads and splits every document in policies/<set>/. The file name is the document ID. */
export function readPolicySet(set: string, dir: string = POLICIES_DIR): PolicyFile[] {
  if (!/^[a-z0-9-]+$/.test(set)) throw new Error(`--set ${set}: use a folder name from policies/, such as company-a.`);
  const folder = join(dir, set);
  const files = readdirSync(folder).filter((f) => f.endsWith(".md")).sort();
  if (files.length === 0) throw new Error(`policies/${set}/ has no .md files.`);
  return files.map((file) => {
    const documentId = file.slice(0, -3);
    try {
      return { documentId, policy: splitPolicy(readFileSync(join(folder, file), "utf8")) };
    } catch (error) {
      throw new Error(`policies/${set}/${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
}

function option(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  if (at < 0) return undefined;
  const value = process.argv[at + 1];
  if (!value || value.startsWith("--")) throw new Error(`--${name} needs a value`);
  return value;
}

/** BEGIN, set the company for this transaction only, the work, COMMIT: the same steps as forTenant() in the Worker. */
export async function asCompany<T>(url: string, orgId: string, work: (db: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  client.on("error", (error) => console.error("Postgres connection error", error));
  await client.connect();
  try {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  } finally {
    await client.end();
  }
}

/** The company's database: the shared one, or its own if the tenants table says it is dedicated. */
async function databaseFor(orgId: string, branch: string | undefined): Promise<{ url: string; where: string }> {
  const sharedUrl = branch ? neonConnectionString(branch) : process.env.OWNER_DATABASE_URL;
  if (!sharedUrl) throw new Error("Set OWNER_DATABASE_URL (npm run embed reads it from .dev.vars) or pass --branch <name>.");
  const route = await asCompany(sharedUrl, orgId, async (db) => (await db.query("SELECT tier, database_binding FROM tenants WHERE org_id = $1", [orgId])).rows[0]);
  if (!route || route.tier === "shared") return { url: sharedUrl, where: `the shared database (${branch ?? "dev branch"})` };
  const binding = String(route.database_binding);
  if (!branch) throw new Error(`This company is on the dedicated tier (${binding}). Pass --branch (npm run embed:production, or --branch step-19-dev) so the script can reach its own database.`);
  if (!tenantBindings().includes(binding)) throw new Error(`${binding} is not declared in cloudflare.config.ts.`);
  return { url: neonConnectionString(branch, { projectId: tenantProjectId(binding) }), where: `${binding}'s own database (${branch})` };
}

async function main(): Promise<void> {
  const orgId = option("org");
  if (!orgId) throw new Error("Pass --org <organization id>, and --set company-a or company-b to load policies.");
  const set = option("set");
  const branch = option("branch");

  const documents = set ? readPolicySet(set) : [];
  const embedder = scriptEmbedder();
  const { url, where } = await databaseFor(orgId, branch);
  console.log(`Company ${orgId}, in ${where}, embedding with ${embedder.model}.`);

  // 1. Embed the policies (network, before any transaction).
  const policyVectors = await embedder.embed(documents.flatMap((d) => d.policy.rules.map((r) => r.content)));

  // 2. Read the product descriptions, embed them, then write everything in one transaction.
  const products = await asCompany(url, orgId, (db) => describedProducts(db, orgId));
  const productVectors = await embedder.embed(products.map((p) => p.description));

  const results = await asCompany(url, orgId, async (db) => {
    const out: string[] = [];
    let next = 0;
    for (const { documentId, policy } of documents) {
      const vectors = policyVectors.slice(next, next + policy.rules.length);
      next += policy.rules.length;
      const { version, passages } = await replaceDocument(db, orgId, documentId, policy, vectors, embedder.model, "embed-script");
      out.push(`  ${documentId}: "${policy.title}", ${passages} rules, version ${version}`);
    }
    await saveProductEmbeddings(db, orgId, products, productVectors, embedder.model);
    out.push(`  products: ${products.length} descriptions embedded`);
    return out;
  });
  console.log(results.join("\n"));
  console.log("Done.");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
