import type { TableView } from "../../../src/widgets/views";
import { formatValue } from "./format";

/**
 * Any rows with typed columns. The tool picks the columns; this picks how a
 * column of money or dates looks. Every cell is plain {text}: React renders
 * data as text, never as HTML, so a customer called <script> shows as
 * characters (book lesson 20.7).
 */
export function DataTable({ view }: { view: Pick<TableView, "columns" | "highlight" | "currency" | "title"> & { rows: Record<string, unknown>[] } }) {
  const { columns, rows, highlight, currency } = view;
  const isBig = (row: Record<string, unknown>) => highlight !== null && Number(row[highlight.key]) >= highlight.atLeast;
  const right = (format: string) => (format === "money" || format === "count" || format === "percent" ? "num" : undefined);
  return (
    <div className="scroll-x">
      <table>
        <caption className="sr-only">{view.title}</caption>
        <thead>
          <tr>
            {columns.map((c) => (
              <th scope="col" key={c.key} className={right(c.format)}>
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i} className={isBig(row) ? "highlight" : undefined}>
              {columns.map((c, j) =>
                j === 0 ? (
                  <th scope="row" key={c.key} className={right(c.format)}>
                    {formatValue(row[c.key], c.format, currency)}
                    {isBig(row) && <span className="chip ok small-chip">{highlight!.label}</span>}
                  </th>
                ) : (
                  <td key={c.key} className={right(c.format)}>
                    {formatValue(row[c.key], c.format, currency)}
                  </td>
                ),
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
