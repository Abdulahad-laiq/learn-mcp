// Copies the demo company's sample sales into YOUR company, so that when you
// sign in from Claude or ChatGPT, the tools have data to show you. (Tools only
// ever read rows whose org_id is the company in your token.)
//
//   npm run db:seed -- --email you@example.com --local        dev branch (.dev.vars)
//   npm run db:seed:staging -- --email you@example.com        staging (step-18-staging)
//   npm run db:seed:production -- --email you@example.com     production (step-18)
//   npm run db:seed -- --org <organization id>         if you know the ID
//   npm run db:seed:production -- --org <id> --binding BIGRETAIL
//       an enterprise company: into ITS OWN database (the tenant project
//       behind HYPERDRIVE_TENANT_BIGRETAIL), on the same branch name. Put the
//       company on that tier first with npm run tenant:set-tier:production.
//
// With --email, it finds your companies in that environment's sign-in
// database (D1), or with --local in the one `npm run dev` uses. So sign
// up and create your company on the server first, then run this.
//
// It calls staging.copy_demo_sales() (migration 0005), which skips rows that
// are already there, so running it twice does no harm.

import { execFileSync } from "node:child_process";
import pg from "pg";
import { authDbId, modeFromArgs, neonBranchFor } from "./cf-config.ts";
import { persistArgs } from "./local-state.ts";
import { neonConnectionString } from "./migrate.ts";
import { tenantBindings, tenantProjectId, toBinding } from "./tenants.ts";

function option(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : undefined;
}

/** Your companies, read from Better Auth's tables in D1 with the Cloudflare CLI. */
function companiesOf(email: string, local: boolean): { id: string; name: string }[] {
  // The email travels as a bound parameter (?1), never inside the SQL text.
  const sql =
    'SELECT o.id, o.name FROM "user" u JOIN member m ON m.userId = u.id ' +
    "JOIN organization o ON o.id = m.organizationId WHERE lower(u.email) = lower(?1)";
  const out = execFileSync(
    "npx",
    ["cf", "d1", "raw", authDbId(modeFromArgs()), "--mode", modeFromArgs(), ...(local ? ["--local", ...persistArgs()] : []), "--sql", sql, "--params", email],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  );
  // cf d1 raw returns each statement's rows as arrays, in column order.
  const parsed = JSON.parse(out) as unknown;
  const results = (Array.isArray(parsed) ? parsed : [parsed]) as { results?: { rows?: unknown[][] } }[];
  return (results[0]?.results?.rows ?? []).map(([id, name]) => ({ id: String(id), name: String(name) }));
}

async function main(): Promise<void> {
  // The environment's own branch (--mode), or an explicit --branch; none
  // with --local means the dev branch in .dev.vars.
  const mode = modeFromArgs();
  const branch = option("branch") ?? (mode === "development" ? undefined : neonBranchFor(mode));
  const email = option("email");
  let orgId = option("org");

  if (!orgId) {
    if (!email) throw new Error("Pass --email <the address you sign in with>, or --org <organization id>.");
    const companies = companiesOf(email, process.argv.includes("--local"));
    if (companies.length === 0) {
      throw new Error(`No company found for ${email}. Sign up on the server and create your company first.`);
    }
    if (companies.length > 1) {
      const list = companies.map((c) => `  ${c.id}  ${c.name}`).join("\n");
      throw new Error(`${email} belongs to several companies. Run again with --org <id>:\n${list}`);
    }
    orgId = companies[0]!.id;
    console.log(`Your company: ${companies[0]!.name} (${orgId})`);
  }

  // Which database: the shared one, or an enterprise company's own.
  const bindingName = option("binding");
  let url: string | undefined;
  let where = branch ?? "the dev branch";
  if (bindingName) {
    if (!branch) throw new Error("--binding needs --branch too (such as --branch step-18): the tenant project has the same branch names.");
    const binding = toBinding(bindingName);
    if (!tenantBindings().includes(binding)) throw new Error(`${binding} is not declared in cloudflare.config.ts.`);
    url = neonConnectionString(branch, { projectId: tenantProjectId(binding) });
    where = `${branch} of ${binding}'s own database`;
  } else {
    url = branch ? neonConnectionString(branch) : process.env.OWNER_DATABASE_URL;
  }
  if (!url) throw new Error("Set OWNER_DATABASE_URL (npm run db:seed reads it from .dev.vars) or pass --branch <name>.");

  const client = new pg.Client({ connectionString: url });
  client.on("error", (error) => console.error("Postgres connection error", error));
  await client.connect();
  try {
    // Row-level security (migration 0007) shows a statement only the company set
    // for its transaction. The same set_config call the Worker makes in
    // forTenant(), with the target company, so this script follows the same
    // rule as everything else. (copy_demo_sales also sets the demo company
    // itself while it reads the sample rows, and restores this one.)
    await client.query("BEGIN");
    let copied = 0;
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const { rows } = await client.query<{ copied: number }>("SELECT staging.copy_demo_sales($1) AS copied", [orgId]);
      copied = rows[0]?.copied ?? 0;
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
    console.log(
      copied > 0
        ? `Copied the demo sales into your company on ${where}: ${copied} order lines.`
        : "Your company already has the demo sales; nothing to copy.",
    );
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
