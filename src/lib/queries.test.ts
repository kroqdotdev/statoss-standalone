import type Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import {
  backfillRollups,
  HOURLY_DAYS,
  insertCheck,
  rollUpOldHours,
} from "./checks";
import {
  bucketSeries,
  failureRuns,
  firstCheckTs,
  firstRollupTs,
  type FailureRun,
  latencyByLocation,
  locationLines,
  nearestRank,
  placePeriods,
  rangeWindow,
  readFailureRuns,
  rollupLocationLines,
  rollupSeries,
  rollupSummary,
  rollupView,
  sliceFailureRuns,
  teamHourTotals,
  teamWindowTotals,
  windowSummary,
} from "./queries";
import { DEFAULT_RANGE, RANGES, parseRange } from "./ranges";
import { monitor, statusPage, user } from "@/db/schema";
import { testDb } from "./test-db";

const DAY = 24 * 60 * 60 * 1000;
// 2024-01-10T12:00:00Z, a fixed "now" so dates are deterministic
const NOW = Date.UTC(2024, 0, 10, 12, 0, 0);
const M = "m1";

function seed(
  db: Database.Database,
  ts: number,
  ok: 0 | 1,
  latencyMs: number | null,
) {
  insertCheck(db, {
    monitorId: M,
    ts,
    ok,
    statusCode: ok ? 200 : 500,
    latencyMs,
    error: ok ? null : "unexpected status 500",
  });
}

function fail(db: Database.Database, ts: number, error: string) {
  insertCheck(db, {
    monitorId: M,
    ts,
    ok: 0,
    statusCode: error.startsWith("unexpected") ? 503 : null,
    latencyMs: error === "timeout" ? 10_000 : null,
    error,
  });
}

describe("rangeWindow", () => {
  it("aligns daily buckets to UTC midnight and ends after now", () => {
    const { start, end } = rangeWindow(RANGES["90d"], NOW);
    expect(end).toBe(Date.UTC(2024, 0, 11));
    expect(start).toBe(Date.UTC(2023, 9, 13));
    expect((end - start) / DAY).toBe(90);
  });

  it("uses 5-minute buckets for 24 hours", () => {
    const { start, end } = rangeWindow(RANGES["24h"], NOW);
    expect(end - start).toBe(DAY);
    expect(end % 300_000).toBe(0);
    expect(end).toBeGreaterThan(NOW);
  });
});

describe("parseRange", () => {
  it("accepts known keys and falls back to the default", () => {
    expect(parseRange("7d")).toBe("7d");
    expect(parseRange("1y")).toBe("1y");
    expect(parseRange("2y")).toBe(DEFAULT_RANGE);
    expect(parseRange(undefined)).toBe(DEFAULT_RANGE);
    expect(parseRange(["24h"])).toBe(DEFAULT_RANGE);
  });
});

describe("bucketSeries", () => {
  it("returns one bucket per slot with counts, timeouts and mean latency", () => {
    const { sqlite } = testDb();
    const spec = RANGES["24h"];
    const { start } = rangeWindow(spec, NOW);
    const slot = start + 10 * spec.bucketMs;
    seed(sqlite, slot + 1000, 1, 100);
    seed(sqlite, slot + 2000, 1, 300);
    fail(sqlite, slot + 3000, "timeout");
    seed(sqlite, slot + 4000, 0, 50);

    const buckets = bucketSeries(sqlite, M, spec, NOW);
    expect(buckets).toHaveLength(spec.buckets);
    expect(buckets[0]).toEqual({
      ts: start,
      total: 0,
      up: 0,
      timeouts: 0,
      slow: 0,
      maintenance: 0,
      latencyMs: null,
    });
    expect(buckets[10]).toEqual({
      ts: slot,
      total: 4,
      up: 2,
      timeouts: 1,
      slow: 0,
      maintenance: 0,
      latencyMs: 200,
      latencyN: 2,
    });
  });

  it("counts slow successes against a threshold, and maintenance apart", () => {
    const { sqlite } = testDb();
    const spec = RANGES["24h"];
    const { start } = rangeWindow(spec, NOW);
    const slot = start + 10 * spec.bucketMs;
    seed(sqlite, slot + 1000, 1, 100);
    seed(sqlite, slot + 2000, 1, 900);
    insertCheck(sqlite, {
      monitorId: M,
      ts: slot + 3000,
      ok: 0,
      statusCode: 500,
      latencyMs: 20,
      error: "unexpected status 500",
      maintenance: 1,
    });
    const [bucket] = bucketSeries(sqlite, M, spec, NOW, 500).filter(
      (b) => b.ts === slot,
    );
    expect(bucket).toEqual({
      ts: slot,
      total: 2,
      up: 2,
      timeouts: 0,
      slow: 1,
      maintenance: 1,
      latencyMs: 500,
      latencyN: 2,
    });
    expect(bucketSeries(sqlite, M, spec, NOW)[10].slow).toBe(0);
  });

  it("ignores checks before the window and from other monitors", () => {
    const { sqlite, db } = testDb();
    seed(sqlite, rangeWindow(RANGES["24h"], NOW).start - 1, 1, 100);
    db.run(
      `INSERT INTO monitor (id, page_id, name, url) VALUES ('m2', 'p1', 'Other', 'https://other.example.com')`,
    );
    insertCheck(sqlite, {
      monitorId: "m2",
      ts: NOW - 1000,
      ok: 1,
      statusCode: 200,
      latencyMs: 10,
      error: null,
    });
    const buckets = bucketSeries(sqlite, M, RANGES["24h"], NOW);
    expect(buckets.every((b) => b.total === 0)).toBe(true);
  });
});

