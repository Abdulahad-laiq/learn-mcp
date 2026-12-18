import { bindings, defineConfig, exports } from "cf/config";
// Importing the entry point (rather than naming its path) lets `cf workers
// types` type the Worker's exports too, so tests can call exports.default.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
// Which resources each environment owns (development and production; no staging).
import { environmentFor } from "./environments.ts";

// Step 21's Worker (Stockroom Inventory) and its resources, copied from step 20 (and before it steps 19
// to 09; step 08's wrangler.jsonc became step 09 with `cf migrate`). Step 21 removed the sales features'
// queues and Workflow, and the dedicated-tier (BigRetail) database: NOTES.md lists what the product uses.
// Build settings (the zod/v4 alias, the widget build) live in vite.config.ts, because cf builds with
// Cloudflare's Vite plugin.
//
// One config, two environments, chosen by mode:
//   npm run dev                 development (local, Neon project learn-mcp-step-21, branch step-21)
//   npm run deploy              cf deploy --mode production  -> learn-mcp-step-21
// cf does not merge environment blocks the way Wrangler did: each mode returns
// one complete config, built from that environment's row in environments.ts.
export default defineConfig(({ mode }) => {
	const stage = environmentFor(mode);
	return {
	worker: {
		// Each step deploys as its own Worker, so earlier steps stay live while
		// graded.
		name: stage.worker,
		// Custom domains, when production has one (environments.ts). Declared
		// here, cf deploy attaches them; until then the Worker is served on
		// workers.dev, which stays on so the URL keeps working.
		domains: stage.domains,
		workersDev: true,
		// Today's date in UTC. No nodejs_compat flag: Node.js compatibility is on
		// by default for compatibility dates from 2026-08-04.
		compatibilityDate: "2026-12-18",
		entrypoint,
		// Step 17: Workers Logs AND traces. `enabled` alone turns on logs only
		// while automatic tracing is in beta, so traces are turned on by name.
		// Every request is kept (sampling rate 1): this server's traffic is
		// small, and a bug report needs the trace of THAT call. Lower the rates
		// when traffic grows (OBSERVABILITY.md).
		observability: {
			enabled: true,
			logs: { enabled: true, headSamplingRate: 1, invocationLogs: true },
			traces: { enabled: true, headSamplingRate: 1 },
		},
		env: {
			// Where this Worker is served. Better Auth builds its issuer, its
			// redirects and the /mcp audience from it. npm run dev (Vite's
			// "development" mode) serves it locally on port 8787 (vite.config.ts).
			BETTER_AUTH_URL: bindings.text(stage.url),
			// Step 20: the ChatGPT listing setting (src/billing/listing.ts), a JSON list of origins.
			NO_UPSELL_REDIRECT_ORIGINS: bindings.text(JSON.stringify(stage.noUpsellRedirectOrigins)),
			// Signs session cookies and the OAuth query. Set on Cloudflare by you,
			// in your own terminal: npx cf workers secrets update BETTER_AUTH_SECRET
			BETTER_AUTH_SECRET: bindings.secret(),
			// Step 16: the HMAC key that seals confirmations of destructive tools
			// (src/security/confirm.ts). At least 32 characters, and different
			// from BETTER_AUTH_SECRET, so leaking one doesn't give away the other.
			// Set on Cloudflare by you: npx cf workers secrets update CONFIRMATION_SECRET
			CONFIRMATION_SECRET: bindings.secret(),
			// Step 20: Stripe, in TEST mode only. The secret key (sk_test_...) is
			// read only in src/billing/stripe.ts, the webhook signing secret
			// (whsec_...) only in src/billing/webhook.ts. Set on Cloudflare by you:
			//   npx cf workers secrets update STRIPE_SECRET_KEY
			//   npx cf workers secrets update STRIPE_WEBHOOK_SECRET
			STRIPE_SECRET_KEY: bindings.secret(),
			STRIPE_WEBHOOK_SECRET: bindings.secret(),
			// Better Auth's own database: users, sessions, OAuth clients, consents
			// and companies. Auth data only; business data never goes here.
			// Created with: npx cf d1 create --name learn-mcp-step-21-auth
			// Its migrations are Better Auth's generated SQL in ./migrations
			// (npm run db:migrate:local / :production). The Neon business schema
			// has its own migrations in db/migrations/.
			AUTH_DB: bindings.d1(stage.authDb),
			// The business database: Neon Postgres reached through Hyperdrive as the
			// least-privilege role stockroom_app, with query caching OFF: a cached
			// answer was computed for one company, and the cache can't see which
			// company is set (lesson 19.9). Step 21 has its own Neon project,
			// learn-mcp-step-21, because the earlier project has no room for
			// another branch (the free plan allows 10). npm run dev connects
			// straight to its step-21 branch, using
			// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE in .env
			// (written by npm run db:app-role).
			//
			// The SHARED database, for every company (Stockroom Inventory has only
			// the shared tier). It also holds the tenants table, which the tenant
			// router (src/db.ts) reads, so a dedicated tier can be added later.
			HYPERDRIVE: bindings.hyperdrive({ id: stage.hyperdrive }),
			// A cache, never a source of truth: each company's settings are copied
			// here from Neon under org:<orgId>:settings (src/company/settings.ts).
			// Created with: npx cf kv namespaces create --title learn-mcp-step-21-cache
			CACHE: bindings.kv({ id: stage.cacheKv }),
			// Workers AI, for embeddings (bge-m3, src/embeddings/). The binding
			// carries the account and permission, so the Worker holds no API token.
			// Tests use the test embedder instead (EMBEDDINGS=test).
			AI: bindings.ai({}),
		},
		// Step 11: the Durable Object classes this Worker exports. UserState is one
		// object per signed-in user per company (src/state/user-state.ts), with
		// SQLite storage, the backend Cloudflare recommends for new classes. The
		// first deploy creates the namespace. There is no env binding for it,
		// because a Worker reaches its own classes through ctx.exports
		// (src/state/index.ts).
		exports: {
			UserState: exports.durableObject({ storage: "sqlite" }),
			// Step 20: one per company, org:<orgId>, counting its monthly usage
			// against its plan (src/state/company-usage.ts).
			CompanyUsage: exports.durableObject({ storage: "sqlite" }),
		},
	},
};
});
