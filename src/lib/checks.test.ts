import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import {
  incident,
  incidentMonitor,
  monitor,
  statusPage,
  user,
} from "@/db/schema";
import {
  checkTableStats,
  checkTotals,
  insertCheck,
  latestCheck,
  pruneMonitorChecks,
  pruneOldChecks,
  rollUpOldHours,
  type CheckRow,
  failingSince,
  finishPlaceHours,
  insertRegionCheck,
  regionFailingSince,
  markRegionOutages,
  backfillOutages,
} from "./checks";
import { checkDetail } from "./check-detail";
import {
  bucketSeries,
  locationLines,
  placeLines,
  readFailureRuns,
  rollupPlaceLines,
  windowSummary,
} from "./queries";
import { RANGES } from "./ranges";
import { testDb } from "./test-db";
import { useTestPlaces } from "./test-places";

beforeEach(() => useTestPlaces());

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 8, 24, 10, 30, 0);

function row(monitorId: string, ts: number, extra: Partial<CheckRow> = {}) {
  return {
    monitorId,
    ts,
    ok: 1 as const,
    statusCode: 200,
    latencyMs: 40,
    error: null,
    location: "aarhus",
    ...extra,
  };
}

/** m1 from testDb and a second monitor on the same page. */
function twoMonitors() {
  const handle = testDb();
  handle.db
    .insert(monitor)
    .values({ id: "m2", pageId: "p1", name: "Second", url: "https://x.test" })
    .run();
  return handle;
}

/**
 * The plan of every statement `run` prepares, so a test can say that none
 * of them reads the whole check table.
 */
function plansOf(sqlite: Database.Database, run: () => void): string[] {
  const statements: string[] = [];
  const prepare = sqlite.prepare.bind(sqlite);
  const spy = vi.spyOn(sqlite, "prepare").mockImplementation(((
    source: string,
  ) => {
    statements.push(source);
    return prepare(source);
  }) as typeof sqlite.prepare);
  try {
    run();
  } finally {
    spy.mockRestore();
  }
  return statements.map((source) => {
    const params = new Array<null>(source.split("?").length - 1).fill(null);
    return (
      sqlite.prepare(`EXPLAIN QUERY PLAN ${source}`).all(...params) as Array<{
        detail: string;
      }>
    )
      .map((p) => p.detail)
      .join("\n");
  });
}

describe("insertCheck", () => {
  it("keeps two checks of one monitor in the same millisecond", () => {
    const { sqlite } = testDb();
    insertCheck(sqlite, row("m1", NOW));
    insertCheck(sqlite, row("m1", NOW, { location: "berlin" }));
    insertCheck(sqlite, row("m1", NOW, { latencyMs: 90 }));
    insertCheck(sqlite, row("m1", NOW, { location: null }));
    expect(
      sqlite
        .prepare(
          `SELECT ts - ? AS late, location, latency_ms AS ms FROM check_result ORDER BY ts, location`,
        )
        .all(NOW),
    ).toEqual([
      { late: 0, location: "", ms: 40 },
      { late: 0, location: "aarhus", ms: 40 },
      { late: 0, location: "berlin", ms: 40 },
      { late: 1, location: "aarhus", ms: 90 },
    ]);
    expect(latestCheck(sqlite, "m1")).toMatchObject({
      ts: NOW + 1,
      location: "aarhus",
    });
  });

  let dir: string | null = null;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  // The check row's leaf and the hour's two rollup rows: a successful check
  // writes nothing else, the key being the row. A failed one writes the
  // failed index's leaf too, and counts its region's failure on its line.
  it("writes three pages of WAL for a check in an hour that has rows, four for a failure", () => {
    dir = mkdtempSync(join(tmpdir(), "statoss-wal-"));
    const path = join(dir, "wal.db");
    const { sqlite, db } = openDb(path);
    sqlite.pragma("wal_autocheckpoint = 0");
    db.insert(user)
      .values({ id: "u1", name: "Owner", email: "owner@example.com" })
      .run();
    db.insert(statusPage)
      .values({ id: "p1", userId: "u1", name: "Example", slug: "example" })
      .run();
    db.insert(monitor)
      .values({ id: "m1", pageId: "p1", name: "Site", url: "https://x.test" })
      .run();
    const pageSize = sqlite.pragma("page_size", { simple: true }) as number;
    const pagesFor = (check: CheckRow) => {
      const before = statSync(`${path}-wal`).size;
      insertCheck(sqlite, check);
      return (statSync(`${path}-wal`).size - before) / (pageSize + 24);
    };
    const failed = { ok: 0 as const, latencyMs: null, error: "timeout" };
    insertCheck(sqlite, row("m1", NOW));
    insertCheck(sqlite, row("m1", NOW + 1000, failed));
    expect(pagesFor(row("m1", NOW + MINUTE))).toBe(3);
    expect(pagesFor(row("m1", NOW + 2 * MINUTE, failed))).toBe(4);
    sqlite.close();
  });
});

