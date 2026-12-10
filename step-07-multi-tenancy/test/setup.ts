import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll } from "vitest";
import { signUpAndConnect } from "./auth";
import { SLOW, useToken } from "./mcp";

// Every test file starts with Better Auth's tables in its D1 database.
// Applying is idempotent: migrations already applied are skipped.
const testEnv = env as typeof env & { TEST_MIGRATIONS: D1Migration[] };
await applyD1Migrations(testEnv.AUTH_DB, testEnv.TEST_MIGRATIONS);

// ...and with a signed-in user whose token every MCP request sends.
beforeAll(async () => {
  useToken((await signUpAndConnect("Default User")).token);
}, SLOW);
