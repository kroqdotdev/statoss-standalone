import type Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import {
  allowedMinutes,
  budgetTotals,
  budgetWindow,
  combine,
  describeBudget,
  errorBudget,
  formatMinutes,
  monthKey,
  monthWindow,
} from "./budget";
import { insertCheck, rollUpOldHours } from "./checks";
import { testDb } from "./test-db";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
// 2026-09-13 12:00 UTC.
const NOW = Date.UTC(2026, 8, 13, 12, 0, 0);

const totals = (total: number, up: number, slow = 0, hours?: number) => ({
  total,
  up,
  timeouts: 0,
  slow,
  maintenance: 0,
  latencyMs: 100,
  ...(hours !== undefined ? { hours } : {}),
});

describe("errorBudget", () => {
  it("sizes the budget from the target and 30 days", () => {
    const b = errorBudget(totals(43_200, 43_200), 99.9);
    expect(b.windowMinutes).toBe(30 * 24 * 60);
    expect(b.budgetMinutes).toBe(43);
    expect(b.uptime).toBe(100);
    expect(b.downMinutes).toBe(0);
    expect(b.remainingMinutes).toBe(43);
    // The same allowance in a 31-day month and in February.
    expect(errorBudget(totals(1, 1), 99.5).budgetMinutes).toBe(216);
    expect(allowedMinutes(99.999, 30 * 24 * 60)).toBeCloseTo(0.432);
  });

  it("applies the failed share to the 30 days", () => {
    // 1 in 1,000 checks failed over 30 days: 43 minutes.
    const b = errorBudget(totals(43_200, 43_157, 900), 99.9);
    expect(b.downMinutes).toBe(43);
    expect(b.slowMinutes).toBe(900);
    expect(b.remainingMinutes).toBe(0);
    expect(describeBudget(b)).toBe(
      "Past 30 days: 99.90% up against a 99.9% target. 43 min of the 43 min downtime budget spent. 15 h slow in total.",
    );
  });

  it("reads the same 11 minutes as a small share of 30 days", () => {
    // 11 failed checks a minute apart, over 30 days of checks.
    const b = errorBudget(totals(43_200, 43_189, 0, 720), 99.9);
    expect(b.downMinutes).toBe(11);
    expect(describeBudget(b)).toBe(
      "Past 30 days: 99.97% up against a 99.9% target. 11 min of the 43 min downtime budget spent.",
    );
  });

  it("spreads a young monitor's failures over the hours it was checked", () => {
    // Five days of checks every 5 minutes, two failed: 10 minutes of the
    // five days, against the full 30-day budget.
    const b = errorBudget(totals(1440, 1438, 0, 120), 99.9);
    expect(b.downMinutes).toBe(10);
    expect(b.budgetMinutes).toBe(43);
    expect(b.remainingMinutes).toBe(33);
    expect(describeBudget(b)).toBe(
      "Past 30 days: 99.86% up against a 99.9% target. 10 min of the 43 min downtime budget spent.",
    );
  });

  it("says when the budget is blown, and when nothing ran yet", () => {
    const b = errorBudget(totals(1000, 990), 99.9);
    expect(b.downMinutes).toBe(432);
    expect(describeBudget(b)).toBe(
      "Past 30 days: 99.00% up against a 99.9% target. 7 h 12 min down, 6 h 29 min over the 43 min budget.",
    );
    expect(describeBudget(errorBudget(totals(0, 0), 99.5))).toBe(
      "Past 30 days: no checks yet against a 99.5% target.",
    );
    expect(
      describeBudget(errorBudget(totals(100, 100), 99.9)).endsWith(
        "None of the 43 min downtime budget spent.",
      ),
    ).toBe(true);
  });
});

