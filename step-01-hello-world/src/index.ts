import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once, when the Worker starts. The handler holds no request data:
// it only remembers the factory, and calls it to build a fresh McpServer for
// every request. It serves Streamable HTTP at /mcp (the default route).
const handler = createMcpHandler(createServer);

// Wrap the handler in an object with fetch(): Wrangler treats a function
// default export as a WorkerEntrypoint class, not as a fetch handler.
export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
