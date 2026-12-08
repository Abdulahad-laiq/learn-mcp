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
  const databaseUrl = await createTestDatabase();
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          // Test-only values, so the tests never depend on your .dev.vars.
          bindings: {
            BETTER_AUTH_SECRET: "test-secret-for-vitest-only-0123456789abcdef",
            BETTER_AUTH_URL: "http://localhost",
            DATABASE_URL: databaseUrl,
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
      testTimeout: 30_000,
    },
  };
});