describe("budgetTotals", () => {
  const M = "m1";
  const STEP = 10 * MINUTE;

  /** A check every 10 minutes over [from, to), failed inside `down`. */
  function history(
    sqlite: Database.Database,
    from: number,
    to: number,
    down: Array<[number, number]>,
  ) {
    for (let ts = from; ts < to; ts += STEP) {
      const failed = down.some(([a, b]) => ts >= a && ts < b);
      insertCheck(sqlite, {
        monitorId: M,
        ts,
        ok: failed ? 0 : 1,
        statusCode: failed ? 503 : 200,
        latencyMs: failed ? null : 120,
        error: failed ? "unexpected status 503" : null,
      });
    }
  }

  const line = (sqlite: Database.Database, now: number) => {
    rollUpOldHours(sqlite, now);
    return describeBudget(errorBudget(budgetTotals(sqlite, [M], now), 99.9));
  };

  it("keeps an outage on the 30th on the 2nd, and lets it go after 30 days", () => {
    const { sqlite } = testDb(M);
    // 30 minutes down on 30 October, three failed checks.
    const outage = Date.UTC(2026, 9, 30, 15, 0);
    const down: Array<[number, number]> = [[outage, outage + 30 * MINUTE]];
    const spent =
      "Past 30 days: 99.92% up against a 99.9% target. 30 min of the 43 min downtime budget spent.";
    const nov2 = Date.UTC(2026, 10, 2, 12, 0);
    history(sqlite, Date.UTC(2026, 8, 20), nov2, down);
    expect(line(sqlite, nov2)).toBe(spent);
    // The last hour of the window that still holds 30 October.
    const nov28 = Date.UTC(2026, 10, 28, 23, 0);
    history(sqlite, nov2, nov28, down);
    expect(line(sqlite, nov28)).toBe(
      "Past 30 days: 99.93% up against a 99.9% target. 30 min of the 43 min downtime budget spent.",
    );
    // At midnight that day leaves the window, and the outage with it.
    const nov29 = Date.UTC(2026, 10, 29);
    history(sqlite, nov28, nov29, down);
    expect(line(sqlite, nov29)).toBe(
      "Past 30 days: 100% up against a 99.9% target. None of the 43 min downtime budget spent.",
    );
  });

  it("counts a young monitor's few days against the whole budget", () => {
    const { sqlite } = testDb(M);
    const now = Date.UTC(2026, 10, 7, 12, 0);
    // Added five days ago, down for 20 minutes yesterday.
    const outage = now - DAY;
    history(sqlite, now - 5 * DAY, now, [[outage, outage + 20 * MINUTE]]);
    const t = budgetTotals(sqlite, [M], now);
    expect(t.total).toBe(5 * 144);
    expect(t.hours).toBe(5 * 24);
    expect(line(sqlite, now)).toBe(
      "Past 30 days: 99.72% up against a 99.9% target. 20 min of the 43 min downtime budget spent.",
    );
  });

  it("starts the window at a midnight, before and after hours become days", () => {
    const { sqlite } = testDb(M);
    const now = Date.UTC(2026, 10, 7, 12, 0);
    history(sqlite, now - 40 * DAY, now, []);
    // Today's 12 hours and the 29 days before: the same from hours or days.
    const hourly = budgetTotals(sqlite, [M], now);
    expect(hourly.hours).toBe(29 * 24 + 12);
    expect(hourly.total).toBe((29 * 24 + 12) * 6);
    rollUpOldHours(sqlite, now);
    expect(budgetTotals(sqlite, [M], now)).toEqual(hourly);
  });
});

describe("helpers", () => {
  it("combines summaries weighting latency by successes", () => {
    expect(
      combine([
        { ...totals(10, 10), latencyMs: 100 },
        { ...totals(10, 5), latencyMs: 400 },
      ]),
    ).toEqual({ ...totals(20, 15), latencyMs: 200, latencyN: 15 });
  });

  it("leaves parts without a response time out of the mean", () => {
    expect(
      combine([
        { ...totals(10, 10), latencyMs: 100, latencyN: 4 },
        { ...totals(10, 10), latencyMs: null },
      ]).latencyMs,
    ).toBe(100);
  });

  it("ends the budget window now and starts it at midnight 29 days before", () => {
    const { start, end } = budgetWindow(NOW);
    expect(new Date(start).toISOString()).toBe("2026-08-15T00:00:00.000Z");
    expect(end).toBe(NOW + 1);
  });

  it("finds month boundaries and keys in UTC", () => {
    const { start, end } = monthWindow(NOW);
    expect(new Date(start).toISOString()).toBe("2026-09-01T00:00:00.000Z");
    expect(new Date(end).toISOString()).toBe("2026-10-01T00:00:00.000Z");
    expect(monthKey(start - 1)).toBe("2026-08");
    expect(formatMinutes(0)).toBe("0 min");
    expect(formatMinutes(125)).toBe("2 h 5 min");
  });
});
