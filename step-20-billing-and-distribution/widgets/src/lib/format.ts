import type { Format } from "../../../src/widgets/views";

// One way to write each kind of value, used by every widget, so a revenue
// figure looks the same on the KPI card, in the table and on the chart.

const money = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const count = new Intl.NumberFormat("en-US");
const percent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 });

/** A value as text. Money gets the company's currency code when the view has one. */
export function formatValue(value: unknown, format: Format, currency: string | null = null): string {
  if (value === null || value === undefined || value === "") return "—";
  if (format === "text" || format === "date") return String(value);
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value);
  if (format === "money") return currency ? `${currency} ${money.format(n)}` : money.format(n);
  if (format === "percent") return percent.format(n);
  return count.format(n);
}

/** +12.5% / −3% / "no change", for a KPI's change against the previous period. */
export function formatChange(change: number): string {
  if (change === 0) return "no change";
  return `${change > 0 ? "+" : "−"}${percent.format(Math.abs(change))}`;
}

/** "2026-01-01 to 2026-03-31", or "All sales" when the view has no period. */
export function formatPeriod(period: { from: string | null; to: string | null } | null): string {
  if (!period || (!period.from && !period.to)) return "All sales";
  return `${period.from ?? "first sale"} to ${period.to ?? "latest sale"}`;
}
