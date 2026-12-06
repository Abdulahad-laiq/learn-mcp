import { McpServer } from "@modelcontextprotocol/server";
import { registerGetTime } from "./tools/get-time";
import { registerGreet } from "./tools/greet";

/**
 * The factory the handler calls on every request. It builds a brand-new
 * McpServer and registers the tools, so no two requests ever share a server
 * or anything that was set while answering one of them.
 */
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "1.0.0",
  });

  registerGreet(server);
  registerGetTime(server);

  return server;
}
