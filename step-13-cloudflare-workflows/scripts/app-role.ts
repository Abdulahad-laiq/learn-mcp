// Gives the connector role (stockroom_app, created by migration 0006) a
// password, and wires the Worker to it. The owner role does this, because only
// the owner may change another role.
//
//   npm run db:app-role
//       The dev branch (OWNER_DATABASE_URL in .dev.vars). Writes the local
//       Hyperdrive connection string for `npm run dev` to .env (git-ignored).
//   npm run db:app-role:step
//       The step-13 branch. Writes the request for its Hyperdrive config, with
//       query caching OFF, to hyperdrive-learn-mcp-step-13.json (git-ignored), and prints the
//       `npx cf hyperdrive create` command for YOU to run in your own terminal.
//   npm run db:app-role:tenant -- BIGRETAIL
//       A dedicated company's database (Neon project learn-mcp-tenant-bigretail,
//       branch step-13, shared with the deployed Worker in step 12). Writes .env.
//   npm run db:app-role:tenant:step -- BIGRETAIL
//       The same project's step-13 branch. Writes the request for the Hyperdrive
//       config learn-mcp-step-13-tenant-bigretail, caching OFF, for
//       HYPERDRIVE_TENANT_BIGRETAIL, the same way.
//
// Steps 12 and 13: npm run dev and the deployed Worker share ONE Neon branch (step-13):
// the shared Neon project has no room for a step-13-dev branch beside the
// test runs' throwaway branch. A role's password belongs to the branch, so a
// new password for local dev would break the deployed Worker's Hyperdrive
// config. So every db:app-role script passes --also-local, which writes the
// Hyperdrive request AND .env with the SAME password.
//
// The password is random and is never printed: it is written only to
// hyperdrive-<name>.json (or to .env for local dev), both git-ignored and readable
// only by you. An AI agent runs this script but never reads either file, and
// you run the Hyperdrive command yourself, so the password never enters a
// chat (docs/cloudflare-cli-with-your-agent.md). Delete the file once the
// config exists. Running it again rotates the password.

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { neonConnectionString } from "./migrate.ts";
import { tenantProjectId, tenantProjectName, toBinding } from "./tenants.ts";

export const APP_ROLE = "stockroom_app";

/**
 * Hyperdrive does the pooling, so it should talk to Neon's direct host, not
 * Neon's own "-pooler" host (two poolers in a row make transactions and
 * set_config behave in surprising ways).
 */
export function directHost(url: string): string {
  return url.replace(/-pooler(?=\.)/, "");
}

/** The same database, signed in as the connector role instead of the owner. */
export function asAppRole(ownerUrl: string, password: string): string {
  const url = new URL(directHost(ownerUrl));
  url.username = APP_ROLE;
  url.password = password;
  return url.toString();
}

/** Sets a new random password on the connector role and returns it. */
export async function rotateAppRolePassword(ownerUrl: string, password = randomBytes(24).toString("hex")): Promise<string> {
  const client = new pg.Client({ connectionString: ownerUrl });
  client.on("error", (error) => console.error("Postgres connection error", error));
  await client.connect();
  try {
    // ALTER ROLE can't take a $1 parameter, so the value is escaped as a
    // literal. It is hex we generated, so there is nothing to inject.
    await client.query(`ALTER ROLE ${APP_ROLE} PASSWORD ${client.escapeLiteral(password)}`);
  } finally {
    await client.end();
  }
  return password;
}

/**
 * The body of the Cloudflare API request that creates a Hyperdrive config,
 * for `npx cf hyperdrive create --body`. Caching is OFF: Hyperdrive must never
 * answer a query from its cache. A cached answer was computed for whichever
 * company was set when it ran (book lesson 19.9), and a cache that can't see
 * that setting would hand it to the next caller, whoever they are.
 */
export function hyperdriveRequest(name: string, connector: string): object {
  const url = new URL(connector);
  return {
    name,
    origin: {
      scheme: "postgres",
      host: url.hostname,
      port: Number(url.port || 5432),
      database: url.pathname.slice(1),
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
    },
    caching: { disabled: true },
  };
}

/**
 * Sets one KEY=value line in .env, keeping the others, so the shared and the
 * tenant databases' local connection strings can sit side by side.
 */
export function withEnvLine(existing: string, key: string, value: string): string {
  const lines = existing.split("\n").filter((line) => line.trim() !== "" && !line.startsWith(`${key}=`));
  return `${[...lines, `${key}=${value}`].join("\n")}\n`;
}

function option(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  if (at < 0) return undefined;
  const value = process.argv[at + 1];
  if (!value || value.startsWith("--")) throw new Error(`--${name} needs a value`);
  return value;
}

async function main(): Promise<void> {
  const branch = option("branch");
  // --tenant BIGRETAIL: a dedicated company's own database (scripts/tenants.ts),
  // instead of the shared one.
  const tenantName = option("tenant");
  const binding = tenantName ? toBinding(tenantName) : "HYPERDRIVE";
  // --local: write the connection string to .env for npm run dev, instead of
  // creating a Hyperdrive config. Without --branch (the shared dev database
  // from .dev.vars) it is always local.
  const local = process.argv.includes("--local") || !branch;
  if (tenantName && !branch) throw new Error("--tenant needs --branch too, such as --branch step-13-dev --local.");

  const ownerUrl = !branch
    ? process.env.OWNER_DATABASE_URL
    : neonConnectionString(branch, tenantName ? { projectId: tenantProjectId(binding) } : {});
  if (!ownerUrl) throw new Error("Set OWNER_DATABASE_URL (npm run db:app-role reads it from .dev.vars) or pass --branch <name>.");
  const connector = asAppRole(ownerUrl, await rotateAppRolePassword(ownerUrl));

  if (local || process.argv.includes("--also-local")) {
    // npm run dev reads CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING>
    // for each Hyperdrive binding and connects straight to that database.
    const key = `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}`;
    const existing = existsSync(".env") ? readFileSync(".env", "utf8") : "";
    writeFileSync(".env", withEnvLine(existing, key, connector), { mode: 0o600 });
    console.log(`Set a new password for ${APP_ROLE} and wrote ${key} to .env for npm run dev.`);
    if (local) return;
  }

  // learn-mcp-step-13 for the shared database, learn-mcp-step-13-tenant-bigretail for a dedicated one.
  const name = tenantName ? `learn-mcp-${branch}-${tenantProjectName(binding).replace(/^learn-mcp-/, "")}` : `learn-mcp-${branch}`;
  // One file per config (hyperdrive-learn-mcp-step-13.json, ...), so the
  // shared and the dedicated databases' requests can wait side by side.
  const file = `hyperdrive-${name}.json`;
  writeFileSync(file, JSON.stringify(hyperdriveRequest(name, connector), null, 2), { mode: 0o600 });
  console.log(
    `Set a new password for ${APP_ROLE} and wrote the request for Hyperdrive config ${name} to ${file} (git-ignored).\n` +
      "Now run this yourself, in your own terminal, in this step's folder (bash):\n\n" +
      `  npx cf hyperdrive create --body "$(cat ${file})" && rm ${file}\n\n` +
      `Then give your agent only the id it prints, for ${binding} in cloudflare.config.ts.`,
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
