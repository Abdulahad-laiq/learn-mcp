import type { Row } from "./questions";

/** A small Markdown table for a tool's text result. The full rows go in structuredContent. */
export function markdownTable(rows: Row[], maxRows = 25): string {
  if (rows.length === 0) return "(no rows)";
  const columns = Object.keys(rows[0]!);
  const cell = (value: unknown): string => {
    if (value === null || value === undefined) return "";
    if (Array.isArray(value)) return value.join(", ");
    if (typeof value === "number") return value.toLocaleString("en-US", { maximumFractionDigits: 2 });
    return String(value).replace(/\|/g, "\\|");
  };
  const lines = [
    `| ${columns.join(" | ")} |`,
    `| ${columns.map(() => "---").join(" | ")} |`,
    ...rows.slice(0, maxRows).map((row) => `| ${columns.map((c) => cell(row[c])).join(" | ")} |`),
  ];
  if (rows.length > maxRows) lines.push(`(${rows.length - maxRows} more rows not shown)`);
  return lines.join("\n");
}
