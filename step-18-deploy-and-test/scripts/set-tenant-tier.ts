// Puts a company on a tier: writes its row in the tenants table (migration
// 0008) in the SHARED database, as the owner. An operator step you run by
// hand after review, never a tool: no request can move a company.
//
//   npm run tenant:set-tier -- --org <orgId> --tier dedicated --binding BIGRETAIL
//       the dev database (OWNER_DATABASE_URL in .dev.vars)
//   npm run tenant:set-tier:production -- --org <orgId> --tier dedicated --binding BIGRETAIL
//       the step-18 branch, the one the deployed Worker reads
//   ... --tier shared                   back to the shared tier
//
// It moves NO data. Before you switch a company that already has rows, copy
// them into the other database (with the company set), or its users will see
// an empty company. A new enterprise company has nothing to move.

import { fileURLToPath } from "node:url";
import pg from "pg";
import { neonConnectionString } from "./migrate.ts";
import { tenantBindings, toBinding } from "./tenants.ts";

function option(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  if (at < 0) return undefined;
  const value = process.argv[at + 1];
  if (!value || value.startsWith("--")) throw new Error(`--${name} needs a value`);
  return value;
}

async function main(): Promise<void> {
  const orgId = option("org");
  const tier = option("tier");
  const branch = option("branch");
  if (!orgId || (tier !== "shared" && tier !== "dedicated")) {
    throw new Error("Usage: --org <orgId> --tier shared|dedicated [--binding BIGRETAIL] [--branch step-18]");
  }
  let binding: string | null = null;
  if (tier === "dedicated") {
    const name = option("binding");
    if (!name) throw new Error("A dedicated company needs --binding, such as --binding BIGRETAIL.");
    binding = toBinding(name);
    // The Worker can only reach bindings declared in cloudflare.config.ts.
    if (!tenantBindings().includes(binding)) throw new Error(`${binding} is not declared in cloudflare.config.ts. Add it (and deploy) first.`);
  }

  const url = branch ? neonConnectionString(branch) : process.env.OWNER_DATABASE_URL;
  if (!url) throw new Error("Set OWNER_DATABASE_URL (npm run tenant:set-tier reads it from .dev.vars) or pass --branch <name>.");
  const client = new pg.Client({ connectionString: url });
  client.on("error", () => undefined);
  await client.connect();
  try {
    await client.query("BEGIN");
    // As that company, so the row policy's WITH CHECK holds on any Postgres.
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await client.query(
      `INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, $2, $3)
       ON CONFLICT (org_id) DO UPDATE SET tier = EXCLUDED.tier, database_binding = EXCLUDED.database_binding, updated_at = now()`,
      [orgId, tier, binding],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.end().catch(() => undefined);
  }
  console.log(`${orgId} is now on the ${tier} tier${binding ? `, using ${binding}` : ""} (${branch ? `branch ${branch}` : "dev database"}).`);
  console.log("Its next request uses the new database. No data was moved.");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