describe("teamWindowTotals", () => {
  it("totals each monitor of the team's pages, and no one else's", () => {
    const { sqlite, db } = testDb();
    db.insert(user)
      .values({ id: "u2", name: "Other", email: "other@example.com" })
      .run();
    db.insert(statusPage)
      .values({ id: "p2", userId: "u2", name: "Theirs", slug: "theirs" })
      .run();
    db.insert(monitor)
      .values({
        id: "m2",
        pageId: "p2",
        name: "Theirs",
        url: "https://b.example",
      })
      .run();
    seed(sqlite, NOW - 3000, 1, 100);
    fail(sqlite, NOW - 2000, "timeout");
    seed(sqlite, NOW - 2 * DAY, 1, 100);
    insertCheck(sqlite, {
      monitorId: "m2",
      ts: NOW - 1000,
      ok: 1,
      statusCode: 200,
      latencyMs: 50,
      error: null,
    });
    const totals = teamWindowTotals(sqlite, "u1", NOW - DAY, NOW + 1);
    expect([...totals]).toEqual([[M, { up: 1, total: 2 }]]);
  });
});

describe("teamHourTotals", () => {
  const HOUR = 60 * 60 * 1000;

  it("adds the monitors asked for hour by hour, and no one else's", () => {
    const { sqlite, db } = testDb();
    db.insert(user)
      .values({ id: "u2", name: "Other", email: "other@example.com" })
      .run();
    db.insert(statusPage)
      .values({ id: "p2", userId: "u2", name: "Theirs", slug: "theirs" })
      .run();
    db.insert(monitor)
      .values({
        id: "m2",
        pageId: "p2",
        name: "Theirs",
        url: "https://b.example",
      })
      .run();
    // Two hours ago: two passes; an hour ago: a pass and a failure; and
    // one long before the window.
    seed(sqlite, NOW - 2 * HOUR + 1000, 1, 100);
    seed(sqlite, NOW - 2 * HOUR + 2000, 1, 100);
    seed(sqlite, NOW - HOUR + 1000, 1, 100);
    fail(sqlite, NOW - HOUR + 2000, "timeout");
    seed(sqlite, NOW - 3 * DAY, 1, 100);
    insertCheck(sqlite, {
      monitorId: "m2",
      ts: NOW - HOUR + 1000,
      ok: 0,
      statusCode: 500,
      latencyMs: null,
      error: "unexpected status 500",
    });
    const hours = teamHourTotals(sqlite, "u1", [M, "m2"], NOW - DAY, NOW + 1);
    expect(hours).toEqual([
      { ts: NOW - 2 * HOUR, up: 2, total: 2 },
      { ts: NOW - HOUR, up: 1, total: 2 },
    ]);
    // Another team's monitor is not counted even when asked for.
    expect(teamHourTotals(sqlite, "u2", [M], NOW - DAY, NOW + 1)).toEqual([]);
    expect(teamHourTotals(sqlite, "u1", [], NOW - DAY, NOW + 1)).toEqual([]);
  });
});

describe("windowSummary", () => {
  it("totals checks, successes, timeouts and mean latency", () => {
    const { sqlite } = testDb();
    seed(sqlite, NOW - 3000, 1, 100);
    seed(sqlite, NOW - 2000, 1, 200);
    fail(sqlite, NOW - 1000, "timeout");
    expect(windowSummary(sqlite, M, NOW - DAY, NOW + 1)).toEqual({
      total: 3,
      up: 2,
      timeouts: 1,
      slow: 0,
      maintenance: 0,
      latencyMs: 150,
      latencyN: 2,
    });
  });

  it("returns zeros for an empty window", () => {
    expect(windowSummary(testDb().sqlite, M, 0, NOW)).toEqual({
      total: 0,
      up: 0,
      timeouts: 0,
      slow: 0,
      maintenance: 0,
      latencyMs: null,
      latencyN: 0,
    });
  });

  it("leaves maintenance checks out of the totals and failure runs", () => {
    const { sqlite } = testDb();
    seed(sqlite, NOW - 3000, 1, 100);
    insertCheck(sqlite, {
      monitorId: M,
      ts: NOW - 2000,
      ok: 0,
      statusCode: 503,
      latencyMs: null,
      error: "unexpected status 503",
      maintenance: 1,
    });
    expect(windowSummary(sqlite, M, NOW - DAY, NOW + 1)).toMatchObject({
      total: 1,
      up: 1,
      maintenance: 1,
    });
    expect(failureRuns(sqlite, M, NOW - DAY, NOW + 1)).toEqual([]);
  });
});

