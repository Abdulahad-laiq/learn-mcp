import { useApp, useHostStyles, type App } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";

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

const money = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const count = new Intl.NumberFormat("en-US");

/** 12345.5 -> "12,345.50". Amounts have no currency in this data, so none is shown. */
export const formatMoney = (n: number): string => money.format(n);
/** 12345 -> "12,345" */
export const formatCount = (n: number): string => count.format(n);
