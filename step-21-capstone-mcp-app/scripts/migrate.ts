// The Neon migration runner. It applies the numbered SQL files in
// db/migrations/ (0001_..., 0002_..., ...) once each, in order, and records
// every file it ran in a schema_migrations table, with a checksum of its SQL.
//
//   npm run db:pg:migrate          the database in .dev.vars (your dev branch)
//   (staging and production: npm run db:pg:migrate:all:staging / :production)
//
// Node runs this file directly (Node 22 strips the TypeScript types), so it
// has no build step. The tests import migrate() from here too, so the tests
// set up their database with exactly the runner you use (test/neon-test-db.ts).
//
// Rules it enforces (book lesson 19.6):
// - Each file runs in its own transaction, so a failing file leaves no half
//   change behind, and nothing after it runs.
// - A file that already ran is never run again. If its SQL has changed since,
//   the runner stops: add a new numbered file instead of editing an old one,
//   or databases that ran the old version will quietly differ from new ones.
// - Two runs at once can't apply the same file twice: each transaction takes
//   the same advisory lock first and re-checks schema_migrations under it.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

export const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "db", "migrations");

/** 0001_short_name.sql: four digits, an underscore, lowercase words. */
const FILE_NAME = /^(\d{4})_[a-z0-9_]+\.sql$/;

/** Any fixed number works, as long as every run uses the same one. */
const LOCK_KEY = 5_050_505;

export interface MigrationFile {
  name: string;
  sql: string;
  checksum: string;
}

/** Reads db/migrations/, in number order, and refuses badly named or duplicate-numbered files. */
export function readMigrations(dir: string = MIGRATIONS_DIR): MigrationFile[] {
  const names = readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort();
  const seen = new Set<string>();
  return names.map((name) => {
    const match = FILE_NAME.exec(name);
    if (!match) throw new Error(`${name}: migration files are named like 0001_create_tables.sql`);
    const number = match[1]!;
    if (seen.has(number)) throw new Error(`${name}: two migrations share the number ${number}`);
    seen.add(number);
    const sql = readFileSync(join(dir, name), "utf8");
    return { name, sql, checksum: createHash("sha256").update(sql).digest("hex") };
  });
}

/** Applies every migration that hasn't run yet. Returns the names it applied. */
export async function migrate(
  connectionString: string,
  dir: string = MIGRATIONS_DIR,
  log: (line: string) => void = console.log,
): Promise<string[]> {
  const files = readMigrations(dir);
  const client = new pg.Client({ connectionString });
  client.on("error", (error) => console.error("Postgres connection error", error));
  await client.connect();
  try {
    // The runner's own record: one row per file that ran. The file name is the
    // primary key, so the same file can never be recorded twice.
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name       text        PRIMARY KEY,
        checksum   text        NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);

    const applied: string[] = [];
    for (const file of files) {
      await client.query("BEGIN");
      try {
        // Held until COMMIT or ROLLBACK. A transaction-level lock (not a
        // session one) also works through Neon's pooler.
        await client.query("SELECT pg_advisory_xact_lock($1)", [LOCK_KEY]);
        const { rows } = await client.query<{ checksum: string }>(
          "SELECT checksum FROM schema_migrations WHERE name = $1",
          [file.name],
        );
        const done = rows[0];
        if (done) {
          if (done.checksum !== file.checksum) {
            throw new Error(
              `${file.name} already ran, but its SQL has changed since. ` +
                "Put the change in a new numbered migration instead of editing this one.",
            );
          }
          await client.query("COMMIT");
          continue;
        }
        // No parameters, so pg sends the whole file in one go, and a file may
        // hold several statements.
        await client.query(file.sql);
        await client.query("INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)", [
          file.name,
          file.checksum,
        ]);
        await client.query("COMMIT");
        applied.push(file.name);
        log(`applied ${file.name}`);
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
    }
    return applied;
  } finally {
    await client.end();
  }
}

/**
 * Asks Neon for a branch's connection string at the moment it is needed, so
 * it never has to be written to a file. Uses the project in .neon (set once
 * with `npx neonctl set-context --project-id <id>`) and your neonctl sign-in.
 */
export function neonConnectionString(branch: string, options: { pooled?: boolean; projectId?: string } = {}): string {
  const args = ["neonctl", "connection-string", branch];
  if (options.pooled) args.push("--pooled");
  // A dedicated company's database lives in its own Neon project (scripts/tenants.ts).
  if (options.projectId) args.push("--project-id", options.projectId);
  // Neon's API sometimes can't be reached for a few seconds (often right after
  // a branch is made), so try up to three times before giving up.
  for (let attempt = 1; ; attempt++) {
    try {
      const url = execFileSync("npx", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
      return workerFriendly(url);
    } catch (error) {
      if (attempt >= 3) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000 * attempt);
    }
  }
}

/**
 * Neon's strings end in sslmode=require&channel_binding=require. pg on
 * Workers can't do channel binding, and pg treats "require" as verify-full
 * anyway (and warns about it), so say verify-full: TLS with the server's
 * certificate checked. The same string then works in Node and in the Worker.
 */
export function workerFriendly(url: string): string {
  return url.replace(/&?channel_binding=require/, "").replace("sslmode=require", "sslmode=verify-full");
}

async function main(): Promise<void> {
  const flag = process.argv.indexOf("--branch");
  const branch = flag > 0 ? process.argv[flag + 1] : undefined;
  if (flag > 0 && !branch) throw new Error("--branch needs a Neon branch name, such as step-20");

  const url = branch ? neonConnectionString(branch) : process.env.OWNER_DATABASE_URL;
  if (!url) throw new Error("Set OWNER_DATABASE_URL (npm run db:pg:migrate reads it from .dev.vars) or pass --branch <name>.");

  const where = branch ? `Neon branch ${branch}` : "OWNER_DATABASE_URL from .dev.vars";
  console.log(`Migrating ${where}`);
  const applied = await migrate(url);
  console.log(applied.length ? `Done: ${applied.length} applied.` : "Up to date: nothing to apply.");
}

// Run main() only when started from the command line, not when imported by the tests.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
