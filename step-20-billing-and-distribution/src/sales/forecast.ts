// Step 19: the sales forecast behind get_sales_forecast. Deliberately simple
// and explainable: a straight line (least squares) through the monthly
// revenue, carried forward a few months. It is an ESTIMATE of the trend, not
// a promise; the tool and the chart both say so, and say which months it used.

export interface MonthPoint {
  month: string; // YYYY-MM
  revenue: number;
}

/** "2026-11" + 2 -> "2027-01". */
export function addMonths(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  const index = y * 12 + (m - 1) + n;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
}

/**
 * The next `ahead` months on the straight-line trend through `history`
 * (oldest first). Needs at least 3 months; never forecasts below zero.
 * Returns the slope too, so the answer can say "rising by about X a month".
 */
export function linearForecast(history: MonthPoint[], ahead: number): { forecast: MonthPoint[]; slope: number } {
  if (history.length < 3) throw new Error("A forecast needs at least 3 months of sales.");
  const n = history.length;
  const xs = history.map((_, i) => i);
  const ys = history.map((p) => p.revenue);
  const meanX = xs.reduce((a, b) => a + b, 0) / n;
  const meanY = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    num += (xs[i]! - meanX) * (ys[i]! - meanY);
    den += (xs[i]! - meanX) ** 2;
  }
  const slope = den === 0 ? 0 : num / den;
  const intercept = meanY - slope * meanX;
  const last = history[n - 1]!.month;
  const forecast = Array.from({ length: ahead }, (_, k) => ({
    month: addMonths(last, k + 1),
    revenue: Math.max(0, Math.round((intercept + slope * (n + k)) * 100) / 100),
  }));
  return { forecast, slope: Math.round(slope * 100) / 100 };
}

/** The last day of a YYYY-MM month, as YYYY-MM-DD. */
function monthEnd(month: string): string {
  return new Date(Date.parse(`${addMonths(month, 1)}-01T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}

/**
 * The period just before from..to (both YYYY-MM-DD), for the KPIs' "vs
 * previous period". Whole calendar months compare with the same number of
 * months before (a quarter with the quarter before, November with October);
 * any other range with the same number of days before it.
 */
export function previousPeriod(from: string, to: string): { from: string; to: string } {
  const fromMonth = from.slice(0, 7);
  const toMonth = to.slice(0, 7);
  if (from.endsWith("-01") && to === monthEnd(toMonth)) {
    const [fy, fm] = fromMonth.split("-").map(Number) as [number, number];
    const [ty, tm] = toMonth.split("-").map(Number) as [number, number];
    const months = (ty * 12 + tm) - (fy * 12 + fm) + 1;
    return { from: `${addMonths(fromMonth, -months)}-01`, to: monthEnd(addMonths(toMonth, -months)) };
  }
  const day = 86_400_000;
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  const days = Math.round((end - start) / day) + 1;
  const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
  return { from: iso(start - days * day), to: iso(start - day) };
}
