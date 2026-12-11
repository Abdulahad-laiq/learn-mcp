import { deleteTestDatabase } from "./neon-test-db";

// vitest.config.ts creates the test database while it builds the config
// (the Worker's DATABASE_URL binding has to be known then). Vitest calls the
// function this returns once the whole run has finished, passed or failed,
// which is where the throwaway Neon branch is deleted.
export default function setup(): () => void {
  return () => deleteTestDatabase();
}