describe("failureRuns", () => {
  it("groups consecutive failures and lists them newest first", () => {
    const { sqlite } = testDb();
    const t0 = NOW - 60 * 60_000;
    seed(sqlite, t0, 1, 100);
    fail(sqlite, t0 + 1 * 60_000, "timeout"); // run A: one timeout
    seed(sqlite, t0 + 2 * 60_000, 1, 100);
    seed(sqlite, t0 + 3 * 60_000, 1, 100);
    fail(sqlite, t0 + 4 * 60_000, "unexpected status 503"); // run B: 3 checks
    fail(sqlite, t0 + 5 * 60_000, "unexpected status 503");
    fail(sqlite, t0 + 6 * 60_000, "timeout");
    seed(sqlite, t0 + 7 * 60_000, 1, 100);

    const runs = failureRuns(sqlite, M, NOW - DAY, NOW + 1);
    expect(runs).toHaveLength(2);
    expect(runs[0]).toMatchObject({
      startTs: t0 + 4 * 60_000,
      endTs: t0 + 6 * 60_000,
      checks: 3,
      timeouts: 1,
      recoveredTs: t0 + 7 * 60_000,
      ongoing: false,
    });
    expect([...runs[0].errors].sort()).toEqual([
      "timeout",
      "unexpected status 503",
    ]);
    expect(runs[1]).toMatchObject({
      startTs: t0 + 60_000,
      endTs: t0 + 60_000,
      checks: 1,
      timeouts: 1,
      errors: ["timeout"],
      recoveredTs: t0 + 2 * 60_000,
      ongoing: false,
    });
  });

  it("marks a run that includes the latest check as ongoing", () => {
    const { sqlite } = testDb();
    seed(sqlite, NOW - 3 * 60_000, 1, 100);
    fail(sqlite, NOW - 2 * 60_000, "timeout");
    fail(sqlite, NOW - 1 * 60_000, "timeout");
    const runs = failureRuns(sqlite, M, NOW - DAY, NOW + 1);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      checks: 2,
      recoveredTs: null,
      ongoing: true,
    });
  });

  it("starts a run at the first check when it fails", () => {
    const { sqlite } = testDb();
    fail(sqlite, NOW - 60_000, "fetch failed (ECONNREFUSED)");
    seed(sqlite, NOW - 30_000, 1, 100);
    const runs = failureRuns(sqlite, M, NOW - DAY, NOW + 1);
    expect(runs).toHaveLength(1);
    expect(runs[0].errors).toEqual(["fetch failed (ECONNREFUSED)"]);
  });

  it("returns nothing without failures", () => {
    const { sqlite } = testDb();
    seed(sqlite, NOW - 60_000, 1, 100);
    expect(failureRuns(sqlite, M, NOW - DAY, NOW + 1)).toEqual([]);
  });
});

describe("hourly rollups", () => {
  const HOUR = 60 * 60 * 1000;

  it("are kept in step by every insert and agree with the raw queries", () => {
    const { sqlite } = testDb();
    const spec = RANGES["7d"];
    const { start } = rangeWindow(spec, NOW);
    const hour = start + 20 * HOUR;
    seed(sqlite, hour + 1000, 1, 100);
    seed(sqlite, hour + 2000, 1, 300);
    fail(sqlite, hour + 3000, "timeout");
    insertCheck(sqlite, {
      monitorId: M,
      ts: hour + 4000,
      ok: 1,
      statusCode: 200,
      latencyMs: 900,
      error: null,
      slow: 1,
    });
    insertCheck(sqlite, {
      monitorId: M,
      ts: hour + 5000,
      ok: 0,
      statusCode: 503,
      latencyMs: null,
      error: "unexpected status 503",
      maintenance: 1,
    });
    const raw = bucketSeries(sqlite, M, spec, NOW, 500)[20];
    const rolled = rollupSeries(sqlite, M, spec, NOW)[20];
    expect(rolled).toEqual(raw);
    expect(rolled).toMatchObject({
      total: 4,
      up: 3,
      timeouts: 1,
      slow: 1,
      maintenance: 1,
      latencyMs: 433,
    });
    // The rollup also says how many hours it covers; the raw path does not.
    const { hours, ...rolledTotals } = rollupSummary(sqlite, M, start, NOW + 1);
    expect(hours).toBe(1);
    expect(rolledTotals).toEqual(windowSummary(sqlite, M, start, NOW + 1, 500));
    const row = sqlite
      .prepare(`SELECT latency_max AS max FROM check_hour WHERE ts = ?`)
      .get(hour) as { max: number };
    expect(row.max).toBe(900);
  });

  it("fold daily buckets from the hours", () => {
    const { sqlite } = testDb();
    const spec = RANGES["90d"];
    const { start } = rangeWindow(spec, NOW);
    const day = start + 10 * DAY;
    seed(sqlite, day + 1 * HOUR, 1, 100);
    seed(sqlite, day + 5 * HOUR, 1, 200);
    fail(sqlite, day + 9 * HOUR, "unexpected status 500");
    expect(rollupSeries(sqlite, M, spec, NOW)[10]).toEqual({
      ts: day,
      total: 3,
      up: 2,
      timeouts: 0,
      slow: 0,
      maintenance: 0,
      latencyMs: 150,
      latencyN: 2,
    });
    expect(rollupSeries(sqlite, M, RANGES["1y"], NOW)).toHaveLength(365);
  });

  it("can be rebuilt from the raw rows once, using the current threshold", () => {
    const { sqlite, db } = testDb();
    seed(sqlite, NOW - 3000, 1, 100);
    seed(sqlite, NOW - 2000, 1, 900);
    fail(sqlite, NOW - 1000, "timeout");
    const before = rollupSummary(sqlite, M, 0, NOW + 1);
    sqlite.prepare(`DELETE FROM check_hour`).run();
    db.run(`UPDATE monitor SET slow_threshold_ms = 500`);
    expect(backfillRollups(sqlite)).toBe(1);
    expect(rollupSummary(sqlite, M, 0, NOW + 1)).toEqual({
      ...before,
      slow: 1,
    });
    expect(backfillRollups(sqlite)).toBe(0);
  });
});