describe("an outage's start", () => {
  it("is its first failed check, not one before a pass, a maintenance window or a pause", () => {
    const { sqlite } = testDb();
    const fail = (ts: number, maintenance: 0 | 1 = 0) =>
      insertCheck(
        sqlite,
        row("m1", ts, {
          ok: 0,
          latencyMs: null,
          error: "timeout",
          maintenance,
        }),
      );
    fail(NOW - 4 * HOUR);
    // A check in maintenance passed after it.
    insertCheck(sqlite, row("m1", NOW - 3 * HOUR, { maintenance: 1 }));
    fail(NOW - 2 * MINUTE);
    fail(NOW - MINUTE);
    expect(failingSince(sqlite, "m1", NOW - MINUTE, 3 * MINUTE)).toBe(
      NOW - 2 * MINUTE,
    );
    // Without that window, a pause of hours still ends the run.
    const other = testDb().sqlite;
    insertCheck(
      other,
      row("m1", NOW - 4 * HOUR, { ok: 0, latencyMs: null, error: "timeout" }),
    );
    insertCheck(
      other,
      row("m1", NOW - MINUTE, { ok: 0, latencyMs: null, error: "timeout" }),
    );
    expect(failingSince(other, "m1", NOW - MINUTE, 3 * MINUTE)).toBe(
      NOW - MINUTE,
    );
    expect(failingSince(other, "m1", NOW + HOUR, 3 * MINUTE)).toBeNull();
  });
});

describe("a region's outage start", () => {
  it("is its own first failed run, from both tables, ended by its pass or maintenance", () => {
    const { sqlite } = testDb();
    const regionOfRow = (location: string) =>
      location === "ashburn" ? "north-america" : "europe";
    const failed = { ok: 0 as const, latencyMs: null, error: "timeout" };
    const ashburn = (ts: number, ok: 0 | 1) =>
      insertRegionCheck(sqlite, {
        monitorId: "m1",
        ts,
        region: "north-america",
        location: "ashburn",
        ok,
        statusCode: ok ? 200 : null,
        latencyMs: ok ? 40 : null,
        error: ok ? null : "timeout",
      });
    // Ashburn passed, then failed three runs: twice beside Europe's row,
    // once as the run's own row.
    ashburn(NOW - 4 * MINUTE, 1);
    insertCheck(sqlite, row("m1", NOW - 4 * MINUTE));
    ashburn(NOW - 3 * MINUTE, 0);
    insertCheck(sqlite, row("m1", NOW - 3 * MINUTE));
    ashburn(NOW - 2 * MINUTE, 0);
    insertCheck(sqlite, row("m1", NOW - 2 * MINUTE));
    insertCheck(
      sqlite,
      row("m1", NOW - MINUTE, { ...failed, location: "ashburn" }),
    );
    const since = (region: string, ts = NOW - MINUTE) =>
      regionFailingSince(sqlite, "m1", region, ts, 3 * MINUTE, regionOfRow);
    expect(since("north-america")).toBe(NOW - 3 * MINUTE);
    // Europe passed every run of its own.
    expect(since("europe")).toBeNull();
    // A maintenance run ends every region's streak.
    insertCheck(sqlite, row("m1", NOW, { maintenance: 1 }));
    ashburn(NOW, 0);
    ashburn(NOW + MINUTE, 0);
    expect(since("north-america", NOW + MINUTE)).toBe(NOW + MINUTE);
  });
});

