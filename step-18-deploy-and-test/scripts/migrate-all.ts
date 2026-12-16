// Runs the numbered migrations in db/migrations/ on EVERY tenant database:
// the shared database and each dedicated company's own database, so they all
// have the same tables, roles and row-level security policies.
//
//   npm run db:pg:migrate:all              step-18-dev, the branch npm run dev uses
//   npm run db:pg:migrate:all:staging      step-18-staging, staging's branch
//   npm run db:pg:migrate:all:production   step-18, production's branch (migrate it last)
//
// It reaches every database, even after one fails, and then lists each
// result, so you can see exactly which databases are behind. It exits with an
// error if any failed. Running it again is safe: each database applies only
// the files it hasn't run yet (scripts/migrate.ts).

import { fileURLToPath } from "node:url";
import { migrate, neonConnectionString } from "./migrate.ts";
import { tenantBindings, tenantProjectId, tenantProjectName } from "./tenants.ts";

interface Target {
  label: string;
  url: () => string;
}

async function main(): Promise<void> {
  const flag = process.argv.indexOf("--branch");
  const branch = flag > 0 ? process.argv[flag + 1] : undefined;
  if (!branch) throw new Error("Pass --branch <name>, such as step-18 or step-18-dev.");

  const targets: Target[] = [
    { label: `shared database (project in .neon, branch ${branch})`, url: () => neonConnectionString(branch) },
    ...tenantBindings().map((binding) => ({
      label: `${binding} (project ${tenantProjectName(binding)}, branch ${branch})`,
      url: () => neonConnectionString(branch, { projectId: tenantProjectId(binding) }),
    })),
  ];

  const results: string[] = [];
  let failed = 0;
  for (const target of targets) {
    console.log(`\nMigrating the ${target.label}`);
    try {
      const applied = await migrate(target.url());
      results.push(`ok      ${target.label}: ${applied.length ? `${applied.length} applied` : "up to date"}`);
    } catch (error) {
      failed++;
      results.push(`FAILED  ${target.label}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  console.log(`\n${results.join("\n")}`);
  if (failed) {
    console.error(`\n${failed} of ${targets.length} database(s) failed. Fix the cause and run it again.`);
    process.exitCode = 1;
  } else {
    console.log(`\nAll ${targets.length} tenant database(s) are on the same migrations.`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
