import { describe, expect, it } from "vitest";
import { addMonths, linearForecast, previousPeriod } from "../src/sales/forecast";

// Step 19: the forecast and the KPI comparison period are plain arithmetic,
// so they are tested here without a database.

describe("previousPeriod", () => {
  it("compares whole months with the same months before", () => {
    expect(previousPeriod("2026-10-01", "2026-12-31")).toEqual({ from: "2026-07-01", to: "2026-09-30" });
    expect(previousPeriod("2026-03-01", "2026-03-31")).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(previousPeriod("2026-01-01", "2026-01-31")).toEqual({ from: "2025-12-01", to: "2025-12-31" });
  });

  it("compares any other range with the same number of days before it", () => {
    expect(previousPeriod("2026-03-10", "2026-03-16")).toEqual({ from: "2026-03-03", to: "2026-03-09" });
  });
});

describe("linearForecast", () => {
  it("carries a steady rise forward", () => {
    const history = ["2026-01", "2026-02", "2026-03", "2026-04"].map((month, i) => ({ month, revenue: 100 + 10 * i }));
    const { forecast, slope } = linearForecast(history, 2);
    expect(slope).toBe(10);
    expect(forecast).toEqual([
      { month: "2026-05", revenue: 140 },
      { month: "2026-06", revenue: 150 },
    ]);
  });

  it("never forecasts below zero, and crosses the year", () => {
    const history = ["2026-10", "2026-11", "2026-12"].map((month, i) => ({ month, revenue: 100 - 60 * i }));
    expect(linearForecast(history, 2).forecast).toEqual([
      { month: "2027-01", revenue: 0 },
      { month: "2027-02", revenue: 0 },
    ]);
  });

  it("refuses fewer than 3 months", () => {
    expect(() => linearForecast([{ month: "2026-01", revenue: 1 }], 1)).toThrow(/at least 3 months/);
  });

  it("adds months across years", () => {
    expect(addMonths("2026-11", 2)).toBe("2027-01");
    expect(addMonths("2026-01", -1)).toBe("2025-12");
  });
});
