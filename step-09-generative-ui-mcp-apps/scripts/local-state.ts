// Where `npm run dev` and the local D1 commands keep their local data (the
// local D1 sign-in database, KV), when it can't be the default
// .cloudflare/state folder.
//
// On Windows this bootcamp runs the step commands in WSL, on the same D:
// folder GitHub Desktop uses (/mnt/d/...). That Windows drive can't hold the
// file permissions the local runtime sets on its state, so it fails with
// "Unable to secure ... persistence directory". There the state goes to your
// Linux home folder instead. Set CF_STATE_DIR to choose another folder.

import { homedir } from "node:os";
import { join } from "node:path";

export function localStateDir(cwd: string = process.cwd()): string | undefined {
  if (process.env.CF_STATE_DIR) return process.env.CF_STATE_DIR;
  if (cwd.startsWith("/mnt/")) return join(homedir(), ".cloudflare-state", "learn-mcp-step-09");
  return undefined; // the default: .cloudflare/state next to cloudflare.config.ts
}

/** `--persist-to <dir>` for a cf --local command, or nothing for the default. */
export function persistArgs(): string[] {
  const dir = localStateDir();
  return dir ? ["--persist-to", dir] : [];
}
