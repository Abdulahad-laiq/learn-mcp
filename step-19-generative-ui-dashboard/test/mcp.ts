import { exports } from "cloudflare:workers";
import { expect } from "vitest";

// A tiny MCP client for the tests: it sends JSON-RPC to the Worker's /mcp
// endpoint the way a real client would.

// Every request describes itself in _meta (2026-07-28 spec): there is no
// initialize handshake and no session to set up first.
export const requestMeta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
};

// The spec requires an Mcp-Name header for these methods, mirroring a body
// field, so gateways can route without reading the body.
// Step 14: the Tasks extension adds its three methods, named by taskId.
const NAME_FIELD: Record<string, string> = {
  "tools/call": "name",
  "prompts/get": "name",
  "resources/read": "uri",
  "tasks/get": "taskId",
  "tasks/update": "taskId",
  "tasks/cancel": "taskId",
};

/** Step 14: the clientCapabilities of a client that supports MCP Tasks. */
export const TASKS_CLIENT = { extensions: { "io.modelcontextprotocol/tasks": {} } };

let nextId = 1;

// The access token sent on every request. test/setup.ts signs a user in
// before each test file; a test can switch user with useToken().
let currentToken: string | undefined;

/** Sends this token on the following requests (undefined sends none). */
export function useToken(token: string | undefined): void {
  currentToken = token;
}

/** Builds the fetch init for one JSON-RPC request. */
export function mcpRequest(method: string, params: Record<string, unknown>, id: number = nextId++, capabilities: Record<string, unknown> = {}): RequestInit {
  const headers: Record<string, string> = {
    // The handler checks Host to block DNS-rebinding attacks.
    host: "localhost",
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
  };
  if (currentToken) headers.authorization = `Bearer ${currentToken}`;
  const nameField = NAME_FIELD[method];
  if (nameField) headers["mcp-name"] = String(params[nameField]);
  return {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: { ...params, _meta: { ...requestMeta, "io.modelcontextprotocol/clientCapabilities": capabilities } },
    }),
  };
}

/** Sends one request and returns the JSON-RPC reply (a result or an error). */
export async function rpc<T = Record<string, unknown>>(
  method: string,
  params: Record<string, unknown> = {},
  capabilities: Record<string, unknown> = {},
): Promise<RpcReply<T>> {
  const id = nextId++;
  const response = await exports.default.fetch("http://localhost/mcp", mcpRequest(method, params, id, capabilities));
  expect(response.status).toBe(200);
  const reply = (await readJsonRpc(response)) as RpcReply<T>;
  expect(reply.id).toBe(id);
  return reply;
}

export interface RpcReply<T> {
  id: number;
  result: T;
  error?: { code: number; message: string; data?: unknown };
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

export interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  // The shape depends on the tool, so each test narrows what it reads.
  structuredContent: Record<string, unknown>;
}

/** Sends one tools/call and returns the JSON-RPC reply. */
export function callTool(name: string, args: Record<string, unknown>): Promise<RpcReply<ToolResult>> {
  return rpc<ToolResult>("tools/call", { name, arguments: args });
}

// The first request loads the Worker's modules, which can take a few seconds.
export const SLOW = 90_000;

/** Step 14: a tools/call from a client that supports MCP Tasks (it may get a task handle back). */
export function callToolAsTaskClient(name: string, args: Record<string, unknown>): Promise<RpcReply<Record<string, unknown>>> {
  return rpc("tools/call", { name, arguments: args }, TASKS_CLIENT);
}

/** Step 14: a tasks/* request from a client that supports MCP Tasks. */
export function taskRpc(method: "tasks/get" | "tasks/update" | "tasks/cancel", params: Record<string, unknown>): Promise<RpcReply<Record<string, unknown>>> {
  return rpc(method, params, TASKS_CLIENT);
}

// ---------------------------------------------------------------- step 16

/** The clientCapabilities of a client that can show form elicitations. */
export const ELICITATION_CLIENT = { elicitation: { form: {} } };

/** Pulls the confirmation_token out of a two-call (fallback) confirmation answer. */
export function confirmationTokenFrom(reply: RpcReply<ToolResult>): string {
  const text = reply.result?.content?.[0]?.text ?? "";
  const token = /confirmation_token "([^"]+)"/.exec(text)?.[1];
  if (!token) throw new Error(`No confirmation_token in: ${text || JSON.stringify(reply)}`);
  return token;
}

/**
 * Step 16: calls a destructive tool the way a client without elicitation
 * does, with the user saying yes: the first call returns a confirmation
 * token, the second sends it back with the same arguments. Returns the
 * second reply. (If the first call already answers, for example with a
 * permission error, that reply is returned.)
 */
export async function callConfirmed(name: string, args: Record<string, unknown>): Promise<RpcReply<ToolResult>> {
  const first = await callTool(name, args);
  if (!first.result?.content?.[0]?.text?.startsWith("Confirmation needed")) return first;
  return callTool(name, { ...args, confirmation_token: confirmationTokenFrom(first) });
}

/** A tools/call from a client that supports elicitation, optionally retrying with answers and the server's requestState. */
export function callToolWithElicitation(
  name: string,
  args: Record<string, unknown>,
  retry?: { inputResponses: Record<string, unknown>; requestState?: string },
): Promise<RpcReply<Record<string, unknown>>> {
  return rpc("tools/call", { name, arguments: args, ...retry }, ELICITATION_CLIENT);
}
