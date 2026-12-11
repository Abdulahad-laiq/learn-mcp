import type { WidgetState } from "./use-tool-widget";

/**
 * The states every widget shares before it has data to draw: still running,
 * an error (shown as the tool's own words, as text), or cancelled. Returns
 * null once there is data, so the widget draws itself.
 */
export function StatusView({ state, waiting }: { state: WidgetState<unknown>; waiting: string }) {
  switch (state.status) {
    case "waiting":
      return (
        <p className="notice info" role="status">
          {waiting}
        </p>
      );
    case "cancelled":
      return (
        <p className="notice info" role="status">
          This was cancelled before it finished.
        </p>
      );
    case "error":
      // React puts the message in as text, never as HTML, so a name such as
      // <img onerror=...> in an error shows as characters (book lesson 20.7).
      return (
        <p className="notice error pre-line" role="alert">
          {state.message}
        </p>
      );
    case "ready":
      return null;
  }
}
