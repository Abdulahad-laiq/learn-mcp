// Applies Better Auth's SQL (./migrations) to the sign-in database (AUTH_DB).
//
//   npm run db:migrate:local    the local copy that `npm run dev` uses
//   npm run db:migrate:remote   the real database on Cloudflare
//
// `cf d1 migrations apply` takes the database ID, which this reads from
// cloudflare.config.ts, and writes to the REMOTE database unless --local is
// given (Wrangler did the opposite), so run it locally first.

import { execFileSync } from "node:child_process";
import { authDbId } from "./cf-config.ts";
import { persistArgs } from "./local-state.ts";

const local = process.argv.includes("--local");
execFileSync("npx", ["cf", "d1", "migrations", "apply", authDbId(), "--dir", "migrations", ...(local ? ["--local", ...persistArgs()] : [])], {
  stdio: "inherit",
});
