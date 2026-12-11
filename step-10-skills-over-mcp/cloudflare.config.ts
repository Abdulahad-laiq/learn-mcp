import { bindings, defineConfig } from "cf/config";
// Importing the entry point (rather than naming its path) lets `cf workers
// types` type the Worker's exports too, so tests can call exports.default.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Step 10's Worker and its resources, copied from step 09 (which step 08's
// wrangler.jsonc became with `cf migrate`). Build settings (the zod/v4 alias, the widget build) live
// in vite.config.ts, because cf builds with Cloudflare's Vite plugin.
export default defineConfig(({ mode }) => ({
	worker: {
		// Each step deploys as its own Worker, so earlier steps stay live while graded.
		name: "learn-mcp-step-10",
		// Today's date in UTC. No nodejs_compat flag: Node.js compatibility is on
		// by default for compatibility dates from 2026-08-04.
		compatibilityDate: "2026-12-10",
		entrypoint,
		observability: {
			enabled: true,
		},
		env: {
			// Where this Worker is served. Better Auth builds its issuer, its
			// redirects and the /mcp audience from it. npm run dev (Vite's
			// "development" mode) serves it locally on port 8787 (vite.config.ts);
			// under Wrangler, .dev.vars overrode this, but cf keeps a text binding.
			BETTER_AUTH_URL: bindings.text(
				mode === "development" ? "http://localhost:8787" : "https://learn-mcp-step-10.nafees-banquet123.workers.dev",
			),
			// Signs session cookies and the OAuth query. Set on Cloudflare by you,
			// in your own terminal: npx cf workers secrets update BETTER_AUTH_SECRET
			BETTER_AUTH_SECRET: bindings.secret(),
			// Better Auth's own database: users, sessions, OAuth clients, consents
			// and companies. Auth data only; business data never goes here.
			// Created with: npx cf d1 create --name learn-mcp-step-10-auth
			// Its migrations are Better Auth's generated SQL in ./migrations, the
			// folder `cf d1 migrations apply` reads by default. The Neon business
			// schema has its own migrations in db/migrations/.
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-10-auth",
				id: "0f1527fd-17aa-41c7-a688-c8cc159792d0",
			}),
			// The business database: Neon Postgres (the step-10 branch) reached
			// through Hyperdrive as the least-privilege role stockroom_app, with
			// query caching OFF: a cached answer was computed for one company, and
			// the cache can't see which company is set (lesson 19.9).
			// npm run dev connects straight to the step-10-dev branch instead, using
			// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE in .env
			// (written by npm run db:app-role).
			//
			// The SHARED database, for every company on the shared tier. It also
			// holds the tenants table, which the tenant router (src/db.ts) reads to
			// send an enterprise company to its own database instead.
			HYPERDRIVE: bindings.hyperdrive({
				id: "395c2674a6354c138c74481b5de16af1",
			}),
			// One binding per enterprise ("dedicated") company: its own Neon
			// project, learn-mcp-tenant-bigretail, step-10 branch, with the same
			// migrations. A company uses it only when its row in the tenants table
			// names it (npm run tenant:set-tier:step).
			HYPERDRIVE_TENANT_BIGRETAIL: bindings.hyperdrive({
				id: "5827d2eff7c64dc08759c265d92e4f01",
			}),
			// A cache, never a source of truth: each company's settings are copied
			// here from Neon under org:<orgId>:settings (src/company/settings.ts).
			// Created with: npx cf kv namespaces create --title learn-mcp-step-10-cache
			CACHE: bindings.kv({
				id: "61e0f317184b49a89aa9713775da2d0e",
			}),
			// Workers AI, for embeddings (bge-m3, src/embeddings/). The binding
			// carries the account and permission, so the Worker holds no API token.
			// Tests use the test embedder instead (EMBEDDINGS=test).
			AI: bindings.ai({}),
		},
	},
}));
