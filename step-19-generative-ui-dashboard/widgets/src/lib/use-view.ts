import { useState } from "react";
import type { App } from "@modelcontextprotocol/ext-apps/react";
import type { ToolCall, View } from "../../../src/widgets/views";
import { asRecord, textOf, toState, useToolWidget, type WidgetState } from "./use-tool-widget";

// The hook behind the KPI card, the table and the chart: the tool's result
// carries a `view` (src/widgets/views.ts), and the widget draws only that.
// A view of another kind, or none, shows the tool's text instead of drawing
// something wrong.

export function readView<K extends View["kind"]>(kind: K) {
  return (structured: unknown): Extract<View, { kind: K }> | null => {
    const content = asRecord(structured);
    const view = asRecord(content?.view);
    if (!view || view.kind !== kind) return null;
    // A table whose tool already returns the rows names the field instead of copying them.
    if (kind === "table" && view.rows === null && typeof view.rowsFrom === "string") {
      const rows = content?.[view.rowsFrom];
      return Array.isArray(rows) ? ({ ...view, rows } as Extract<View, { kind: K }>) : null;
    }
    return view as Extract<View, { kind: K }>;
  };
}

export function useViewWidget<K extends View["kind"]>(name: string, kind: K) {
  return useToolWidget(name, readView(kind));
}

/**
 * Runs a server-written call (a view option, "Load more") through the host,
 * as the signed-in user, and returns the new view's state.
 */
export async function runCall<K extends View["kind"]>(app: App, call: ToolCall, kind: K): Promise<WidgetState<Extract<View, { kind: K }>>> {
  try {
    const result = await app.callServerTool({ name: call.tool, arguments: call.arguments });
    const next = toState(result, readView(kind));
    return next.status === "error" && !next.message ? { status: "error", message: textOf(result) } : next;
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "That couldn't be loaded. Try again." };
  }
}

/** A small state for a widget's own follow-up call: which button is busy, and its error. */
export function useBusy() {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  return { busy, setBusy, error, setError };
}