describe("region outages", () => {
  const regionOfRow = (location: string) =>
    location === "ashburn" ? "north-america" : "europe";
  const failed = { ok: 0 as const, latencyMs: null, error: "timeout" };
  /** Ashburn fails three runs in a row; Madrid fails one run on its own. */
  function seed(sqlite: Database.Database) {
    const ashburn = (ts: number, ok: 0 | 1) =>
      insertRegionCheck(sqlite, {
        monitorId: "m1",
        ts,
        region: "north-america",
        location: "ashburn",
        ok,
        statusCode: ok ? 200 : null,
        latencyMs: ok ? 40 : null,
        error: ok ? null : "timeout",
      });
    ashburn(NOW - 5 * MINUTE, 1);
    insertCheck(sqlite, row("m1", NOW - 5 * MINUTE, failed));
    ashburn(NOW - 4 * MINUTE, 1);
    insertCheck(sqlite, row("m1", NOW - 4 * MINUTE));
    ashburn(NOW - 3 * MINUTE, 0);
    insertCheck(sqlite, row("m1", NOW - 3 * MINUTE));
    ashburn(NOW - 2 * MINUTE, 0);
    insertCheck(sqlite, row("m1", NOW - 2 * MINUTE));
    insertCheck(
      sqlite,
      row("m1", NOW - MINUTE, { ...failed, location: "ashburn" }),
    );
  }
  const lanes = (sqlite: Database.Database) =>
    Object.fromEntries(
      placeLines(sqlite, "m1", RANGES["24h"], NOW + MINUTE).map((l) => [
        l.location,
        {
          down: l.down.reduce((a, b) => a + b, 0),
          outage: l.outage.reduce((a, b) => a + b, 0),
        },
      ]),
    );
  const hourOutage = (sqlite: Database.Database) =>
    sqlite
      .prepare(
        `SELECT location, down, outage FROM check_location_hour
         WHERE monitor_id = 'm1' ORDER BY location`,
      )
      .all();

  it("marks a down region's failed runs in both tables and their hours, once", () => {
    const { sqlite } = testDb();
    seed(sqlite);
    const span = {
      region: "north-america",
      from: NOW - 3 * MINUTE,
      to: NOW - MINUTE,
    };
    expect(markRegionOutages(sqlite, "m1", [span], regionOfRow)).toBe(3);
    expect(markRegionOutages(sqlite, "m1", [span], regionOfRow)).toBe(0);
    expect(lanes(sqlite)).toEqual({
      aarhus: { down: 1, outage: 0 },
      ashburn: { down: 3, outage: 3 },
    });
    expect(hourOutage(sqlite)).toEqual([
      { location: "aarhus", down: 1, outage: 0 },
      { location: "ashburn", down: 3, outage: 3 },
    ]);
  });

  it("is backfilled from the raw checks: two failed runs in a row or more", () => {
    const { sqlite } = testDb();
    seed(sqlite);
    sqlite.exec(`UPDATE check_result SET outage = NULL`);
    sqlite.exec(`UPDATE check_region SET outage = NULL`);
    sqlite.exec(`UPDATE check_location_hour SET outage = NULL`);
    expect(backfillOutages(sqlite, regionOfRow, 2)).toBe(3);
    expect(backfillOutages(sqlite, regionOfRow, 2)).toBe(0);
    expect(lanes(sqlite)).toEqual({
      aarhus: { down: 1, outage: 0 },
      ashburn: { down: 3, outage: 3 },
    });
    expect(hourOutage(sqlite)).toEqual([
      { location: "aarhus", down: 1, outage: 0 },
      { location: "ashburn", down: 3, outage: 3 },
    ]);
  });

  it("is backfilled across a maintenance run, as the region's state passes over it", () => {
    const { sqlite } = testDb();
    const at = (ts: number, extra: Partial<CheckRow>) =>
      insertCheck(sqlite, row("m1", ts, extra));
    at(NOW - 3 * MINUTE, failed);
    at(NOW - 2 * MINUTE, { maintenance: 1 });
    at(NOW - MINUTE, failed);
    at(NOW, {});
    sqlite.exec(`UPDATE check_result SET outage = NULL`);
    expect(backfillOutages(sqlite, regionOfRow, 2)).toBe(2);
  });

  it("counts a rerun's hours from every mark, live ones included", () => {
    const { sqlite } = testDb();
    seed(sqlite);
    // Marked live from a span the streak rule would not reach.
    markRegionOutages(
      sqlite,
      "m1",
      [{ region: "europe", from: NOW - 5 * MINUTE, to: NOW - 5 * MINUTE }],
      regionOfRow,
    );
    // A newer row from an older version, after a rollback, without its mark.
    insertRegionCheck(sqlite, {
      monitorId: "m1",
      ts: NOW,
      region: "north-america",
      location: "ashburn",
      ok: 1,
      statusCode: 200,
      latencyMs: 40,
      error: null,
    });
    sqlite.exec(`UPDATE check_region SET outage = NULL WHERE ts = ${NOW}`);
    backfillOutages(sqlite, regionOfRow, 2);
    expect(hourOutage(sqlite)).toEqual([
      { location: "aarhus", down: 1, outage: 1 },
      { location: "ashburn", down: 3, outage: 3 },
    ]);
  });

  it("guesses older days from the outages the checks opened incidents for", () => {
    const { sqlite, db } = testDb();
    const old = Math.floor((NOW - 40 * DAY) / DAY) * DAY;
    const day = sqlite.prepare(
      `INSERT INTO check_location_day (monitor_id, ts, location, up, latency_sum, down, outage)
       VALUES ('m1', ?, 'iad', 1400, 0, ?, NULL)`,
    );
    day.run(old, 12);
    day.run(old + DAY, 1);
    db.insert(incident)
      .values({
        id: "i1",
        pageId: "p1",
        kind: "incident",
        title: "Website is down from North America",
        status: "resolved",
        startedAt: old + 10 * HOUR,
        resolvedAt: old + 10 * HOUR + 12 * MINUTE,
        auto: true,
        createdAt: new Date(old),
        updatedAt: new Date(old),
      })
      .run();
    db.insert(incidentMonitor)
      .values({ incidentId: "i1", monitorId: "m1" })
      .run();
    // A raw check from before marks were kept sets the backfill off.
    insertCheck(sqlite, row("m1", NOW));
    sqlite.exec(`UPDATE check_result SET outage = NULL`);
    backfillOutages(sqlite, regionOfRow, 2);
    expect(
      sqlite
        .prepare(`SELECT outage FROM check_location_day ORDER BY ts`)
        .pluck()
        .all(),
    ).toEqual([12, 0]);
  });

  it("carries into days, and a day from before it was kept is guessed", () => {
    const { sqlite } = testDb();
    const old = Math.floor((NOW - 20 * DAY) / DAY) * DAY;
    const hour = sqlite.prepare(
      `INSERT INTO check_location_hour (monitor_id, ts, location, up, latency_sum, down, outage)
       VALUES ('m1', ?, ?, ?, 0, ?, ?)`,
    );
    // Kept: one of two failures was an outage.
    hour.run(old, "aarhus", 50, 2, 1);
    // From before: nothing passed, so all of it was down.
    hour.run(old + HOUR, "ashburn", 0, 4, null);
    // From before: something passed, so none of it is called down.
    hour.run(old + HOUR, "oslo", 50, 1, null);
    rollUpOldHours(sqlite, NOW);
    const day = sqlite.prepare(
      `INSERT INTO check_location_day (monitor_id, ts, location, up, latency_sum, down, outage)
       VALUES ('m1', ?, 'iad', 0, 0, 3, NULL)`,
    );
    day.run(old - DAY);
    const totals = Object.fromEntries(
      rollupPlaceLines(sqlite, "m1", RANGES["90d"], NOW).map((l) => [
        l.location,
        l.outage.reduce((a, b) => a + b, 0),
      ]),
    );
    expect(totals).toEqual({ aarhus: 1, ashburn: 4, oslo: 0, iad: 3 });
  });
});

