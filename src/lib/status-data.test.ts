import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { monitor, type Monitor } from "@/db/schema";
import { clearCache } from "./cache";
import { finishPlaceHours, insertCheck } from "./checks";
import { bumpCheckVersion, bumpDataVersion } from "./data-version";
import { failureRuns, rangeWindow } from "./queries";
import { RANGES, type RangeKey } from "./ranges";
import { dayFigures, LONG_RANGE_CACHE_MS, monitorView } from "./status-data";
import { testDb } from "./test-db";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
// Half past ten: the hour's bucket ends at eleven.
const NOW = Date.UTC(2026, 8, 24, 10, 30, 0);

const globals = globalThis as { __statossDb?: ReturnType<typeof testDb> };

let row: Monitor;

function check(ts: number, ok: 0 | 1) {
  insertCheck(globals.__statossDb!.sqlite, {
    monitorId: "m1",
    ts,
    ok,
    statusCode: ok ? 200 : 503,
    latencyMs: ok ? 100 : null,
    error: ok ? null : "unexpected status 503",
  });
}

/** The monitor's view at `now`, with the clock the cache reads set to it. */
function view(range: RangeKey, now: number) {
  vi.setSystemTime(now);
  return monitorView(row, range, now);
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  globals.__statossDb = testDb();
  clearCache();
  row = globals.__statossDb.db
    .select()
    .from(monitor)
    .where(eq(monitor.id, "m1"))
    .get()!;
});
afterEach(() => vi.useRealTimers());

describe("monitorView caching", () => {
  it("holds the long ranges across ticks for their cache time", () => {
    expect(LONG_RANGE_CACHE_MS).toEqual({
      "7d": 5 * MINUTE,
      "30d": 15 * MINUTE,
      "90d": 15 * MINUTE,
      "1y": 15 * MINUTE,
    });
    check(NOW - 3 * 24 * HOUR, 0);
    check(NOW - 2 * HOUR, 1);
    expect(view("1y", NOW).summary.total).toBe(2);

    // A tick lands a failed check.
    check(NOW - MINUTE, 0);
    bumpCheckVersion();
    const later = view("1y", NOW + MINUTE);
    expect(later.summary.total).toBe(2);
    // The runs, the headline and the 24 hours do not wait.
    expect(later.runs).toHaveLength(2);
    expect(later.last24h.total).toBe(2);
    expect(view("24h", NOW + MINUTE).summary.total).toBe(2);

    const expired = view("1y", NOW + 15 * MINUTE);
    expect(expired.summary.total).toBe(3);
    expect(expired.runs).toHaveLength(2);
    expect(expired.runs[0]).toMatchObject({ startTs: NOW - MINUTE });
  });

  it("shows a run as over on a long range as soon as the monitor is back", () => {
    check(NOW - 3 * MINUTE, 0);
    check(NOW - 2 * MINUTE, 0);
    expect(view("90d", NOW).runs[0]).toMatchObject({
      ongoing: true,
      recoveredTs: null,
    });
    check(NOW + MINUTE, 1);
    bumpCheckVersion();
    expect(view("90d", NOW + 2 * MINUTE).runs[0]).toMatchObject({
      ongoing: false,
      recoveredTs: NOW + MINUTE,
    });
  });

  it("drops a long range at once on an edit", () => {
    check(NOW - 2 * HOUR, 1);
    expect(view("90d", NOW).summary.total).toBe(1);
    check(NOW - MINUTE, 1);
    bumpDataVersion();
    expect(view("90d", NOW + MINUTE).summary.total).toBe(2);
  });

  it("does not keep a range past the bucket it was computed in", () => {
    const before = Date.UTC(2026, 8, 24, 10, 58, 0);
    check(before - MINUTE, 1);
    const first = view("7d", before);
    check(before, 1);
    bumpCheckVersion();
    // Two minutes on, within the five, but the hour has turned.
    const next = view("7d", before + 2 * MINUTE);
    expect(next.buckets.at(-1)!.ts).toBe(first.buckets.at(-1)!.ts + HOUR);
    expect(next.summary.total).toBe(2);
  });

  it("cuts each long range's runs from one reading, as the range would read them", () => {
    const DAY = 24 * HOUR;
    check(NOW - 9 * DAY, 1);
    // A run across the start of the 7 days, which begin at eleven.
    check(NOW - 7 * DAY - HOUR, 0);
    check(NOW - 7 * DAY + 2 * HOUR, 0);
    check(NOW - 6 * DAY, 1);
    check(NOW - 2 * DAY, 0);
    check(NOW - HOUR, 1);
    check(NOW - 10 * MINUTE, 0);
    const sqlite = globals.__statossDb!.sqlite;
    for (const range of ["7d", "30d", "90d", "1y"] as const) {
      const { start, end } = rangeWindow(RANGES[range], NOW);
      expect(view(range, NOW).runs).toEqual(
        failureRuns(sqlite, "m1", start, end),
      );
    }
    const week = view("7d", NOW).runs;
    expect(week).toHaveLength(3);
    expect(week[0]).toMatchObject({ checks: 1, ongoing: true });
    expect(week[2]).toMatchObject({
      startTs: NOW - 7 * DAY + 2 * HOUR,
      checks: 1,
      recoveredTs: NOW - 6 * DAY,
    });
    expect(view("1y", NOW).runs[2]).toMatchObject({ checks: 2 });
  });
});

