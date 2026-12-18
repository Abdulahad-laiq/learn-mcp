import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { createTestDatabase } from "./test/neon-test-db.ts";

// Runs the tests inside the Workers runtime (workerd), using the same
// cloudflare.config.ts as `cf dev` and `cf deploy`.
export default defineConfig(async () => {
  // Read Better Auth's SQL here, in Node, so test/setup.ts can apply it to the
  // test's own empty D1 database inside the Workers runtime.
  const migrations = await readD1Migrations("./migrations");
  // A real, migrated Postgres for this run only (see test/neon-test-db.ts).
  const { ownerUrl, connectorUrl, tenants } = await createTestDatabase();
  // The plugin takes the HYPERDRIVE binding's local connection string from this
  // variable, so point it at the test branch
  // as the connector role, overriding any .env from npm run dev.
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = connectorUrl;
  // The same for each dedicated company's binding: its own test database.
  for (const [binding, db] of Object.entries(tenants)) {
    process.env[`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}`] = db.connectorUrl;
  }
  return {
    plugins: [
      cloudflareTest({
        // Read the Worker and its bindings from cloudflare.config.ts.
        config: true,
        // Bindings that only exist on Cloudflare (the AI binding) are not
        // connected to your account: tests and CI need no network and no
        // Cloudflare login, and never spend Workers AI allowance.
        remoteBindings: false,
        miniflare: {
          // Test-only values, so the tests never depend on your .dev.vars.
          bindings: {
            // The deterministic test embedder instead of bge-m3 (src/embeddings/).
            EMBEDDINGS: "test",
            BETTER_AUTH_SECRET: "test-secret-for-vitest-only-0123456789abcdef",
            // Step 16: the key that seals confirmations, a different one.
            CONFIRMATION_SECRET: "test-confirmation-key-for-vitest-only-0123456789",
            // Step 20: Stripe. The tests sign webhook events with this secret
            // the way Stripe does, and never call Stripe (fetch is stubbed).
            STRIPE_SECRET_KEY: "sk_test_vitest_only_not_a_real_key",
            STRIPE_WEBHOOK_SECRET: "whsec_vitest_only_0123456789abcdef",
            BETTER_AUTH_URL: "http://localhost",
            // Step 20: a test client that redirects to this origin stands in for the ChatGPT listing.
            NO_UPSELL_REDIRECT_ORIGINS: JSON.stringify(["http://localhost:9998"]),
            TEST_OWNER_DATABASE_URL: ownerUrl,
            // Owner connection strings of the dedicated test databases, by binding.
            TEST_TENANT_OWNER_URLS: JSON.stringify(Object.fromEntries(Object.entries(tenants).map(([b, db]) => [b, db.ownerUrl]))),
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
    test: {
      globalSetup: ["./test/global-setup.ts"],
      setupFiles: ["./test/setup.ts"],
      // Every query crosses the internet to Neon, and a branch that has been
      // idle needs a moment to wake up, so allow more than the 5 s default.
      testTimeout: 90_000,
      // At most four test files at once. Each file opens its own connections
      // to the one throwaway Neon branch, and with a worker per file (18 or
      // more) the branch's small compute fell behind and tests timed out at
      // random. Four ran every test green in about the same total time.
      maxWorkers: 4,
    },
  };
});