describe("old hours added up into days", () => {
  const HOUR = 60 * 60 * 1000;
  const FROM = NOW - 45 * DAY;

  /**
   * Forty-five days of checks every 40 minutes, with quiet hours, timeouts,
   * other failures, slow readings, maintenance and two locations, one of
   * which does not count toward response time, and second opinions whose
   * reading is kept.
   */
  function history(sqlite: Database.Database) {
    for (let i = 0; FROM + i * 40 * 60_000 < NOW; i++) {
      if (i % 37 >= 34) continue;
      const ts = FROM + i * 40 * 60_000 + (i % 7) * 1000;
      const location = i % 3 === 0 ? "b" : "a";
      const latencyMs = 80 + ((i * 53) % 400);
      const base = { monitorId: M, ts, location };
      if (i % 29 === 0)
        insertCheck(sqlite, {
          ...base,
          ok: 0,
          statusCode: null,
          latencyMs: 10_000,
          error: "timeout",
        });
      else if (i % 31 === 0)
        insertCheck(sqlite, {
          ...base,
          ok: 0,
          statusCode: 503,
          latencyMs: null,
          error: "unexpected status 503",
          maintenance: i % 2 === 0 ? 1 : 0,
        });
      else if (i % 23 === 0)
        insertCheck(sqlite, {
          ...base,
          ok: 1,
          statusCode: 200,
          latencyMs,
          error: null,
          location: "a",
          remoteOk: 1,
          remoteLatencyMs: latencyMs,
          remoteLocation: "b",
        });
      else
        insertCheck(sqlite, {
          ...base,
          ok: 1,
          statusCode: 200,
          latencyMs,
          error: null,
          slow: latencyMs > 400 ? 1 : 0,
          latencyCounted: location === "b" ? 0 : 1,
        });
    }
  }

  function figures(sqlite: Database.Database) {
    return {
      days90: rollupView(sqlite, M, RANGES["90d"], NOW),
      year: rollupView(sqlite, M, RANGES["1y"], NOW),
      week: rollupView(sqlite, M, RANGES["7d"], NOW),
      lines90: rollupLocationLines(sqlite, M, RANGES["90d"], NOW),
      linesYear: rollupLocationLines(sqlite, M, RANGES["1y"], NOW),
      december: rollupSummary(
        sqlite,
        M,
        Date.UTC(2023, 11, 1),
        Date.UTC(2024, 0, 1),
      ),
      oneDay: rollupSummary(
        sqlite,
        M,
        Date.UTC(2023, 11, 10),
        Date.UTC(2023, 11, 11),
      ),
    };
  }

  const count = (sqlite: Database.Database, sql: string, ...params: number[]) =>
    sqlite
      .prepare(sql)
      .pluck()
      .get(...params) as number;

  it("give the long ranges, the lines and a month's totals the same figures", () => {
    const { sqlite } = testDb();
    history(sqlite);
    const before = figures(sqlite);
    // The December figures mix days and hours once the old hours are days.
    expect(before.december.total).toBeGreaterThan(0);
    expect(before.december.hours).toBeGreaterThan(24 * 20);
    const cutoff = Math.floor((NOW - HOURLY_DAYS * DAY) / DAY) * DAY;
    const old = count(
      sqlite,
      `SELECT COUNT(*) FROM check_hour WHERE ts < ?`,
      cutoff,
    );
    expect(old).toBeGreaterThan(500);

    expect(rollUpOldHours(sqlite, NOW)).toBe(old);
    expect(
      count(sqlite, `SELECT COUNT(*) FROM check_hour WHERE ts < ?`, cutoff),
    ).toBe(0);
    expect(
      count(
        sqlite,
        `SELECT COUNT(*) FROM check_location_hour WHERE ts < ?`,
        cutoff,
      ),
    ).toBe(0);
    expect(
      count(sqlite, `SELECT MIN(ts) FROM check_hour`),
    ).toBeGreaterThanOrEqual(cutoff);
    // One row per day from the first day with checks up to the cutoff.
    expect(count(sqlite, `SELECT COUNT(*) FROM check_day`)).toBe(
      (cutoff - Math.floor(FROM / DAY) * DAY) / DAY,
    );
    expect(
      count(sqlite, `SELECT MAX(hours) FROM check_day`),
    ).toBeLessThanOrEqual(24);
    expect(figures(sqlite)).toEqual(before);

    // A second run has nothing left to add.
    expect(rollUpOldHours(sqlite, NOW)).toBe(0);
    expect(figures(sqlite)).toEqual(before);
  });

  it("gives a place's day the median and 95th percentile of its hours", () => {
    const { sqlite } = testDb();
    const day = Date.UTC(2023, 11, 5);
    const read = (ts: number, latencyMs: number) =>
      insertCheck(sqlite, {
        monitorId: M,
        ts,
        ok: 1,
        statusCode: 200,
        latencyMs,
        error: null,
        location: "webdock",
      });
    for (let h = 0; h < 4; h++)
      for (let i = 0; i < 20; i++)
        read(day + h * HOUR + i * 180_000, i >= 18 ? 900 : 100);
    rollUpOldHours(sqlite, NOW);
    const held = () =>
      sqlite
        .prepare(
          `SELECT up, latency_p50 AS p50, latency_p95 AS p95 FROM check_location_day`,
        )
        .all();
    expect(held()).toEqual([{ up: 80, p50: 100, p95: 900 }]);
    expect(placePeriods(sqlite, M, day, day + DAY, NOW)).toEqual([
      { ts: day, location: "webdock", n: 80, p50: 100, p95: 900 },
    ]);
    // A late hour of slower readings moves the day's figures toward it.
    for (let i = 0; i < 20; i++) read(day + 9 * HOUR + i * 180_000, 300);
    rollUpOldHours(sqlite, NOW);
    const [late] = held() as Array<{ up: number; p50: number; p95: number }>;
    expect(late.up).toBe(100);
    expect(late.p50).toBeGreaterThanOrEqual(100);
    expect(late.p50).toBeLessThan(300);
    // A day added up before medians were kept stands in with its mean.
    sqlite.prepare(`UPDATE check_location_day SET latency_p50 = NULL`).run();
    expect(placePeriods(sqlite, M, day, day + DAY, NOW)[0]).toMatchObject({
      n: 100,
      p50: 204,
      p95: 204,
    });
  });

  it("adds an hour that arrives late to its day", () => {
    const { sqlite } = testDb();
    const day = Date.UTC(2023, 11, 5);
    seed(sqlite, day + 2 * HOUR, 1, 100);
    rollUpOldHours(sqlite, NOW);
    seed(sqlite, day + 7 * HOUR, 0, null);
    seed(sqlite, day + 7 * HOUR + 60_000, 1, 300);
    rollUpOldHours(sqlite, NOW);
    expect(
      sqlite
        .prepare(
          `SELECT total, up, latency_sum AS sum, latency_n AS n, latency_max AS max, hours FROM check_day`,
        )
        .all(),
    ).toEqual([{ total: 3, up: 2, sum: 400, n: 2, max: 300, hours: 2 }]);
    expect(rollupSummary(sqlite, M, day, day + DAY)).toMatchObject({
      total: 3,
      up: 2,
      latencyMs: 200,
      hours: 2,
    });
  });
});