describe("response times from the fastest place", () => {
  function read(ts: number, location: string, latencyMs: number) {
    insertCheck(globals.__statossDb!.sqlite, {
      monitorId: "m1",
      ts,
      ok: 1,
      statusCode: 200,
      latencyMs,
      error: null,
      location,
    });
  }

  it("gives Europe Helsinki's times when Falkenstein reads the site slower", () => {
    for (let i = 1; i <= 12; i++) {
      const ts = NOW - i * 3 * MINUTE;
      read(ts, "helsinki", 100);
      read(ts + 1000, "falkenstein", 200);
      read(ts + 2000, "kroqdotdev", 120);
    }
    for (const range of ["24h", "7d"] as const) {
      const shown = view(range, NOW);
      expect(shown.summary.latencyMs).toBe(100);
      expect(shown.buckets.every((b) => (b.latencyMs ?? 100) <= 101)).toBe(
        true,
      );
    }
    expect(view("24h", NOW).last24h.latencyMs).toBe(100);
    expect(view("7d", NOW).last24h.latencyMs).toBe(100);
    // The API and status.json say the same.
    expect(dayFigures(row, null, NOW).medianMs).toBe(100);
  });

  it("gives the median of every reading with one place alone, and the 95th percentile", () => {
    for (let i = 1; i <= 6; i++) read(NOW - i * 3 * MINUTE, "helsinki", 90 + i);
    read(NOW - 30 * MINUTE, "helsinki", 900);
    const shown = view("24h", NOW);
    expect(shown.summary.latencyMs).toBe(94);
    expect(shown.summary.latencyP95).toBe(900);
    expect(dayFigures(row, null, NOW).medianMs).toBe(94);
  });

  it("times a pinned monitor from its region, as its checks counted", () => {
    const { db, sqlite } = globals.__statossDb!;
    db.update(monitor)
      .set({ pinnedRegion: "north-america" })
      .where(eq(monitor.id, "m1"))
      .run();
    row = db.select().from(monitor).where(eq(monitor.id, "m1")).get()!;
    for (let i = 1; i <= 6; i++)
      insertCheck(sqlite, {
        monitorId: "m1",
        ts: NOW - i * 3 * MINUTE,
        ok: 1,
        statusCode: 200,
        latencyMs: 400,
        error: null,
        location: "iad",
      });
    expect(view("24h", NOW).summary.latencyMs).toBe(400);
    expect(view("7d", NOW).summary.latencyMs).toBe(400);
    expect(dayFigures(row, null, NOW).medianMs).toBe(400);
  });

  it("leaves out a reading that did not count when it was taken", () => {
    for (let i = 1; i <= 6; i++) read(NOW - i * 3 * MINUTE, "helsinki", 100);
    // The web process standing in for the box's prober: not counted.
    insertCheck(globals.__statossDb!.sqlite, {
      monitorId: "m1",
      ts: NOW - 20 * MINUTE,
      ok: 1,
      statusCode: 200,
      latencyMs: 900,
      error: null,
      location: "helsinki",
      latencyCounted: 0,
    });
    expect(view("24h", NOW).summary).toMatchObject({
      latencyMs: 100,
      latencyP95: 100,
    });
  });

  it("reads finished hours' medians from the rollups on the longer ranges", () => {
    const sqlite = globals.__statossDb!.sqlite;
    const hour = Math.floor(NOW / HOUR) * HOUR - 5 * HOUR;
    for (let i = 0; i < 20; i++)
      read(hour + i * 3 * MINUTE, "helsinki", i === 0 ? 2000 : 100);
    expect(finishPlaceHours(sqlite, NOW)).toEqual({ finished: 1, more: false });
    const bar = view("7d", NOW).buckets.find((b) => b.ts === hour);
    // One slow reading in twenty moves a mean by a fifth, a median not at all.
    expect(bar?.latencyMs).toBe(100);
  });
});
