import { describe, expect, it } from "vitest";
import {
  fillMonths,
  historyMonths,
  historyPage,
  monthKey,
  monthsSpan,
} from "./incident-history";
import type { IncidentView } from "./incidents";

const DAY = 24 * 60 * 60 * 1000;

function view(id: string, startedAt: number): IncidentView {
  return {
    id,
    kind: "incident",
    title: id,
    status: "resolved",
    impact: "partial",
    startedAt,
    endsAt: null,
    resolvedAt: startedAt + 60_000,
    auto: false,
    postmortem: null,
    monitors: [],
    updates: [],
  };
}

describe("the incident history", () => {
  const now = Date.UTC(2026, 8, 25, 12);

  it("lists every month back through the window, quiet ones too, in the page's zone", () => {
    const months = fillMonths(
      historyMonths(now, 90, "Europe/Copenhagen"),
      [
        view("a", Date.UTC(2026, 8, 3)),
        view("b", Date.UTC(2026, 8, 20)),
        // 23:30 UTC on 31 August is 1 September in Copenhagen.
        view("c", Date.UTC(2026, 7, 31, 23, 30)),
      ],
      now - 90 * DAY,
      "Europe/Copenhagen",
    );
    expect(months.map((m) => m.label)).toEqual([
      "September 2026",
      "August 2026",
      "July 2026",
      "June 2026",
    ]);
    expect(months[0].incidents.map((i) => i.id)).toEqual(["b", "a", "c"]);
    expect(months[1].incidents).toEqual([]);
    expect(monthKey(Date.UTC(2026, 7, 31, 23, 30), "UTC")).toBe("2026-08");
  });

  it("says where in its first month the history begins", () => {
    // 30 days back from 25 September is 26 August.
    const months = historyMonths(now, 30, "UTC");
    expect(months.map((m) => [m.key, m.from])).toEqual([
      ["2026-09", null],
      ["2026-08", "26 Aug"],
    ]);
    // Leaves out what started before it, though the month is shown.
    const filled = fillMonths(
      months,
      [view("before", Date.UTC(2026, 7, 10))],
      now - 30 * DAY,
      "UTC",
    );
    expect(filled[1].incidents).toEqual([]);
  });

  it("crosses a year, and reads a span wide enough for any zone", () => {
    const jan = Date.UTC(2027, 0, 10);
    const months = historyMonths(jan, 30, "UTC");
    expect(months.map((m) => m.key)).toEqual(["2027-01", "2026-12"]);
    expect(monthsSpan(months)).toEqual({
      from: Date.UTC(2026, 11, 1) - DAY,
      to: Date.UTC(2027, 1, 1) + DAY,
    });
  });

  it("pages through the months three at a time", () => {
    const months = historyMonths(now, 365, "UTC");
    expect(months).toHaveLength(13);
    const first = historyPage(months, 0);
    expect(first.months.map((m) => m.key)).toEqual([
      "2026-09",
      "2026-08",
      "2026-07",
    ]);
    expect([first.later, first.earlier]).toEqual([false, true]);
    const last = historyPage(months, 99);
    expect(last.page).toBe(4);
    expect(last.months.map((m) => m.key)).toEqual(["2025-09"]);
    expect([last.later, last.earlier]).toEqual([true, false]);
    expect(historyPage(months, Number.NaN).page).toBe(0);
  });
});