describe("locations", () => {
  it("draws one line per location, from the raw rows and from the rollups", () => {
    const { sqlite } = testDb();
    const at = NOW - 10 * 60 * 1000;
    const row = { monitorId: M, ok: 1 as const, statusCode: 200, error: null };
    insertCheck(sqlite, { ...row, ts: at, latencyMs: 40, location: "a" });
    insertCheck(sqlite, {
      ...row,
      ts: at + 1000,
      latencyMs: 60,
      location: "a",
    });
    insertCheck(sqlite, {
      ...row,
      ts: at + 2000,
      latencyMs: 90,
      location: "b",
    });
    // The second location's reading was the one kept: it counts as b's.
    insertCheck(sqlite, {
      ...row,
      ts: at + 3000,
      latencyMs: 30,
      location: "a",
      remoteOk: 1,
      remoteLatencyMs: 30,
      remoteLocation: "b",
    });
    // Maintenance and failures draw nothing.
    insertCheck(sqlite, {
      ...row,
      ts: at + 4000,
      latencyMs: 500,
      location: "a",
      maintenance: 1,
    });
    const spec = RANGES["24h"];
    const lines = locationLines(sqlite, M, spec, NOW);
    expect(lines.map((l) => l.location)).toEqual(["a", "b"]);
    const i = lines[0].up.findIndex((n) => n > 0);
    expect([lines[0].up[i], lines[0].latencySum[i]]).toEqual([2, 100]);
    expect([lines[1].up[i], lines[1].latencySum[i]]).toEqual([2, 120]);
    const rolled = rollupLocationLines(sqlite, M, RANGES["7d"], NOW);
    expect(
      rolled.map((l) => [
        l.location,
        l.up.reduce((n, v) => n + v, 0),
        l.latencySum.reduce((n, v) => n + v, 0),
      ]),
    ).toEqual([
      ["a", 2, 100],
      ["b", 2, 120],
    ]);
  });

  it("leaves readings that do not count out of the means, the slow counts and the rollups, but not their own line", () => {
    const { sqlite } = testDb();
    const at = NOW - 10 * 60 * 1000;
    const row = { monitorId: M, ok: 1 as const, statusCode: 200, error: null };
    insertCheck(sqlite, { ...row, ts: at, latencyMs: 100, location: "a" });
    insertCheck(sqlite, {
      ...row,
      ts: at + 1000,
      latencyMs: 900,
      location: "far",
      latencyCounted: 0,
    });
    const summary = windowSummary(sqlite, M, NOW - DAY, NOW + 1, 500);
    expect(summary).toMatchObject({
      total: 2,
      up: 2,
      slow: 0,
      latencyMs: 100,
      latencyN: 1,
    });
    const bucket = bucketSeries(sqlite, M, RANGES["24h"], NOW, 500).find(
      (b) => b.total > 0,
    );
    expect(bucket).toMatchObject({ total: 2, up: 2, slow: 0, latencyMs: 100 });
    const hour = rollupSeries(sqlite, M, RANGES["7d"], NOW).find(
      (b) => b.total > 0,
    );
    expect(hour).toMatchObject({ total: 2, up: 2, latencyMs: 100 });
    expect(
      sqlite
        .prepare(
          `SELECT latency_sum AS sum, latency_max AS max, latency_n AS n FROM check_hour`,
        )
        .get(),
    ).toEqual({ sum: 100, max: 100, n: 1 });
    expect(
      locationLines(sqlite, M, RANGES["24h"], NOW).map((l) => l.location),
    ).toEqual(["a", "far"]);
  });

  it("names the locations that saw a failed run", () => {
    const { sqlite } = testDb();
    const at = NOW - 10 * 60 * 1000;
    const failed = {
      monitorId: M,
      ok: 0 as const,
      statusCode: null,
      latencyMs: null,
      error: "timeout",
    };
    insertCheck(sqlite, {
      ...failed,
      ts: at,
      location: "a",
      remoteOk: 0,
      remoteLocation: "b",
    });
    insertCheck(sqlite, { ...failed, ts: at + 60_000, location: "c" });
    const [run] = failureRuns(sqlite, M, NOW - DAY, NOW);
    expect(run.locations).toEqual(["a", "b", "c"]);
  });
});

