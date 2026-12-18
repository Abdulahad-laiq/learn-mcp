import type { KpiItem } from "../../../src/widgets/views";
import { formatChange, formatValue } from "./format";

/**
 * Headline numbers as tiles: the KPI card is only this, and the chart uses it
 * for its headline. A change is shown in words and a sign, not by colour
 * alone, so it reads the same to everyone.
 */
export function KpiTiles({ items, currency }: { items: KpiItem[]; currency: string | null }) {
  return (
    <div className="tiles" role="list">
      {items.map((item) => (
        <div className="tile" role="listitem" key={item.label}>
          <div className="muted small">{item.label}</div>
          <div className="tile-value">{formatValue(item.value, item.format, currency)}</div>
          {item.change !== null && (
            <div className={`small ${item.change > 0 ? "up" : item.change < 0 ? "down" : "muted"}`}>
              {formatChange(item.change)} <span className="muted">vs previous period</span>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
