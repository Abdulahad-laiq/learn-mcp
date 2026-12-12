import { bindings, defineConfig, exports, triggers } from "cf/config";
import type { ImportBatchMessage } from "./src/imports/messages.ts";
// Importing the entry point (rather than naming its path) lets `cf workers
// types` type the Worker's exports too, so tests can call exports.default.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Step 13's Worker and its resources, copied from step 12 (and before it step 09, which step 08's
// wrangler.jsonc became with `cf migrate`). Build settings (the zod/v4 alias, the widget build) live
// in vite.config.ts, because cf builds with Cloudflare's Vite plugin.
export default defineConfig(({ mode }) => ({
	worker: {
		// Each step deploys as its own Worker, so earlier steps stay live while graded.
		name: "learn-mcp-step-13",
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
				mode === "development" ? "http://localhost:8787" : "https://learn-mcp-step-13.nafees-banquet123.workers.dev",
			),
			// Signs session cookies and the OAuth query. Set on Cloudflare by you,
			// in your own terminal: npx cf workers secrets update BETTER_AUTH_SECRET
			BETTER_AUTH_SECRET: bindings.secret(),
			// Better Auth's own database: users, sessions, OAuth clients, consents
			// and companies. Auth data only; business data never goes here.
			// Created with: npx cf d1 create --name learn-mcp-step-13-auth
			// Its migrations are Better Auth's generated SQL in ./migrations, the
			// folder `cf d1 migrations apply` reads by default. The Neon business
			// schema has its own migrations in db/migrations/.
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-13-auth",
				id: "0278bef8-fcad-492f-a872-892b64002719",
			}),
			// The business database: Neon Postgres (the step-13 branch) reached
			// through Hyperdrive as the least-privilege role stockroom_app, with
			// query caching OFF: a cached answer was computed for one company, and
			// the cache can't see which company is set (lesson 19.9).
			// npm run dev connects straight to the same step-13 branch (no -dev branch
			// in step 13 either: Neon's 10-branch limit), using
			// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE in .env
			// (written by npm run db:app-role).
			//
			// The SHARED database, for every company on the shared tier. It also
			// holds the tenants table, which the tenant router (src/db.ts) reads to
			// send an enterprise company to its own database instead.
			HYPERDRIVE: bindings.hyperdrive({
				id: "3ca6e54398134c76a7991feebc8df15b",
			}),
			// One binding per enterprise ("dedicated") company: its own Neon
			// project, learn-mcp-tenant-bigretail, step-13 branch, with the same
			// migrations. A company uses it only when its row in the tenants table
			// names it (npm run tenant:set-tier:step).
			HYPERDRIVE_TENANT_BIGRETAIL: bindings.hyperdrive({
				id: "1c3ff7765210484486830e112f45d80b",
			}),
			// A cache, never a source of truth: each company's settings are copied
			// here from Neon under org:<orgId>:settings (src/company/settings.ts).
			// Created with: npx cf kv namespaces create --title learn-mcp-step-13-cache
			CACHE: bindings.kv({
				id: "9e905943929c42198eb5a6f917af9ba1",
			}),
			// Workers AI, for embeddings (bge-m3, src/embeddings/). The binding
			// carries the account and permission, so the Worker holds no API token.
			// Tests use the test embedder instead (EMBEDDINGS=test).
			AI: bindings.ai({}),
			// Step 12: the PRODUCER side of the import queue. bulk_import_orders
			// sends one message per batch of up to 50 CSV rows here, then answers.
			// Typed, so env.ORDER_IMPORTS.sendBatch() only accepts the message shape.
			// Created with: npx cf queues create --queue-name learn-mcp-step-13-order-imports
			// The step number in the name matters: a queue has ONE consumer, so a
			// later step that copied this config with the same name would take this
			// step's messages.
			ORDER_IMPORTS: bindings.queue<ImportBatchMessage>({ name: "learn-mcp-step-13-order-imports" }),
			// Step 13: the sales report Workflow, which this same Worker exports
			// (see exports below). start_sales_report calls
			// env.SALES_REPORTS.create({ id, params }), and the status and approval
			// tools find a run again with env.SALES_REPORTS.get(id). Nothing to
			// create by hand: the first deploy creates the Workflow.
			SALES_REPORTS: bindings.workflow({
				// Must match SALES_REPORT_WORKFLOW in src/reports/params.ts.
				name: "learn-mcp-step-13-sales-report",
				worker: "learn-mcp-step-13",
				exportName: "SalesReportWorkflow",
			}),
		},
		// Step 12: the CONSUMER side. The same Worker receives the messages in its
		// queue() handler (src/index.ts), so producer and consumer share one
		// codebase, one deploy and one set of bindings.
		triggers: [
			triggers.queue({
				name: "learn-mcp-step-13-order-imports",
				// Up to 10 messages (500 rows) per call: fewer database round trips...
				maxBatchSize: 10,
				// ...but a small import doesn't wait more than 5 s for a full batch.
				maxBatchTimeout: 5,
				// A message whose handler fails (Neon asleep, a timeout) is tried 3 more
				// times; the handler asks for a growing delay each time (consumer.ts).
				maxRetries: 3,
				retryDelay: 10,
				// After the last retry it moves here instead of being lost.
				// Created with: npx cf queues create --queue-name learn-mcp-step-13-order-imports-dlq
				deadLetterQueue: "learn-mcp-step-13-order-imports-dlq",
				// At most 2 consumers at once, so one big import can't take every
				// connection of the small Neon compute away from the chat.
				maxConcurrency: 2,
			}),
			// The dead-letter queue's own consumer marks the rows of each message
			// that landed there as failed, so the import still finishes and tells
			// the user what to import again (a dead-letter queue with no consumer
			// keeps messages a few days, then deletes them).
			triggers.queue({
				name: "learn-mcp-step-13-order-imports-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 3,
				retryDelay: 30,
			}),
		],
		// Step 11: the Durable Object classes this Worker exports. UserState is one
		// object per signed-in user per company (src/state/user-state.ts), with
		// SQLite storage, the backend Cloudflare recommends for new classes. This
		// entry replaces Wrangler's "migrations" list: the first deploy creates
		// the namespace. There is no env binding for it, because a Worker reaches
		// its own classes through ctx.exports (src/state/index.ts).
		exports: {
			UserState: exports.durableObject({ storage: "sqlite" }),
			// Step 13: the Workflow class (src/reports/workflow.ts). The map key is
			// the exported class; "name" is the Workflow's lasting identity, with
			// the step number in it like the queues, so step 14's copy gets runs of
			// its own instead of sharing these.
			SalesReportWorkflow: exports.workflow({ name: "learn-mcp-step-13-sales-report" }),
		},
	},
}));