/**
 * The query failureRuns ran before it read only the failed checks: every
 * row in the window through a window function. Kept here to hold the new
 * reading to the same answers.
 */
function windowedRuns(
  db: Database.Database,
  monitorId: string,
  sinceMs: number,
  untilMs: number,
): FailureRun[] {
  const latest = db
    .prepare(
      `SELECT MAX(ts) AS ts FROM check_result
       WHERE monitor_num = (SELECT num FROM monitor WHERE id = ?) AND maintenance = 0`,
    )
    .get(monitorId) as { ts: number | null };
  const rows = db
    .prepare(
      `WITH ordered AS (
         SELECT ts, ok, error, NULLIF(location, '') AS location,
                CASE WHEN remote_ok = 0 THEN remote_location END AS agreed,
                SUM(ok) OVER (ORDER BY ts, location ROWS UNBOUNDED PRECEDING) AS grp
         FROM check_result
         WHERE monitor_num = (SELECT num FROM monitor WHERE id = ?)
           AND ts >= ? AND ts < ? AND maintenance = 0
       ),
       runs AS (
         SELECT grp,
                MIN(ts) AS startTs,
                MAX(ts) AS endTs,
                COUNT(*) AS checks,
                SUM(CASE WHEN error = 'timeout' THEN 1 ELSE 0 END) AS timeouts,
                json_group_array(DISTINCT COALESCE(error, '')) AS errors,
                json_group_array(DISTINCT COALESCE(location, '')) AS ran,
                json_group_array(DISTINCT COALESCE(agreed, '')) AS agreed
         FROM ordered
         WHERE ok = 0
         GROUP BY grp
       )
       SELECT runs.*,
              (SELECT MIN(ts) FROM ordered
               WHERE ok = 1 AND grp = runs.grp + 1) AS recoveredTs
       FROM runs
       ORDER BY startTs DESC`,
    )
    .all(monitorId, sinceMs, untilMs) as Array<{
    startTs: number;
    endTs: number;
    checks: number;
    timeouts: number;
    errors: string;
    ran: string;
    agreed: string;
    recoveredTs: number | null;
  }>;
  return rows.map((row) => ({
    startTs: row.startTs,
    endTs: row.endTs,
    checks: row.checks,
    timeouts: row.timeouts,
    errors: (JSON.parse(row.errors) as string[]).filter((e) => e !== ""),
    locations: [
      ...new Set([
        ...(JSON.parse(row.ran) as string[]),
        ...(JSON.parse(row.agreed) as string[]),
      ]),
    ]
      .filter((l) => l !== "")
      .sort(),
    recoveredTs: row.recoveredTs,
    ongoing: latest.ts !== null && row.endTs === latest.ts,
  }));
}

/** Errors come in no particular order. */
function comparable(runs: FailureRun[]) {
  return runs.map((run) => ({ ...run, errors: [...run.errors].sort() }));
}

/** A small seeded generator, so a failing case can be replayed. */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(r: () => number, list: T[]): T {
  return list[Math.floor(r() * list.length)];
}

