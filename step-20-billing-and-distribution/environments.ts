// The environments this server runs in, and the Cloudflare resources each one
// owns (the table came from step 18). cloudflare.config.ts picks one by
// `--mode`, and the scripts (D1 migrations, seeding) read the same table, so no
// resource ID is written down twice.
//
//   development  npm run dev and the tests, on your machine. Its D1, KV and
//                queues are local simulations, and it reaches Neon's step-20
//                branch through .env (npm run db:app-role).
//   production   learn-mcp-step-20: what Stockroom's customers connect to.
//
// Step 20 has NO staging Worker. Step 18 taught the staging-to-production
// release; here a staging copy would need two more Hyperdrive configs (the
// free account allows 10) and another Neon branch (the free plan allows 10 per
// project, and CI needs one for its test run). So local dev and production
// share the step-20 Neon branch, and `--mode staging` is refused below.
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
  /**
   * Step 20: the ChatGPT listing setting (DISTRIBUTION.md, section 8). A
   * request whose OAuth client has a redirect URI on one of these origins
   * keeps every limit but gets no upgrade link, prices or upgrade_plan.
   */
  noUpsellRedirectOrigins: string[];
}

// Step 20 lives on a THIRD free Cloudflare account (the second one has no Hyperdrive slots left;
// docs/costs-and-cleanup.md, "The D1 database limit", option 2). Steps 16 to 19 stay on the second.
const WORKERS_DEV = "bispeerconsultants.workers.dev";

export const ENVIRONMENTS: Record<Mode, Environment> = {
  production: {
    worker: "learn-mcp-step-20",
    url: `https://learn-mcp-step-20.${WORKERS_DEV}`,
    // No custom domain yet. To add one later: own a domain whose DNS is on
    // this Cloudflare account, set url to it, and uncomment the line below.
    // Sign-ins are tied to the URL, so clients reconnect once after a change.
    // domains: ["mcp.example.com"],
    authDb: { name: "learn-mcp-step-20-auth", id: "3d781639-9230-4579-bcb8-f039e8279421" },
    cacheKv: "97f494e58b8747ed8559ed498c91aed6",
    // Created 2026-12-17 on the third account from npm run db:app-role requests, query caching off.
    hyperdrive: "9f096654fc494b71bdae38669e058565",
    hyperdriveBigRetail: "0ee8ee2dbdb24c0bad357e5ac5b3b9ca",
    neonBranch: "step-20",
    resourcePrefix: "learn-mcp-step-20",
    // ChatGPT's connector redirects to chatgpt.com, so its sign-ins are the
    // ChatGPT listing's (OpenAI's plugin guidelines, section 5.1).
    noUpsellRedirectOrigins: ["https://chatgpt.com"],
  },
  development: {
    // Never deployed: a name of its own, so a cf command run without --mode
    // (which evaluates this config as development) can't reach a real Worker.
    worker: "learn-mcp-step-20-dev",
    url: "http://localhost:8787",
    // Local simulations stand in for D1 and KV under npm run dev, so these ids
    // name no real resource: they only need to be well formed. That is on
    // purpose: a remote command run in development mode by mistake finds
    // nothing, instead of production's database.
    authDb: { name: "learn-mcp-step-20-dev-auth", id: "00000000-0000-4000-8000-000000000020" },
    cacheKv: "00000000000000000000000000000020",
    // Local dev connects straight to the step-20 branch with the strings in .env, so
    // Hyperdrive is never called; these only keep the binding's shape.
    hyperdrive: "00000000000000000000000000000020",
    hyperdriveBigRetail: "00000000000000000000000000000021",
    neonBranch: "step-20",
    resourcePrefix: "learn-mcp-step-20-dev",
    // Local dev shows the upgrade link to every client.
    noUpsellRedirectOrigins: [],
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
  if (mode === "staging") throw new Error("Step 20 has no staging Worker (see the top of environments.ts). Use --mode production.");
  throw new Error(`Unknown mode "${mode}". Use --mode production (cf dev uses development).`);
}
