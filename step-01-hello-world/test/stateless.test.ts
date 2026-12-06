import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// Every request describes itself in _meta (2026-07-28 spec): there is no
// initialize handshake and no session to set up first.
const requestMeta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
};

// Sends one tools/call to the Worker's /mcp endpoint, the way a client would.
async function callGreet(id: number, name: string): Promise<Response> {
  return exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      // The handler checks Host to block DNS-rebinding attacks.
      host: "localhost",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      // The spec requires the method (and tool name) in headers too, so
      // gateways can route without reading the body.
      "mcp-method": "tools/call",
      "mcp-name": "greet",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "greet", arguments: { name }, _meta: requestMeta },
    }),
  });
}

// The handler may answer with plain JSON or a one-event SSE stream, so read either.
async function readJsonRpc(response: Response): Promise<unknown> {
  const text = await response.text();
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
    if (!dataLine) throw new Error(`No data line in SSE response: ${text}`);
    return JSON.parse(dataLine.slice("data:".length));
  }
  return JSON.parse(text);
}

interface GreetReply {
  id: number;
  result: { structuredContent: { greeting: string } };
}

describe("stateless server", () => {
  // 30-second timeout: the first request loads the Worker's modules, which
  // can take a few seconds.
  it("answers 20 concurrent greet calls, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `User ${i + 1}`);

    // Fire all 20 at once, so they overlap inside the same isolate.
    const responses = await Promise.all(names.map((name, i) => callGreet(i + 1, name)));

    for (const [i, response] of responses.entries()) {
      expect(response.status).toBe(200);
      const reply = (await readJsonRpc(response)) as GreetReply;
      const name = names[i]!;

      // The reply belongs to this request (same JSON-RPC id)...
      expect(reply.id).toBe(i + 1);
      // ...and is exactly this request's greeting, with no one else's name.
      expect(reply.result.structuredContent.greeting).toBe(
        `Hello, ${name}! Welcome to Stockroom's MCP server.`,
      );
    }
  }, 30_000);
});