describe("failure runs from the failed checks alone", () => {
  /** A few hundred checks: runs, flaps, maintenance, second opinions, ties. */
  function history(db: Database.Database, seed: number): number[] {
    const r = random(seed);
    const times: number[] = [];
    let ts = NOW - 6 * 60 * 60_000;
    let failing = false;
    for (let i = 0; i < 300; i++) {
      // Now and then two checks share a time, as two locations can.
      if (r() > 0.1) ts += 60_000;
      if (r() < 0.15) failing = !failing;
      const maintenance = r() < 0.08 ? 1 : 0;
      const ok = failing ? (r() < 0.1 ? 1 : 0) : r() < 0.05 ? 0 : 1;
      const asked = ok === 0 && r() < 0.5;
      insertCheck(db, {
        monitorId: M,
        ts,
        ok,
        statusCode: ok ? 200 : 503,
        latencyMs: ok ? 100 : null,
        error: ok
          ? null
          : pick(r, ["timeout", "unexpected status 503", "", "fetch failed"]),
        maintenance,
        location: pick(r, ["a", "b", "c", null]),
        remoteOk: asked ? (r() < 0.8 ? 0 : 1) : null,
        remoteLocation: asked ? pick(r, ["a", "b", "d"]) : null,
      });
      times.push(ts);
    }
    return times;
  }

  it("gives what reading the whole window gave, for any window", () => {
    for (const s of [1, 2, 3, 4, 5]) {
      const { sqlite } = testDb();
      const times = history(sqlite, s);
      const all = readFailureRuns(sqlite, M);
      const r = random(s * 7);
      const edges = [0, NOW + DAY, ...times, ...times.map((t) => t + 1)];
      for (let i = 0; i < 60; i++) {
        const a = pick(r, edges);
        const b = pick(r, edges);
        const [since, until] = a <= b ? [a, b] : [b, a];
        const expected = comparable(windowedRuns(sqlite, M, since, until));
        expect(comparable(failureRuns(sqlite, M, since, until))).toEqual(
          expected,
        );
        expect(comparable(sliceFailureRuns(all, since, until))).toEqual(
          expected,
        );
      }
    }
  });

  it("cuts a run at the start of a window, keeping what falls inside", () => {
    const { sqlite } = testDb();
    const t0 = NOW - 60 * 60_000;
    seed(sqlite, t0, 1, 100);
    fail(sqlite, t0 + 1 * 60_000, "unexpected status 503");
    fail(sqlite, t0 + 2 * 60_000, "timeout");
    fail(sqlite, t0 + 3 * 60_000, "timeout");
    seed(sqlite, t0 + 4 * 60_000, 1, 100);
    const all = readFailureRuns(sqlite, M);
    expect(sliceFailureRuns(all, t0 + 2 * 60_000, NOW + 1)).toEqual([
      {
        startTs: t0 + 2 * 60_000,
        endTs: t0 + 3 * 60_000,
        checks: 2,
        timeouts: 2,
        errors: ["timeout"],
        locations: [],
        recoveredTs: t0 + 4 * 60_000,
        ongoing: false,
      },
    ]);
    expect(sliceFailureRuns(all, 0, NOW + 1)[0]).toMatchObject({
      startTs: t0 + 60_000,
      checks: 3,
      timeouts: 2,
    });
  });

  it("has not recovered when the success falls after the end of the window", () => {
    const { sqlite } = testDb();
    const t0 = NOW - 60 * 60_000;
    fail(sqlite, t0, "timeout");
    fail(sqlite, t0 + 60_000, "timeout");
    seed(sqlite, t0 + 2 * 60_000, 1, 100);
    const all = readFailureRuns(sqlite, M);
    expect(sliceFailureRuns(all, 0, t0 + 2 * 60_000)[0]).toMatchObject({
      checks: 2,
      recoveredTs: null,
      ongoing: false,
    });
    expect(sliceFailureRuns(all, 0, t0 + 60_000)[0]).toMatchObject({
      checks: 1,
      endTs: t0,
      recoveredTs: null,
    });
    expect(sliceFailureRuns(all, t0 + 2 * 60_000, NOW)).toEqual([]);
  });

  it("does not end a run at a success inside maintenance", () => {
    const { sqlite } = testDb();
    const t0 = NOW - 60 * 60_000;
    fail(sqlite, t0, "timeout");
    insertCheck(sqlite, {
      monitorId: M,
      ts: t0 + 60_000,
      ok: 1,
      statusCode: 200,
      latencyMs: 100,
      error: null,
      maintenance: 1,
    });
    fail(sqlite, t0 + 2 * 60_000, "timeout");
    const runs = sliceFailureRuns(readFailureRuns(sqlite, M), 0, NOW + 1);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ checks: 2, ongoing: true });
  });

  it("reads the failed checks through the partial index", () => {
    const { sqlite } = testDb();
    const sources: string[] = [];
    const prepare = sqlite.prepare.bind(sqlite);
    const spy = vi.spyOn(sqlite, "prepare").mockImplementation(((
      source: string,
    ) => {
      sources.push(source);
      return prepare(source);
    }) as typeof sqlite.prepare);
    readFailureRuns(sqlite, M, 0, NOW);
    spy.mockRestore();
    const failed = sources.filter((source) => /ok = 0/.test(source));
    expect(failed).toHaveLength(1);
    const plan = (
      sqlite
        .prepare(`EXPLAIN QUERY PLAN ${failed[0]}`)
        .all(M, 0, NOW) as Array<{ detail: string }>
    )
      .map((p) => p.detail)
      .join("\n");
    expect(plan).toMatch(/USING COVERING INDEX check_result_failed_idx/);
    expect(plan).not.toMatch(/TEMP B-TREE/);
  });
});

