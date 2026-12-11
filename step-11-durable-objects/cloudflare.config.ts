import { bindings, defineConfig, exports } from "cf/config";
// Importing the entry point (rather than naming its path) lets `cf workers
// types` type the Worker's exports too, so tests can call exports.default.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Step 11's Worker and its resources, copied from step 10 (and before it step 09, which step 08's
// wrangler.jsonc became with `cf migrate`). Build settings (the zod/v4 alias, the widget build) live
// in vite.config.ts, because cf builds with Cloudflare's Vite plugin.
export default defineConfig(({ mode }) => ({
	worker: {
		// Each step deploys as its own Worker, so earlier steps stay live while graded.
		name: "learn-mcp-step-11",
		// Today's date in UTC. No nodejs_compat flag: Node.js compatibility is on
		// by default for compatibility dates from 2026-08-04.
		compatibilityDate: "2026-12-11",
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
				mode === "development" ? "http://localhost:8787" : "https://learn-mcp-step-11.nafees-banquet123.workers.dev",
			),
			// Signs session cookies and the OAuth query. Set on Cloudflare by you,
			// in your own terminal: npx cf workers secrets update BETTER_AUTH_SECRET
			BETTER_AUTH_SECRET: bindings.secret(),
			// Better Auth's own database: users, sessions, OAuth clients, consents
			// and companies. Auth data only; business data never goes here.
			// Created with: npx cf d1 create --name learn-mcp-step-11-auth
			// Its migrations are Better Auth's generated SQL in ./migrations, the
			// folder `cf d1 migrations apply` reads by default. The Neon business
			// schema has its own migrations in db/migrations/.
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-11-auth",
				id: "00285234-a77c-406d-8bcc-eb4ec503d073",
			}),
			// The business database: Neon Postgres (the step-11 branch) reached
			// through Hyperdrive as the least-privilege role stockroom_app, with
			// query caching OFF: a cached answer was computed for one company, and
			// the cache can't see which company is set (lesson 19.9).
			// npm run dev connects straight to the step-11-dev branch instead, using
			// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE in .env
			// (written by npm run db:app-role).
			//
			// The SHARED database, for every company on the shared tier. It also
			// holds the tenants table, which the tenant router (src/db.ts) reads to
			// send an enterprise company to its own database instead.
			HYPERDRIVE: bindings.hyperdrive({
				id: "cf24f3f3ed4b43cea9fb807200e12334",
			}),
			// One binding per enterprise ("dedicated") company: its own Neon
			// project, learn-mcp-tenant-bigretail, step-11 branch, with the same
			// migrations. A company uses it only when its row in the tenants table
			// names it (npm run tenant:set-tier:step).
			HYPERDRIVE_TENANT_BIGRETAIL: bindings.hyperdrive({
				id: "618e41db8ad4420aae9684f8ec9d11a4",
			}),
			// A cache, never a source of truth: each company's settings are copied
			// here from Neon under org:<orgId>:settings (src/company/settings.ts).
			// Created with: npx cf kv namespaces create --title learn-mcp-step-11-cache
			CACHE: bindings.kv({
				id: "02e07601ea0b4e4687086d93300b5a97",
			}),
			// Workers AI, for embeddings (bge-m3, src/embeddings/). The binding
			// carries the account and permission, so the Worker holds no API token.
			// Tests use the test embedder instead (EMBEDDINGS=test).
			AI: bindings.ai({}),
		},
		// Step 11: the Durable Object classes this Worker exports. UserState is one
		// object per signed-in user per company (src/state/user-state.ts), with
		// SQLite storage, the backend Cloudflare recommends for new classes. This
		// entry replaces Wrangler's "migrations" list: the first deploy creates
		// the namespace. There is no env binding for it, because a Worker reaches
		// its own classes through ctx.exports (src/state/index.ts).
		exports: {
			UserState: exports.durableObject({ storage: "sqlite" }),
		},
	},
}));
