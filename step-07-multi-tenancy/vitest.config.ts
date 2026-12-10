import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { createTestDatabase } from "./test/neon-test-db.ts";

// Runs the tests inside the Workers runtime (workerd), using the same
// wrangler.jsonc as `wrangler dev` and `wrangler deploy`.
export default defineConfig(async () => {
  // Read Better Auth's SQL here, in Node, so test/setup.ts can apply it to the
  // test's own empty D1 database inside the Workers runtime.
  const migrations = await readD1Migrations("./migrations");
  // A real, migrated Postgres for this run only (see test/neon-test-db.ts).
  const { ownerUrl, connectorUrl, tenants } = await createTestDatabase();
  // The plugin takes the HYPERDRIVE binding's local connection string from this
  // variable (the same one wrangler dev reads), so point it at the test branch
  // as the connector role, overriding any .env from npm run dev.
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = connectorUrl;
  // The same for each dedicated company's binding: its own test database.
  for (const [binding, db] of Object.entries(tenants)) {
    process.env[`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}`] = db.connectorUrl;
  }
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          // Test-only values, so the tests never depend on your .dev.vars.
          bindings: {
            BETTER_AUTH_SECRET: "test-secret-for-vitest-only-0123456789abcdef",
            BETTER_AUTH_URL: "http://localhost",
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
    },
  };
});
