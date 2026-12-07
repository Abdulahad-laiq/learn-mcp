import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once, when the Worker starts. The handler holds no request data:
// it only remembers the factory, and calls it to build a fresh McpServer for
// every request. It serves Streamable HTTP at /mcp (the default route).
//
// The factory hands each new server the handler's notifier, so create_note and
// delete_note can announce that the list of note:// resources changed. The
// arrow reads handler.notify only when a request arrives, after the handler
// exists. The notifier reaches only subscriptions/listen streams open on this
// same handler, in this same isolate: see NOTES.md for why that is enough here.
const handler = createMcpHandler(() => createServer(handler.notify));

// Wrap the handler in an object with fetch(): Wrangler treats a function
// default export as a WorkerEntrypoint class, not as a fetch handler.
export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
