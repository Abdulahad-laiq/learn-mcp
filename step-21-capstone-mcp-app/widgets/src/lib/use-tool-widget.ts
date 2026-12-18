import { useApp, useHostStyles, type App } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";
import { formatValue } from "./format";

// The one place a widget talks to the host. Every widget in this step uses
// only the standard MCP Apps client (@modelcontextprotocol/ext-apps), and
// nothing Claude-only or ChatGPT-only (no window.openai), so the same file
// works in both.

/** What the host sends us after the tool ran: the same result the model sees. */
export type ToolResult = Parameters<NonNullable<App["ontoolresult"]>>[0];

export type WidgetState<T> =
  | { status: "waiting" } // the tool is still running
  | { status: "ready"; data: T }
  | { status: "error"; message: string } // the tool returned an error the user should read
  | { status: "cancelled" };

/**
 * Connects to the host, follows its theme, and turns the tool's result into
 * state. `read` checks the structured content has the shape this widget
 * draws; it returns null when it doesn't, and the widget shows the tool's text
 * instead of drawing something wrong.
 */
export function useToolWidget<T>(name: string, read: (structured: unknown) => T | null) {
  const [state, setState] = useState<WidgetState<T>>({ status: "waiting" });
  // The arguments the model called the tool with (filters, grouping, a draft
  // order), so a button can call the tool again with the same ones.
  const [input, setInput] = useState<Record<string, unknown>>({});

  const { app, error } = useApp({
    appInfo: { name, version: "1.0.0" },
    capabilities: {},
    // Handlers are set before connecting, so the first result isn't missed.
    onAppCreated: (created) => {
      created.ontoolinput = ({ arguments: args }) => setInput(args ?? {});
      created.ontoolresult = (result) => setState(toState(result, read));
      created.ontoolcancelled = () => setState({ status: "cancelled" });
    },
  });

  // The host's theme (light or dark) and its colour and font variables, so the
  // widget matches the chat around it. styles.css has a fallback for each.
  useHostStyles(app, app?.getHostContext());

  return { app, state, setState, input, connectError: error };
}

/** The tool result as widget state: an error's text, or the structured data. */
export function toState<T>(result: ToolResult, read: (structured: unknown) => T | null): WidgetState<T> {
  if (result.isError) return { status: "error", message: textOf(result) || "The tool reported an error." };
  const data = read(result.structuredContent);
  return data ? { status: "ready", data } : { status: "error", message: textOf(result) || "The result had no data to show." };
}

/** The text parts of a tool result, joined. */
export function textOf(result: ToolResult): string {
  return (result.content ?? [])
    .map((part) => (part.type === "text" ? part.text : ""))
    .filter(Boolean)
    .join("\n");
}

/** A plain object, or null: the first check every `read` function makes. */
export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** 12345.5 -> "12,345.50" (the library's one money format, lib/format.ts). */
export const formatMoney = (n: number): string => formatValue(n, "money");
/** 12345 -> "12,345" */
export const formatCount = (n: number): string => formatValue(n, "count");

/**
 * Runs one of OUR tools through the host, as the signed-in user (book lesson
 * 20.4), and turns its result into state. The widget never holds a token and
 * never calls /mcp itself, and the server checks the company, the role and the
 * input again, exactly as it does for the model.
 */
export async function callTool<T>(app: App, name: string, args: Record<string, unknown>, read: (structured: unknown) => T | null): Promise<WidgetState<T>> {
  try {
    return toState(await app.callServerTool({ name, arguments: args }), read);
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "That didn't go through. Try again." };
  }
}

/**
 * Sends a message to the chat as if the user typed it, so the MODEL picks the
 * next tool and screen ("Open the reorder form"). A widget can't swap itself
 * for another widget; asking the chat keeps the model in charge of the flow.
 */
export async function askChat(app: App, text: string): Promise<boolean> {
  try {
    const result = await app.sendMessage({ role: "user", content: [{ type: "text", text }] });
    return result.isError !== true;
  } catch {
    return false;
  }
}

/** A small state for a widget's own follow-up call: which button is busy, and its error. */
export function useBusy() {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  return { busy, setBusy, error, setError };
}
