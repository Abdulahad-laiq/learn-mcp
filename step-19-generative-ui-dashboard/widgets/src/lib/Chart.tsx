import type { ChartView } from "../../../src/widgets/views";
import { formatValue } from "./format";

/**
 * A line over time or bars for a ranking, drawn with plain SVG and HTML (no
 * chart library, so the widget stays small). Every point also appears as text
 * in a list, so the chart doesn't rely on shape or colour alone, and an
 * estimate (a forecast) is labelled as one, never shown as fact.
 */
export function Chart({ view }: { view: Pick<ChartView, "shape" | "series" | "format" | "currency"> }) {
  const all = view.series.flatMap((s) => s.points.map((p) => p.value));
  const max = Math.max(1, ...all);
  return view.shape === "line" ? <LineChart view={view} max={max} /> : <BarChart view={view} max={max} />;
}

function BarChart({ view, max }: { view: Pick<ChartView, "series" | "format" | "currency">; max: number }) {
  // A ranking has one series; extra ones would be drawn as further lists.
  return (
    <>
      {view.series.map((series) => (
        <figure className="chart" key={series.name}>
          <figcaption className="muted small">
            {series.name}
            {series.estimate ? " (estimate)" : ""}, biggest first
          </figcaption>
          <ol className="bars">
            {series.points.map((p) => (
              <li key={p.label} className="bar-row">
                <span className="bar-label" title={p.label}>
                  {p.label}
                </span>
                <span className="bar-track" aria-hidden="true">
                  <span className={`bar${series.estimate ? " estimate" : ""}`} style={{ width: `${(100 * p.value) / max}%` }} />
                </span>
                <span className="num">{formatValue(p.value, view.format, view.currency)}</span>
              </li>
            ))}
          </ol>
        </figure>
      ))}
    </>
  );
}

function LineChart({ view, max }: { view: Pick<ChartView, "series" | "format" | "currency">; max: number }) {
  // The x axis is the union of every series' labels in order, so a forecast
  // continues after the actual months.
  const labels: string[] = [];
  for (const s of view.series) for (const p of s.points) if (!labels.includes(p.label)) labels.push(p.label);
  const W = 600;
  const H = 180;
  const x = (label: string) => (labels.length < 2 ? W / 2 : (labels.indexOf(label) * (W - 20)) / (labels.length - 1) + 10);
  const y = (value: number) => H - 10 - (value * (H - 20)) / max;
  return (
    <figure className="chart">
      <svg viewBox={`0 0 ${W} ${H}`} className="line-chart" role="img" aria-label={view.series.map((s) => s.name).join(" and ")}>
        <line x1="10" y1={H - 10} x2={W - 10} y2={H - 10} className="axis" />
        {view.series.map((s) => (
          <polyline
            key={s.name}
            className={s.estimate ? "line estimate" : "line"}
            points={s.points.map((p) => `${x(p.label)},${y(p.value)}`).join(" ")}
          />
        ))}
        {view.series.flatMap((s) => s.points.map((p) => <circle key={`${s.name}-${p.label}`} cx={x(p.label)} cy={y(p.value)} r="3" className={s.estimate ? "dot estimate" : "dot"} />))}
      </svg>
      <figcaption className="muted small">
        {labels.length > 0 && `${labels[0]} to ${labels[labels.length - 1]}`}
        {view.series.some((s) => s.estimate) && " · dashed line is an estimate"}
      </figcaption>
      <details>
        <summary className="small">Values</summary>
        {view.series.map((s) => (
          <ul key={s.name} className="small">
            {s.points.map((p) => (
              <li key={p.label}>
                {s.name}
                {s.estimate ? " (estimate)" : ""}, {p.label}: {formatValue(p.value, view.format, view.currency)}
              </li>
            ))}
          </ul>
        ))}
      </details>
    </figure>
  );
}