describe("place hours' medians", () => {
  it("count a pass with no time as up, and take the medians from the timed ones", () => {
    const { sqlite } = testDb();
    const hour = Math.floor(NOW / HOUR) * HOUR - 2 * HOUR;
    insertCheck(sqlite, row("m1", hour, { latencyMs: 40 }));
    insertCheck(sqlite, row("m1", hour + MINUTE, { latencyMs: null }));
    insertCheck(sqlite, row("m1", hour + 2 * MINUTE, { latencyMs: 60 }));
    finishPlaceHours(sqlite, NOW);
    expect(
      sqlite
        .prepare(
          `SELECT up, down, latency_sum AS sum, latency_p95 AS p95 FROM check_location_hour WHERE ts = ?`,
        )
        .get(hour),
    ).toEqual({ up: 3, down: 0, sum: 100, p95: 60 });
  });

  it("are taken once the hour is over, and again when a region reports late", () => {
    const { sqlite } = testDb();
    const hour = Math.floor(NOW / HOUR) * HOUR - 2 * HOUR;
    for (let i = 0; i < 20; i++)
      insertCheck(
        sqlite,
        row("m1", hour + i * 3 * MINUTE, { latencyMs: i < 18 ? 40 : 400 }),
      );
    const held = () =>
      sqlite
        .prepare(
          `SELECT up, latency_p50 AS p50, latency_p95 AS p95 FROM check_location_hour WHERE ts = ?`,
        )
        .get(hour);
    expect(finishPlaceHours(sqlite, NOW)).toEqual({ finished: 1, more: false });
    expect(held()).toEqual({ up: 20, p50: 40, p95: 400 });
    insertRegionCheck(sqlite, {
      monitorId: "m1",
      ts: hour + 59 * MINUTE,
      region: "north-america",
      location: "aarhus",
      ok: 1,
      statusCode: 200,
      latencyMs: 40,
      error: null,
    });
    expect(held()).toEqual({ up: 21, p50: null, p95: null });
    expect(finishPlaceHours(sqlite, NOW, NOW - 3 * HOUR)).toEqual({
      finished: 1,
      more: false,
    });
    expect(held()).toMatchObject({ up: 21, p50: 40 });
  });
});

