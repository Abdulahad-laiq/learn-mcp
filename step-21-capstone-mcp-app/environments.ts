// The environments this server runs in, and the Cloudflare resources each one
// owns (the table came from step 18). cloudflare.config.ts picks one by
// `--mode`, and the scripts (D1 migrations, seeding) read the same table, so no
// resource ID is written down twice.
//
//   development  npm run dev and the tests, on your machine. Its D1 and KV
//                are local simulations, and it reaches the step-21 Neon
//                branch through .env (npm run db:app-role).
//   staging      learn-mcp-step-21-staging: every change lands here first, and
//                the evals run against it (instruction 7). Its own D1, KV,
//                Hyperdrive and Neon branch (step-21-staging), so a bad
//                migration or test data never touches production.
//   production   learn-mcp-step-21: what Stockroom Inventory's customers connect to.
//
// Local dev and production share the step-21 Neon branch (as in step 19).
// Nothing here is secret: IDs name a resource, and only your Cloudflare login
// can reach it. Secrets are set outside this file (SECURITY.md).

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
  /** The Neon branch (in the project named in .neon). */
  neonBranch: string;
  /**
   * Step 20: the ChatGPT listing setting (DISTRIBUTION.md, section 8). A
   * request whose OAuth client has a redirect URI on one of these origins
   * keeps every limit but gets no upgrade link, prices or upgrade_plan.
   */
  noUpsellRedirectOrigins: string[];
}

// Steps 20 and 21 live on a THIRD free Cloudflare account (the second one has no Hyperdrive slots left;
// docs/costs-and-cleanup.md, "The D1 database limit", option 2). Steps 16 to 19 stay on the second.
const WORKERS_DEV = "bispeerconsultants.workers.dev";

export const ENVIRONMENTS: Record<Mode, Environment> = {
  production: {
    worker: "learn-mcp-step-21",
    url: `https://learn-mcp-step-21.${WORKERS_DEV}`,
    // No custom domain yet. To add one later: own a domain whose DNS is on
    // this Cloudflare account, set url to it, and uncomment the line below.
    // Sign-ins are tied to the URL, so clients reconnect once after a change.
    // domains: ["mcp.example.com"],
    // Created 2026-12-18 on the third account (npx cf d1 create, npx cf kv namespaces create).
    authDb: { name: "learn-mcp-step-21-auth", id: "caeeedc4-6157-47d4-9aac-21e0d3cf103a" },
    cacheKv: "6035c7ebd2964844a67d5e96e6d36f93",
    // Created 2026-12-18 on the third account from npm run db:app-role's request, query caching off.
    hyperdrive: "b105e2c8ff53425cbfde500dd62ab487",
    neonBranch: "step-21",
    // ChatGPT's connector redirects to chatgpt.com, so its sign-ins are the
    // ChatGPT listing's (OpenAI's plugin guidelines, section 5.1).
    noUpsellRedirectOrigins: ["https://chatgpt.com"],
  },
  staging: {
    worker: "learn-mcp-step-21-staging",
    url: `https://learn-mcp-step-21-staging.${WORKERS_DEV}`,
    // Created 2026-12-21 on the third account (npx cf d1 create, npx cf kv namespaces create).
    authDb: { name: "learn-mcp-step-21-staging-auth", id: "713ced48-3bb9-4d60-b8aa-7da65e701bc4" },
    cacheKv: "8faa4aa96e504d26974ae8e00ff3aee6",
    // Hyperdrive learn-mcp-step-21-staging: created by you on 2026-12-21 from
    // npm run db:app-role:staging's request (query caching off).
    hyperdrive: "d700c2b29faa404098039c31f247865d",
    neonBranch: "step-21-staging",
    noUpsellRedirectOrigins: ["https://chatgpt.com"],
  },
  development: {
    // Never deployed: a name of its own, so a cf command run without --mode
    // (which evaluates this config as development) can't reach a real Worker.
    worker: "learn-mcp-step-21-dev",
    url: "http://localhost:8787",
    // Local simulations stand in for D1 and KV under npm run dev, so these ids
    // name no real resource: they only need to be well formed. That is on
    // purpose: a remote command run in development mode by mistake finds
    // nothing, instead of production's database.
    authDb: { name: "learn-mcp-step-21-dev-auth", id: "00000000-0000-4000-8000-000000000021" },
    cacheKv: "00000000000000000000000000000021",
    // Local dev connects straight to the step-21 branch with the strings in .env, so
    // Hyperdrive is never called; this only keeps the binding's shape.
    hyperdrive: "00000000000000000000000000000021",
    neonBranch: "step-21",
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
  if (mode === "staging" || mode === "production") return ENVIRONMENTS[mode];
  throw new Error(`Unknown mode "${mode}". Use --mode staging or --mode production (cf dev uses development).`);
}
