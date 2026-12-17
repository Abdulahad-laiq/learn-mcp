import type { ReactNode } from "react";
import { formatPeriod } from "./format";

/**
 * The heading every widget in the library starts with: a title, the period
 * the numbers cover (left out by the form and the report, which have none),
 * an optional note, and an optional action on the right.
 */
export function Header({
  title,
  period,
  note,
  action,
}: {
  title: string;
  period?: { from: string | null; to: string | null } | null;
  note?: string | null;
  action?: ReactNode;
}) {
  return (
    <header>
      <div className="row spread">
        <h1>{title}</h1>
        {period !== undefined && <span className="muted small">{formatPeriod(period)}</span>}
        {action}
      </div>
      {note && <p className="muted small">{note}</p>}
    </header>
  );
}
