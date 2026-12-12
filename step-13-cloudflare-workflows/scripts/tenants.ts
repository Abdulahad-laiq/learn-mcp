// Where every tenant database is, for the scripts on your machine.
//
// The Worker finds a dedicated company's database through a Hyperdrive
// binding named HYPERDRIVE_TENANT_<NAME> in cloudflare.config.ts. The scripts find
// the same database in Neon by a naming rule, so no account-specific IDs need
// to be committed:
//
//   binding HYPERDRIVE_TENANT_BIGRETAIL  ->  Neon project learn-mcp-tenant-bigretail
//
// Each tenant project has the same branches as the shared project (step-13,
// step-13-dev, ...), so a step's migrations land on that step's branch in
// every database.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CF_CONFIG = join(dirname(fileURLToPath(import.meta.url)), "..", "cloudflare.config.ts");

/** HYPERDRIVE_TENANT_ plus capitals, digits and underscores: the same rule as src/tenant/route.ts. */
export const TENANT_BINDING = /^HYPERDRIVE_TENANT_[A-Z0-9_]+$/;

/** The HYPERDRIVE_TENANT_* bindings declared in cloudflare.config.ts, in file order. */
export function tenantBindings(config: string = readFileSync(CF_CONFIG, "utf8")): string[] {
  // A plain search rather than loading the config: each binding is a key such
  // as `HYPERDRIVE_TENANT_BIGRETAIL: bindings.hyperdrive(`, and a name can't
  // contain anything but capitals, digits and underscores.
  return [...config.matchAll(/\b(HYPERDRIVE_TENANT_[A-Z0-9_]+)\s*:\s*bindings\.hyperdrive\(/g)].map((m) => m[1]!);
}

/** HYPERDRIVE_TENANT_BIG_RETAIL -> learn-mcp-tenant-big-retail */
export function tenantProjectName(binding: string): string {
  if (!TENANT_BINDING.test(binding)) throw new Error(`${binding} is not a HYPERDRIVE_TENANT_* binding name`);
  return `learn-mcp-tenant-${binding.slice("HYPERDRIVE_TENANT_".length).toLowerCase().replace(/_/g, "-")}`;
}

/** Accepts BIGRETAIL or HYPERDRIVE_TENANT_BIGRETAIL and returns the binding name. */
export function toBinding(nameOrBinding: string): string {
  const binding = nameOrBinding.startsWith("HYPERDRIVE_TENANT_") ? nameOrBinding : `HYPERDRIVE_TENANT_${nameOrBinding.toUpperCase()}`;
  if (!TENANT_BINDING.test(binding)) throw new Error(`${nameOrBinding}: use capitals, digits and underscores, such as BIGRETAIL`);
  return binding;
}

/**
 * The Neon project ID for a tenant binding, looked up by name in your Neon
 * organization (the orgId in .neon). Fails if there is not exactly one.
 */
export function tenantProjectId(binding: string): string {
  const name = tenantProjectName(binding);
  const out = execFileSync("npx", ["neonctl", "projects", "list", "--output", "json"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  const parsed = JSON.parse(out) as { projects?: { id: string; name: string }[] } | { id: string; name: string }[];
  const projects = Array.isArray(parsed) ? parsed : (parsed.projects ?? []);
  const matches = projects.filter((p) => p.name === name);
  if (matches.length !== 1) {
    throw new Error(`Expected one Neon project named ${name} for ${binding}, found ${matches.length}. Create it first: npx neonctl projects create --name ${name}`);
  }
  return matches[0]!.id;
}
