import type { ChartView } from "../../../src/widgets/views";

/** Buttons that switch the view (by month, by product, ...). The server wrote each call. */
export function ViewOptions({ options, busy, onPick }: { options: ChartView["options"]; busy: string | null; onPick: (option: ChartView["options"][number]) => void }) {
  if (options.length === 0) return null;
  return (
    <div className="row" role="group" aria-label="Change the view">
      {options.map((o) => (
        <button key={o.label} type="button" aria-pressed={o.selected} disabled={busy !== null} onClick={() => onPick(o)}>
          {busy === o.label ? "Loading…" : o.label}
        </button>
      ))}
    </div>
  );
}
