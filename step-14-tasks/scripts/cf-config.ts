// Reads values the scripts need out of cloudflare.config.ts, so no ID is
// written down twice. A plain search rather than loading the config: the
// file is ours, and its shape is fixed.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CF_CONFIG = join(dirname(fileURLToPath(import.meta.url)), "..", "cloudflare.config.ts");

/** The AUTH_DB database ID: cf's D1 commands take the ID, not the name. */
export function authDbId(config: string = readFileSync(CF_CONFIG, "utf8")): string {
  const id = /AUTH_DB:\s*bindings\.d1\(\{[^}]*\bid:\s*"([^"]+)"/.exec(config)?.[1];
  if (!id || id.startsWith("TODO")) throw new Error("No AUTH_DB id in cloudflare.config.ts yet. Create the D1 database and add its id first.");
  return id;
}
