import { bindings, defineConfig, exports, triggers } from "cf/config";
import type { EventsMessage } from "./src/events/messages.ts";
import type { ImportBatchMessage } from "./src/imports/messages.ts";
// Importing the entry point (rather than naming its path) lets `cf workers
// types` type the Worker's exports too, so tests can call exports.default.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
// Which resources each environment owns (development and production; step 20 has no staging).
import { environmentFor } from "./environments.ts";

// Step 20's Worker and its resources, copied from step 19 (and before it steps 18 to 09; step 08's
// wrangler.jsonc became step 09 with `cf migrate`). Build settings (the zod/v4 alias, the widget build) live
// in vite.config.ts, because cf builds with Cloudflare's Vite plugin.
//
// One config, two environments, chosen by mode (step 18 also had staging):
//   npm run dev                 development (local, Neon step-20)
//   npm run deploy              cf deploy --mode production  -> learn-mcp-step-20
// cf does not merge environment blocks the way Wrangler did: each mode returns
// one complete config, built from that environment's row in environments.ts.
export default defineConfig(({ mode }) => {
	const stage = environmentFor(mode);
	return {
	worker: {
		// Each step deploys as its own Worker, so earlier steps stay live while
		// graded. (Step 18 also had a staging Worker; step 20 has only this one.)
		name: stage.worker,
		// Custom domains, when production has one (environments.ts). Declared
		// here, cf deploy attaches them; until then the Worker is served on
		// workers.dev, which stays on so the URL keeps working.
		domains: stage.domains,
		workersDev: true,
		// Today's date in UTC. No nodejs_compat flag: Node.js compatibility is on
		// by default for compatibility dates from 2026-08-04.
		compatibilityDate: "2026-12-17",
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
			// "development" mode) serves it locally on port 8787 (vite.config.ts);
			// under Wrangler, .dev.vars overrode this, but cf keeps a text binding.
			// From step 16, steps deploy on a SECOND free Cloudflare account (docs/costs-and-cleanup.md,
			// "The D1 database limit", option 2); its workers.dev subdomain is in environments.ts.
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
			// Created with: npx cf d1 create --name learn-mcp-step-20-auth
			// Its migrations are Better Auth's generated SQL in ./migrations, the
			// folder `cf d1 migrations apply` reads by default. The Neon business
			// schema has its own migrations in db/migrations/.
			AUTH_DB: bindings.d1(stage.authDb),
			// The business database: Neon Postgres reached through Hyperdrive as the
			// least-privilege role stockroom_app, with query caching OFF: a cached
			// answer was computed for one company, and the cache can't see which
			// company is set (lesson 19.9). Step 14 started its own Neon project,
			// learn-mcp-step-14, because the first project had no room left for
			// another branch; step 20 uses a new branch, step-20, in that project,
			// made from its step-19 branch. npm run dev connects straight to the same branch, using
			// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE in .env
			// (written by npm run db:app-role).
			//
			// The SHARED database, for every company on the shared tier. It also
			// holds the tenants table, which the tenant router (src/db.ts) reads to
			// send an enterprise company to its own database instead.
			HYPERDRIVE: bindings.hyperdrive({ id: stage.hyperdrive }),
			// One binding per enterprise ("dedicated") company: its own Neon
			// project, learn-mcp-tenant-bigretail, step-20 branch, with the same
			// migrations. The first BigRetail project had no room for another
			// branch (main plus step-07 to step-15), so it was renamed
			// learn-mcp-tenant-bigretail-steps-07-15 in the Neon Console and a new
			// project took the name the scripts look for (scripts/tenants.ts). A company uses it only when its row in the tenants table
			// names it (npm run tenant:set-tier:production).
			HYPERDRIVE_TENANT_BIGRETAIL: bindings.hyperdrive({ id: stage.hyperdriveBigRetail }),
			// A cache, never a source of truth: each company's settings are copied
			// here from Neon under org:<orgId>:settings (src/company/settings.ts).
			// Created with: npx cf kv namespaces create --title learn-mcp-step-20-cache
			CACHE: bindings.kv({ id: stage.cacheKv }),
			// Workers AI, for embeddings (bge-m3, src/embeddings/). The binding
			// carries the account and permission, so the Worker holds no API token.
			// Tests use the test embedder instead (EMBEDDINGS=test).
			AI: bindings.ai({}),
			// Step 12: the PRODUCER side of the import queue. bulk_import_orders
			// sends one message per batch of up to 50 CSV rows here, then answers.
			// Typed, so env.ORDER_IMPORTS.sendBatch() only accepts the message shape.
			// Created with: npx cf queues create --queue-name learn-mcp-step-20-order-imports
			// The step number in the name matters: a queue has ONE consumer, so a
			// later step that copied this config with the same name would take this
			// step's messages.
			ORDER_IMPORTS: bindings.queue<ImportBatchMessage>({ name: `${stage.resourcePrefix}-order-imports` }),
			// Step 13: the sales report Workflow, which this same Worker exports
			// (see exports below). start_sales_report calls
			// env.SALES_REPORTS.create({ id, params }), and the status and approval
			// tools find a run again with env.SALES_REPORTS.get(id). Nothing to
			// create by hand: the first deploy creates the Workflow.
			// Step 15: the events queue (src/events/publisher.ts). create_order puts
			// one "publish" message here after its order commits; the consumer below
			// fans the company's new events out as one "deliver" message per webhook
			// subscriber. Created with: npx cf queues create --queue-name learn-mcp-step-20-events
			EVENTS: bindings.queue<EventsMessage>({ name: `${stage.resourcePrefix}-events` }),
			SALES_REPORTS: bindings.workflow({
				// Must match SALES_REPORT_WORKFLOW in src/reports/params.ts.
				name: `${stage.resourcePrefix}-sales-report`,
				worker: stage.worker,
				exportName: "SalesReportWorkflow",
			}),
		},
		// Step 12: the CONSUMER side. The same Worker receives the messages in its
		// queue() handler (src/index.ts), so producer and consumer share one
		// codebase, one deploy and one set of bindings.
		triggers: [
			triggers.queue({
				name: `${stage.resourcePrefix}-order-imports`,
				// Up to 10 messages (500 rows) per call: fewer database round trips...
				maxBatchSize: 10,
				// ...but a small import doesn't wait more than 5 s for a full batch.
				maxBatchTimeout: 5,
				// A message whose handler fails (Neon asleep, a timeout) is tried 3 more
				// times; the handler asks for a growing delay each time (consumer.ts).
				maxRetries: 3,
				retryDelay: 10,
				// After the last retry it moves here instead of being lost.
				// Created with: npx cf queues create --queue-name learn-mcp-step-20-order-imports-dlq
				deadLetterQueue: `${stage.resourcePrefix}-order-imports-dlq`,
				// At most 2 consumers at once, so one big import can't take every
				// connection of the small Neon compute away from the chat.
				maxConcurrency: 2,
			}),
			// The dead-letter queue's own consumer marks the rows of each message
			// that landed there as failed, so the import still finishes and tells
			// the user what to import again (a dead-letter queue with no consumer
			// keeps messages a few days, then deletes them).
			triggers.queue({
				name: `${stage.resourcePrefix}-order-imports-dlq`,
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 3,
				retryDelay: 30,
			}),
			// Step 15: the events queue's consumer. A failed webhook POST is retried
			// with a growing delay (publisher.ts asks for it); after the 5th attempt
			// the handler gives the delivery up itself, so no dead-letter queue is
			// needed: the event is still in the outbox for events/poll and
			// list_recent_events.
			triggers.queue({
				name: `${stage.resourcePrefix}-events`,
				maxBatchSize: 10,
				maxBatchTimeout: 2,
				maxRetries: 5,
				retryDelay: 15,
				maxConcurrency: 2,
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
			// Step 20: one per company, org:<orgId>, counting its monthly usage
			// against its plan (src/state/company-usage.ts).
			CompanyUsage: exports.durableObject({ storage: "sqlite" }),
			// Step 13: the Workflow class (src/reports/workflow.ts). The map key is
			// the exported class; "name" is the Workflow's lasting identity, with
			// the step number in it like the queues, so step 14's copy gets runs of
			// its own instead of sharing these.
			SalesReportWorkflow: exports.workflow({ name: `${stage.resourcePrefix}-sales-report` }),
		},
	},
};
});
