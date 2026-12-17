// Used only by Better Auth's CLI to generate the D1 schema:
//   npm run auth:generate
// It builds the same config as the Worker (src/auth/create-auth.ts), so the
// generated tables always match the plugins we use. The CLI runs in Node, not
// in Workers, so there is no D1 binding here. An empty in-memory SQLite
// database stands in for it: D1 is SQLite, so the CLI writes the SQL to create
// every table, which `npm run db:migrate:local`, `db:migrate:staging` and `db:migrate:production` apply.
import { DatabaseSync } from "node:sqlite";
import { createAuth } from "./src/auth/create-auth";

export const auth = createAuth({
  database: new DatabaseSync(":memory:"),
  baseURL: "http://localhost:8787",
  secret: "schema-generation-only-not-a-real-secret",
});
