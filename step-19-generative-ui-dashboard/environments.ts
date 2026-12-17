// The environments this server runs in, and the Cloudflare resources each one
// owns (the table came from step 18). cloudflare.config.ts picks one by
// `--mode`, and the scripts (D1 migrations, seeding) read the same table, so no
// resource ID is written down twice.
//
//   development  npm run dev and the tests, on your machine. Its D1, KV and
//                queues are local simulations, and it reaches Neon's step-19
//                branch through .env (npm run db:app-role).
//   production   learn-mcp-step-19: what Stockroom's customers connect to.
//
// Step 19 has NO staging Worker. Step 18 taught the staging-to-production
// release; here a staging copy would need two more Hyperdrive configs (the
// free account allows 10) and another Neon branch (the free plan allows 10 per
// project, and CI needs one for its test run). So local dev and production
// share the step-19 Neon branch, and `--mode staging` is refused below.
// Nothing here is secret: IDs name a resource, and only your Cloudflare login
// can reach it. Secrets are set outside this file (SECURITY.md).

export type Mode = "development" | "production";

export interface Environment {
  /** The Worker's name. A different name is what makes a separate Worker. */
  worker: string;
  /** Where the Worker is served: Better Auth's issuer and the /mcp audience. */
  url: string;
  /** Custom domains cf deploy attaches (the zone must be on this account). */
  domains?: string[];
  /** Better Auth's sign-in database (D1). cf's D1 commands take the id. */
  authDb: { name: string; id: string };
  /** The settings cache (KV). */
  cacheKv: string;
  /** Hyperdrive to the Neon branch, as the connector role, caching off. */
  hyperdrive: string;
  /** Hyperdrive to BigRetail's dedicated database, same branch name. */
  hyperdriveBigRetail: string;
  /** The Neon branch, in the shared project and in every tenant project. */
  neonBranch: string;
  /** Prefix for the queues and the Workflow, so environments never share one. */
  resourcePrefix: string;
}

// Your Workers live on the second free Cloudflare account (from step 16).
const WORKERS_DEV = "dev-abdulahad123.workers.dev";

export const ENVIRONMENTS: Record<Mode, Environment> = {
  production: {
    worker: "learn-mcp-step-19",
    url: `https://learn-mcp-step-19.${WORKERS_DEV}`,
    // No custom domain yet. To add one later: own a domain whose DNS is on
    // this Cloudflare account, set url to it, and uncomment the line below.
    // Sign-ins are tied to the URL, so clients reconnect once after a change.
    // domains: ["mcp.example.com"],
    authDb: { name: "learn-mcp-step-19-auth", id: "1a590090-7c9d-43f5-9384-a5b8bd75c48e" },
    cacheKv: "3690dac8ffe24988b5b4b6c31e1821e2",
    // Created 2026-12-16 from npm run db:app-role requests, query caching off.
    hyperdrive: "c4ada34b442d46cfae919ab4df83a312",
    hyperdriveBigRetail: "9ce0947d2171483ebe5e1043326fcc5d",
    neonBranch: "step-19",
    resourcePrefix: "learn-mcp-step-19",
  },
  development: {
    // Never deployed: a name of its own, so a cf command run without --mode
    // (which evaluates this config as development) can't reach a real Worker.
    worker: "learn-mcp-step-19-dev",
    url: "http://localhost:8787",
    // Local simulations stand in for D1 and KV under npm run dev, so these ids
    // name no real resource: they only need to be well formed. That is on
    // purpose: a remote command run in development mode by mistake finds
    // nothing, instead of production's database.
    authDb: { name: "learn-mcp-step-19-dev-auth", id: "00000000-0000-4000-8000-000000000018" },
    cacheKv: "00000000000000000000000000000018",
    // Local dev connects straight to the step-19 branch with the strings in .env, so
    // Hyperdrive is never called; these only keep the binding's shape.
    hyperdrive: "00000000000000000000000000000018",
    hyperdriveBigRetail: "00000000000000000000000000000019",
    neonBranch: "step-19",
    resourcePrefix: "learn-mcp-step-19-dev",
  },
};

/**
 * The environment for a cf mode. `cf deploy` and `cf build` default to
 * production, `cf dev` to development, and the API commands (and the tests)
 * leave the mode undefined, which is treated as development. Any other mode
 * is refused, so a typo like `--mode prod` can't fall back to something else.
 */
export function environmentFor(mode: string | undefined): Environment {
  if (mode === undefined || mode === "development" || mode === "test") return ENVIRONMENTS.development;
  if (mode === "production") return ENVIRONMENTS.production;
  if (mode === "staging") throw new Error("Step 19 has no staging Worker (see the top of environments.ts). Use --mode production.");
  throw new Error(`Unknown mode "${mode}". Use --mode production (cf dev uses development).`);
}