describe("reading checks", () => {
  it("goes through the key or the failed checks' index, never the whole table", () => {
    const { sqlite } = twoMonitors();
    insertCheck(sqlite, row("m1", NOW - HOUR));
    insertCheck(
      sqlite,
      row("m1", NOW, { ok: 0, latencyMs: null, error: "timeout" }),
    );
    const m1 = { id: "m1", slowThresholdMs: 500 };
    const plans = plansOf(sqlite, () => {
      latestCheck(sqlite, "m1");
      bucketSeries(sqlite, "m1", RANGES["24h"], NOW, 500);
      windowSummary(sqlite, "m1", NOW - DAY, NOW, 500);
      locationLines(sqlite, "m1", RANGES["24h"], NOW);
      readFailureRuns(sqlite, "m1");
      checkDetail(sqlite, m1, NOW - HOUR, NOW);
      checkDetail(sqlite, m1, NOW - DAY, NOW + 1);
    });
    const onChecks = plans.filter((p) => /\bcheck_result\b/.test(p));
    expect(onChecks.length).toBeGreaterThanOrEqual(10);
    for (const plan of onChecks) {
      expect(plan).toMatch(
        /SEARCH check_result USING (PRIMARY KEY|COVERING INDEX check_result_failed_idx) \(monitor_num=\?/,
      );
      expect(plan).not.toMatch(/SCAN check_result/);
    }
  });
});

describe("checks without a location", () => {
  it("draw no location line and list no place in the drawer", () => {
    const { sqlite } = testDb();
    insertCheck(sqlite, row("m1", NOW - 2 * MINUTE, { location: null }));
    insertCheck(sqlite, row("m1", NOW - MINUTE));
    const lines = locationLines(sqlite, "m1", RANGES["24h"], NOW);
    expect(lines.map((l) => l.location)).toEqual(["aarhus"]);
    const detail = checkDetail(
      sqlite,
      { id: "m1", slowThresholdMs: null },
      NOW - HOUR,
      NOW,
    );
    expect(detail.locations).toHaveLength(1);
    expect(detail.checks.map((c) => c.location)).toEqual([
      detail.locations[0].label,
      null,
    ]);
    expect(latestCheck(sqlite, "m1")?.location).toBe("aarhus");
    insertCheck(sqlite, row("m1", NOW, { location: null }));
    expect(latestCheck(sqlite, "m1")?.location).toBeNull();
  });
});

describe("pruning checks", () => {
  it("deletes every monitor's checks before the cutoff, and only those", () => {
    const { sqlite } = twoMonitors();
    for (const id of ["m1", "m2"])
      for (const age of [1, 13, 15, 30])
        insertCheck(sqlite, row(id, NOW - age * DAY));
    expect(pruneOldChecks(sqlite, NOW - 14 * DAY)).toBe(4);
    const left = sqlite
      .prepare(
        `SELECT m.id, c.ts FROM check_result c JOIN monitor m ON m.num = c.monitor_num
         ORDER BY m.id, c.ts`,
      )
      .all();
    expect(left).toEqual([
      { id: "m1", ts: NOW - 13 * DAY },
      { id: "m1", ts: NOW - DAY },
      { id: "m2", ts: NOW - 13 * DAY },
      { id: "m2", ts: NOW - DAY },
    ]);
  });

  it("goes through more than one chunk", () => {
    const { sqlite } = testDb();
    const insert = sqlite.prepare(
      `INSERT INTO check_result (monitor_num, ts, location, ok)
       VALUES ((SELECT num FROM monitor WHERE id = 'm1'), ?, '', 1)`,
    );
    sqlite.transaction(() => {
      for (let i = 0; i < 12_000; i++) insert.run(NOW - 20 * DAY + i * 1000);
    })();
    insert.run(NOW);
    expect(pruneMonitorChecks(sqlite, "m1", NOW - DAY)).toBe(12_000);
    expect(pruneOldChecks(sqlite, NOW - DAY)).toBe(0);
    expect(checkTableStats(sqlite).checks).toBe(1);
  });

  it("reads through the key, never the whole table", () => {
    const { sqlite } = twoMonitors();
    insertCheck(sqlite, row("m1", NOW - 30 * DAY));
    const plans = plansOf(sqlite, () => pruneOldChecks(sqlite, NOW - 14 * DAY));
    const onChecks = plans.filter((p) => /\bcheck_result\b/.test(p));
    expect(onChecks.length).toBeGreaterThan(0);
    for (const plan of onChecks) {
      expect(plan).toMatch(/SEARCH check_result USING PRIMARY KEY/);
      expect(plan).not.toMatch(/SCAN check_result/);
    }
  });
});

describe("operations figures", () => {
  it("totals the last day across monitors", () => {
    const { sqlite } = twoMonitors();
    const failed = { ok: 0 as const, latencyMs: null };
    insertCheck(
      sqlite,
      row("m1", NOW - 2 * DAY, { ...failed, error: "timeout" }),
    );
    insertCheck(sqlite, row("m1", NOW - HOUR));
    insertCheck(
      sqlite,
      row("m1", NOW - 50 * MINUTE, { ...failed, error: "timeout" }),
    );
    insertCheck(
      sqlite,
      row("m1", NOW - 40 * MINUTE, {
        ...failed,
        error: "unexpected status 503",
        remoteOk: 0,
        remoteLocation: "berlin",
      }),
    );
    insertCheck(
      sqlite,
      row("m2", NOW - 30 * MINUTE, { remoteOk: 1, remoteLocation: "iad" }),
    );
    insertCheck(
      sqlite,
      row("m2", NOW - 20 * MINUTE, { ...failed, error: "x", maintenance: 1 }),
    );
    expect(checkTotals(sqlite, NOW - DAY)).toEqual({
      total: 5,
      failed: 2,
      timeouts: 1,
      maintenance: 1,
      remoteAsked: 2,
      remoteConfirmed: 1,
      remoteOverruled: 1,
      failingMonitors: 1,
    });
    expect(checkTotals(sqlite, NOW)).toMatchObject({ total: 0, failed: 0 });
  });

  it("counts the rows and finds the oldest check across monitors", () => {
    const { sqlite } = twoMonitors();
    const rollups = (hours: number, days: number) => [
      { name: "check_hour", rows: hours },
      { name: "check_day", rows: days },
      { name: "check_location_hour", rows: hours },
      { name: "check_location_day", rows: days },
    ];
    expect(checkTableStats(sqlite)).toEqual({
      checks: 0,
      oldestCheck: null,
      rollups: rollups(0, 0),
    });
    insertCheck(sqlite, row("m1", NOW - DAY));
    insertCheck(sqlite, row("m2", NOW - 3 * DAY));
    insertCheck(sqlite, row("m2", NOW));
    insertCheck(sqlite, row("m2", NOW - 20 * DAY));
    rollUpOldHours(sqlite, NOW);
    expect(checkTableStats(sqlite)).toEqual({
      checks: 4,
      oldestCheck: NOW - 20 * DAY,
      rollups: rollups(3, 1),
    });
  });

  it("scans the check rows only to count them", () => {
    const { sqlite } = twoMonitors();
    insertCheck(sqlite, row("m1", NOW));
    const plans = plansOf(sqlite, () => {
      checkTotals(sqlite, NOW - DAY);
      checkTableStats(sqlite);
    });
    // The count alone walks the table; the rest go monitor by monitor.
    expect(plans.filter((p) => /SCAN check_result\b/.test(p))).toEqual([
      "SCAN check_result",
    ]);
    expect(
      plans.filter((p) => /SEARCH check_result USING PRIMARY KEY/.test(p)),
    ).toHaveLength(2);
  });
});
