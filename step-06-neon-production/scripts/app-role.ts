// Gives the connector role (stockroom_app, created by migration 0006) a
// password, and wires the Worker to it. The owner role does this, because only
// the owner may change another role.
//
//   npm run db:app-role
//       The dev branch (OWNER_DATABASE_URL in .dev.vars). Writes the local
//       Hyperdrive connection string for `npm run dev` to .env (git-ignored).
//   npm run db:app-role:step
//       The step-06 branch. Creates the Hyperdrive config for it, with query
//       caching OFF, and prints its id for wrangler.jsonc.
//
// The password is random and is never printed or saved on its own: it travels
// only inside the connection string handed to Hyperdrive (or written to .env
// for local dev). Running it again rotates the password.

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { neonConnectionString } from "./migrate.ts";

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

function wrangler(...args: string[]): string {
  return execFileSync("npx", ["wrangler", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
}

async function main(): Promise<void> {
  const flag = process.argv.indexOf("--branch");
  const branch = flag > 0 ? process.argv[flag + 1] : undefined;
  if (flag > 0 && !branch) throw new Error("--branch needs a Neon branch name, such as step-06");

  const ownerUrl = branch ? neonConnectionString(branch) : process.env.OWNER_DATABASE_URL;
  if (!ownerUrl) throw new Error("Set OWNER_DATABASE_URL (npm run db:app-role reads it from .dev.vars) or pass --branch <name>.");
  const connector = asAppRole(ownerUrl, await rotateAppRolePassword(ownerUrl));

  if (!branch) {
    // wrangler dev reads this variable for the HYPERDRIVE binding and
    // connects straight to the dev branch, with no Hyperdrive in between.
    writeFileSync(".env", `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=${connector}\n`, { mode: 0o600 });
    console.log(`Set a new password for ${APP_ROLE} on the dev branch and wrote .env for npm run dev.`);
    return;
  }

  const name = `learn-mcp-${branch}`;
  // --caching-disabled: Hyperdrive must never answer a query from its cache.
  // A cached answer was computed for whichever company was set when it ran
  // (book lesson 19.9), and a cache that can't see that setting would hand it
  // to the next caller, whoever they are.
  const out = wrangler("hyperdrive", "create", name, `--connection-string=${connector}`, "--caching-disabled");
  const id = /\b([0-9a-f]{32})\b/.exec(out)?.[1];
  console.log(out.replace(connector, "<connection string hidden>"));
  console.log(id ? `Hyperdrive config ${name} created. Its id: ${id}` : "Created. Copy the id from the output above.");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
