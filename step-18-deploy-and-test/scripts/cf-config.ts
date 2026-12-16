// Reads values the scripts need from environments.ts, the same table
// cloudflare.config.ts builds each mode from, so no ID is written down twice.

import { environmentFor, type Mode } from "../environments.ts";

/**
 * The --mode a script was given: staging or production for a remote command,
 * development (the default) for a --local one. A remote command with no
 * --mode is refused, so nothing writes to production without saying so.
 */
export function modeFromArgs(argv: string[] = process.argv): Mode {
  const at = argv.indexOf("--mode");
  const mode = at > 0 ? argv[at + 1] : undefined;
  if (mode === "staging" || mode === "production" || mode === "development") return mode;
  if (mode !== undefined) throw new Error(`Unknown --mode "${mode}". Use staging or production.`);
  if (argv.includes("--local")) return "development";
  throw new Error("Pass --mode staging or --mode production (or --local for npm run dev's database).");
}

/** The AUTH_DB database ID for a mode: cf's D1 commands take the ID, not the name. */
export function authDbId(mode: Mode): string {
  return environmentFor(mode).authDb.id;
}

/** The Neon branch a mode's Worker reads. */
export function neonBranchFor(mode: Mode): string {
  return environmentFor(mode).neonBranch;
}
