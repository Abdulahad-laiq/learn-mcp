// Applies Better Auth's SQL (./migrations) to a sign-in database (AUTH_DB).
//
//   npm run db:migrate:local         the local copy that `npm run dev` uses
//   npm run db:migrate:staging       staging's database on Cloudflare
//   npm run db:migrate:production    production's database on Cloudflare
//
// `cf d1 migrations apply` takes the database ID, which this reads from
// environments.ts, and writes to the REMOTE database unless --local is
// given (Wrangler did the opposite), so run it locally first, then on
// staging, and on production last.

import { execFileSync } from "node:child_process";
import { authDbId, modeFromArgs } from "./cf-config.ts";
import { persistArgs } from "./local-state.ts";

const local = process.argv.includes("--local");
const mode = modeFromArgs();
execFileSync(
  "npx",
  ["cf", "d1", "migrations", "apply", authDbId(mode), "--dir", "migrations", "--mode", mode, ...(local ? ["--local", ...persistArgs()] : [])],
  { stdio: "inherit" },
);
