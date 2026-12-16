// Step 18: the three environments this server runs in, and the Cloudflare
// resources each one owns. cloudflare.config.ts picks one by `--mode`, and the
// scripts (D1 migrations, seeding) read the same table, so no resource ID is
// written down twice.
//
//   development  npm run dev and the tests, on your machine. Its D1, KV and
//                queues are local simulations, and it reaches Neon's
//                step-18-dev branch through .env (npm run db:app-role).
//   staging      learn-mcp-step-18-staging: the release candidate, tested
//                (tests, evals, cross-tenant suite) before production gets it.
//   production   learn-mcp-step-18: what Stockroom's customers connect to.
//
// Each environment has its OWN sign-in database, cache, queues, Workflow,
// Durable Objects, Neon branch and secrets, so a staging test can never touch
// production data or sign-ins. Nothing here is secret: IDs name a resource,
// and only your Cloudflare login can reach it. Secrets are set outside this
// file (SECURITY.md, "Secrets per environment").

export type Mode = "development" | "staging" | "production";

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
    worker: "learn-mcp-step-18",
    url: `https://learn-mcp-step-18.${WORKERS_DEV}`,
    // No custom domain yet. To add one later: own a domain whose DNS is on
    // this Cloudflare account, set url to it, and uncomment the line below.
    // Sign-ins are tied to the URL, so clients reconnect once after a change.
    // domains: ["mcp.example.com"],
    authDb: { name: "learn-mcp-step-18-auth", id: "a438d530-29a5-43eb-8a4e-fbd17fa1afca" },
    cacheKv: "52f74ef3f2424660a7fade478112c7f7",
    hyperdrive: "7a1682cc85d841f18145a153ff75cfcc",
    hyperdriveBigRetail: "88b07d560d12462ea09dc9a208b576be",
    neonBranch: "step-18",
    resourcePrefix: "learn-mcp-step-18",
  },
  staging: {
    worker: "learn-mcp-step-18-staging",
    url: `https://learn-mcp-step-18-staging.${WORKERS_DEV}`,
    authDb: { name: "learn-mcp-step-18-staging-auth", id: "2733c794-4ba2-4d77-bfa4-fba389eeeb46" },
    cacheKv: "8794deb3266242acb0dd7e5c68057bd4",
    hyperdrive: "daf6fa9ba7014c1fb38f1520a7266f94",
    hyperdriveBigRetail: "8a1b83a292c747a7bd55058590a465cb",
    neonBranch: "step-18-staging",
    resourcePrefix: "learn-mcp-step-18-staging",
  },
  development: {
    // Never deployed: a name of its own, so a cf command run without --mode
    // (which evaluates this config as development) can't reach a real Worker.
    worker: "learn-mcp-step-18-dev",
    url: "http://localhost:8787",
    // Local simulations stand in for D1 and KV under npm run dev, so these ids
    // name no real resource: they only need to be well formed. That is on
    // purpose: a remote command run in development mode by mistake finds
    // nothing, instead of production's database.
    authDb: { name: "learn-mcp-step-18-dev-auth", id: "00000000-0000-4000-8000-000000000018" },
    cacheKv: "00000000000000000000000000000018",
    // Local dev connects straight to step-18-dev with the strings in .env, so
    // Hyperdrive is never called; these only keep the binding's shape.
    hyperdrive: "00000000000000000000000000000018",
    hyperdriveBigRetail: "00000000000000000000000000000019",
    neonBranch: "step-18-dev",
    resourcePrefix: "learn-mcp-step-18-dev",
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
  if (mode === "staging" || mode === "production") return ENVIRONMENTS[mode];
  throw new Error(`Unknown mode "${mode}". Use --mode staging or --mode production (cf dev uses development).`);
}