describe("rollupView", () => {
  it("sums the range's totals from the buckets, as rollupSummary reads them", () => {
    const { sqlite } = testDb();
    const r = random(9);
    for (let i = 0; i < 400; i++) {
      const ts = NOW - Math.floor(r() * 400 * DAY);
      const ok = r() < 0.9 ? 1 : 0;
      insertCheck(sqlite, {
        monitorId: M,
        ts,
        ok,
        statusCode: ok ? 200 : 503,
        latencyMs: ok ? 1 + Math.floor(r() * 997) : null,
        error: ok ? null : r() < 0.5 ? "timeout" : "unexpected status 503",
        maintenance: r() < 0.05 ? 1 : 0,
        slow: ok && r() < 0.2 ? 1 : 0,
        latencyCounted: r() < 0.1 ? 0 : 1,
      });
    }
    for (const key of ["7d", "30d", "90d", "1y"] as const) {
      const spec = RANGES[key];
      const { start, end } = rangeWindow(spec, NOW);
      const view = rollupView(sqlite, M, spec, NOW);
      expect(view.summary).toEqual(rollupSummary(sqlite, M, start, end));
      expect(view.buckets).toEqual(rollupSeries(sqlite, M, spec, NOW));
      expect(view.summary.total).toBeGreaterThan(0);
    }
    const empty = testDb().sqlite;
    const { start, end } = rangeWindow(RANGES["1y"], NOW);
    expect(rollupView(empty, M, RANGES["1y"], NOW).summary).toEqual(
      rollupSummary(empty, M, start, end),
    );
  });
});

describe("nearestRank", () => {
  it("takes the smallest value with the share at or below it", () => {
    const ten = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(nearestRank(ten, 50)).toBe(5);
    expect(nearestRank(ten, 95)).toBe(10);
    expect(nearestRank(ten, 90)).toBe(9);
    expect(nearestRank([42], 95)).toBe(42);
    expect(nearestRank([], 50)).toBe(0);
  });
});

describe("latencyByLocation", () => {
  it("reads each passed check at the location its reading came from", () => {
    const { sqlite } = testDb();
    for (let i = 1; i <= 20; i++)
      insertCheck(sqlite, {
        monitorId: M,
        ts: NOW - i * 60_000,
        ok: 1,
        statusCode: 200,
        latencyMs: i * 10,
        error: null,
        location: "webdock",
      });
    // A second opinion whose reading was kept counts for its own place.
    insertCheck(sqlite, {
      monitorId: M,
      ts: NOW - 30 * 60_000,
      ok: 1,
      statusCode: 200,
      latencyMs: 55,
      error: null,
      location: "webdock",
      remoteOk: 1,
      remoteLatencyMs: 55,
      remoteLocation: "iad",
    });
    // Failures, maintenance, no location and rows outside the window do not.
    fail(sqlite, NOW - 31 * 60_000, "timeout");
    insertCheck(sqlite, {
      monitorId: M,
      ts: NOW - 32 * 60_000,
      ok: 1,
      statusCode: 200,
      latencyMs: 9000,
      error: null,
      maintenance: 1,
      location: "webdock",
    });
    seed(sqlite, NOW - 33 * 60_000, 1, 9000);
    insertCheck(sqlite, {
      monitorId: M,
      ts: NOW - 2 * DAY,
      ok: 1,
      statusCode: 200,
      latencyMs: 9000,
      error: null,
      location: "webdock",
    });
    expect(latencyByLocation(sqlite, M, NOW - DAY, NOW + 1)).toEqual([
      { location: "iad", n: 1, mean: 55, p50: 55, p95: 55 },
      { location: "webdock", n: 20, mean: 105, p50: 100, p95: 190 },
    ]);
  });
});

describe("firstRollupTs and firstCheckTs", () => {
  it("find where a monitor's history begins, in the rollups and the raw rows", () => {
    const { sqlite } = testDb();
    expect(firstRollupTs(sqlite, M)).toBeNull();
    expect(firstCheckTs(sqlite, M)).toBeNull();
    const first = NOW - 20 * DAY + 37 * 60_000;
    seed(sqlite, first, 1, 100);
    seed(sqlite, NOW - DAY, 1, 100);
    expect(firstCheckTs(sqlite, M)).toBe(first);
    expect(firstRollupTs(sqlite, M)).toBe(NOW - 20 * DAY);
    // Old hours become days and the raw rows go; the days still say.
    rollUpOldHours(sqlite, NOW);
    sqlite.prepare("DELETE FROM check_result").run();
    expect(firstCheckTs(sqlite, M)).toBeNull();
    expect(firstRollupTs(sqlite, M)).toBe(Date.UTC(2023, 11, 21));
  });
});
