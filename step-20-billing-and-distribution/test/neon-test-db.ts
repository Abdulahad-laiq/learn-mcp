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
import { asAppRole, rotateAppRolePassword } from "../scripts/app-role.ts";
import { migrate, neonConnectionString } from "../scripts/migrate.ts";
import { tenantBindings, tenantProjectId, toBinding } from "../scripts/tenants.ts";
import pg from "pg";

export interface TestDatabase {
  /** The owner: runs migrations, may change the schema. Tests use it for setup only. */
  ownerUrl: string;
  /** The connector role, as the Worker has it, behind the Hyperdrive binding. */
  connectorUrl: string;
  /**
   * One database per HYPERDRIVE_TENANT_* binding in cloudflare.config.ts: the
   * dedicated tier. In tests they are extra databases on the same throwaway
   * branch (CREATE DATABASE), not extra Neon projects, so a run stays fast and
   * cleans up with the branch. Same migrations, same connector role.
   */
  tenants: Record<string, { ownerUrl: string; connectorUrl: string }>;
}

/** Set while a test branch exists, so global-setup.ts can delete it at the end. */
export const BRANCH_ENV = "LEARN_MCP_TEST_BRANCH";

// Step 13: where the throwaway branch is made. The Neon free plan allows 10
// branches per project. In step 13 the first shared project was full, so
// TEST_NEON_PROJECT=BIGRETAIL made the test branch in that dedicated-tenant
// project instead. From step 15 the BigRetail project is the full one (main
// plus one branch per step from step-07), while the shared project step 14
// started, learn-mcp-step-14 (the one named in .neon), holds only main and
// the branches from step-14 on. So npm test leaves TEST_NEON_PROJECT unset and the branch goes in
// the .neon project. Its main branch is migrated from scratch either way.
const TEST_PROJECT_ENV = "TEST_NEON_PROJECT";
let testProjectId: string | undefined;
function testProjectArgs(): string[] {
  const tenant = process.env[TEST_PROJECT_ENV];
  if (!tenant) return [];
  testProjectId ??= tenantProjectId(toBinding(tenant));
  return ["--project-id", testProjectId];
}

export async function createTestDatabase(): Promise<TestDatabase> {
  let url = process.env.TEST_DATABASE_URL;
  if (!url) {
    const branch = `test-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}`;
    neonctl("branches", "create", "--name", branch, "--parent", "main", ...testProjectArgs());
    process.env[BRANCH_ENV] = branch;
    // Pooled, like the Worker's own DATABASE_URL.
    url = neonConnectionString(branch, { pooled: true, projectId: testProjectId });
  }
  const tenantOwnerUrls: Record<string, string> = {};
  try {
    await migrate(url, undefined, () => undefined);
    for (const binding of tenantBindings()) {
      const name = binding.toLowerCase();
      await createDatabase(url, name);
      tenantOwnerUrls[binding] = withDatabase(url, name);
      await migrate(tenantOwnerUrls[binding]!, undefined, () => undefined);
    }
  } catch (error) {
    // The run stops here, before global-setup's cleanup is registered.
    deleteTestDatabase();
    throw error;
  }
  // The connector role has no password until someone sets one. This branch is
  // thrown away at the end of the run, so a fresh random one is enough.
  // A role belongs to the whole branch, so one password serves every database on it.
  const password = await rotateAppRolePassword(url);
  const tenants = Object.fromEntries(
    Object.entries(tenantOwnerUrls).map(([binding, ownerUrl]) => [binding, { ownerUrl, connectorUrl: asAppRole(ownerUrl, password) }]),
  );
  return { ownerUrl: url, connectorUrl: asAppRole(url, password), tenants };
}

/** The same server and role, another database on it. */
function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

/** CREATE DATABASE, unless a TEST_DATABASE_URL server already has it. */
async function createDatabase(url: string, name: string): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  client.on("error", () => undefined);
  await client.connect();
  try {
    const exists = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    // The name is a binding name in lower case: letters, digits and _ only.
    if (!exists.rowCount) await client.query(`CREATE DATABASE ${client.escapeIdentifier(name)}`);
  } finally {
    await client.end().catch(() => undefined);
  }
}

export function deleteTestDatabase(): void {
  const branch = process.env[BRANCH_ENV];
  if (!branch) return;
  neonctl("branches", "delete", branch, ...testProjectArgs());
  delete process.env[BRANCH_ENV];
}

function neonctl(...args: string[]): void {
  execFileSync("npx", ["neonctl", ...args], { stdio: ["ignore", "ignore", "inherit"] });
}
