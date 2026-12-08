// The tests' own Postgres database: real SQL against real Postgres, never a
// mock, because a mock can't tell you that a query or a constraint is wrong.
//
// By default every test run creates a throwaway Neon branch from `main` (an
// empty database), applies db/migrations/ with the real runner, and deletes
// the branch when the run ends (test/global-setup.ts). That needs neonctl
// signed in and the project set in .neon. To use another Postgres instead,
// such as a local one in Docker, set TEST_DATABASE_URL: the tests then migrate
// that database and create no branch.
//
// This file runs in Node (from vitest.config.ts), not in the Workers runtime.

import { execFileSync } from "node:child_process";
import { migrate, neonConnectionString } from "../scripts/migrate.ts";

/** Set while a test branch exists, so global-setup.ts can delete it at the end. */
export const BRANCH_ENV = "LEARN_MCP_TEST_BRANCH";

export async function createTestDatabase(): Promise<string> {
  let url = process.env.TEST_DATABASE_URL;
  if (!url) {
    const branch = `test-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}`;
    neonctl("branches", "create", "--name", branch, "--parent", "main");
    process.env[BRANCH_ENV] = branch;
    // Pooled, like the Worker's own DATABASE_URL.
    url = neonConnectionString(branch, { pooled: true });
  }
  try {
    await migrate(url, undefined, () => undefined);
  } catch (error) {
    // The run stops here, before global-setup's cleanup is registered.
    deleteTestDatabase();
    throw error;
  }
  return url;
}

export function deleteTestDatabase(): void {
  const branch = process.env[BRANCH_ENV];
  if (!branch) return;
  neonctl("branches", "delete", branch);
  delete process.env[BRANCH_ENV];
}

function neonctl(...args: string[]): void {
  execFileSync("npx", ["neonctl", ...args], { stdio: ["ignore", "ignore", "inherit"] });
}
