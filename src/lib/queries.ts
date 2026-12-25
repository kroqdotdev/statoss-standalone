import type Database from "better-sqlite3";
import {
  MONITOR_NUM_SQL,
  OUTAGE_OR_GUESS_SQL,
  passedReadings,
  READING_LOCATION_SQL,
  SLOW_SQL,
} from "./checks";
import type { RangeSpec } from "./ranges";
import { hoursOf, type PlacePeriod } from "./response-times";
import { LIVE_MONITOR_SQL } from "./monitor-live";

const HOUR_MS = 60 * 60 * 1000;

/**
 * The half-open window [start, end) that a range covers. Buckets align to
 * multiples of `bucketMs` since the epoch, so daily buckets start at UTC
 * midnight. The last bucket is the one that contains `now`.
 */
export function rangeWindow(
  spec: RangeSpec,
  now: number,
): { start: number; end: number } {
  const end = Math.floor(now / spec.bucketMs) * spec.bucketMs + spec.bucketMs;
  return { start: end - spec.buckets * spec.bucketMs, end };
}

export interface Bucket {
  ts: number;
  /** Checks outside maintenance windows. */
  total: number;
  up: number;
  /** Failed checks whose error was a timeout. */
  timeouts: number;
  /** Successful checks over the monitor's slow threshold. */
  slow: number;
  /** Checks that ran inside a maintenance window: shown, not counted. */
  maintenance: number;
  /**
   * Response time: from the raw rows, the mean of the successful checks
   * read at a location that counts toward it; on a page, what its bar
   * shows (response-times.ts). Null without any.
   */
  latencyMs: number | null;
  /** How many readings that figure is over, for merging buckets. */
  latencyN?: number;
}

export const EMPTY_BUCKET: Omit<Bucket, "ts"> = {
  total: 0,
  up: 0,
  timeouts: 0,
  slow: 0,
  maintenance: 0,
  latencyMs: null,
};

/** One entry per bucket, oldest first. Buckets without checks have total 0. */
export function bucketSeries(
  db: Database.Database,
  monitorId: string,
  spec: RangeSpec,
  now = Date.now(),
  slowThresholdMs: number | null = null,
): Bucket[] {
  const { start, end } = rangeWindow(spec, now);
  const { bucketMs } = spec;
  const rows = db
    .prepare(
      `SELECT (ts / ${bucketMs}) * ${bucketMs} AS ts,
              SUM(maintenance = 0) AS total,
              SUM(ok = 1 AND maintenance = 0) AS up,
              SUM(ok = 0 AND maintenance = 0 AND error = 'timeout') AS timeouts,
              SUM(${SLOW_SQL}) AS slow,
              SUM(maintenance = 1) AS maintenance,
              ROUND(AVG(CASE WHEN ok = 1 AND maintenance = 0 AND latency_counted = 1 THEN latency_ms END)) AS latencyMs,
              SUM(ok = 1 AND maintenance = 0 AND latency_counted = 1 AND latency_ms IS NOT NULL) AS latencyN
       FROM check_result
       WHERE monitor_num = ${MONITOR_NUM_SQL} AND ts >= ? AND ts < ?
       GROUP BY (ts / ${bucketMs}) * ${bucketMs}`,
    )
    .all(
      slowThresholdMs,
      slowThresholdMs,
      slowThresholdMs,
      monitorId,
      start,
      end,
    ) as Bucket[];
  const byTs = new Map(rows.map((row) => [row.ts, row]));
  const result: Bucket[] = [];
  for (let i = 0; i < spec.buckets; i++) {
    const ts = start + i * bucketMs;
    result.push(byTs.get(ts) ?? { ts, ...EMPTY_BUCKET });
  }
  return result;
}

/**
 * A monitor's rollup rows in [@start, @end): its hours, and the days that
 * older hours were added up into (check_day). The two never hold the same
 * time, so their sums are the range's. `hours` counts hours with checks.
 * Days hold whole UTC days, so a range cut inside a day (none is, past the
 * hours kept; the error budget's window starts at a midnight) would count
 * a day by its start, as the hours count an hour.
 */
const ROLLUP_ROWS = `
  SELECT ts, total, up, timeouts, slow, maintenance, latency_sum, latency_n, total > 0 AS hours
  FROM check_hour WHERE monitor_id = @monitorId AND ts >= @start AND ts < @end
  UNION ALL
  SELECT ts, total, up, timeouts, slow, maintenance, latency_sum, latency_n, hours
  FROM check_day WHERE monitor_id = @monitorId AND ts >= @start AND ts < @end`;

/** The same for the per-location sums. */
const LOCATION_ROLLUP_ROWS = `
  SELECT ts, location, up, latency_sum
  FROM check_location_hour WHERE monitor_id = @monitorId AND ts >= @start AND ts < @end
  UNION ALL
  SELECT ts, location, up, latency_sum
  FROM check_location_day WHERE monitor_id = @monitorId AND ts >= @start AND ts < @end`;

/**
 * The same series from the rollups, for buckets of an hour or more.
 * Slow counts are as recorded, against the threshold in force at the time.
 */
export function rollupSeries(
  db: Database.Database,
  monitorId: string,
  spec: RangeSpec,
  now = Date.now(),
): Bucket[] {
  return rollupView(db, monitorId, spec, now).buckets;
}

/**
 * The rollup series and the range's totals from one read of the rollups:
 * the totals are what rollupSummary gives for the window, summed from the
 * buckets instead of from a second pass over the same rows.
 */
export function rollupView(
  db: Database.Database,
  monitorId: string,
  spec: RangeSpec,
  now = Date.now(),
): { buckets: Bucket[]; summary: WindowSummary } {
  const { start, end } = rangeWindow(spec, now);
  const { bucketMs } = spec;
  const rows = db
    .prepare(
      `SELECT (ts / ${bucketMs}) * ${bucketMs} AS ts,
              SUM(total) AS total,
              SUM(up) AS up,
              SUM(timeouts) AS timeouts,
              SUM(slow) AS slow,
              SUM(maintenance) AS maintenance,
              CASE WHEN SUM(latency_n) > 0 THEN ROUND(SUM(latency_sum) * 1.0 / SUM(latency_n)) END AS latencyMs,
              SUM(latency_n) AS latencyN,
              SUM(latency_sum) AS latencySum,
              SUM(hours) AS hours
       FROM (${ROLLUP_ROWS})
       GROUP BY (ts / ${bucketMs}) * ${bucketMs}`,
    )
    .all({ monitorId, start, end }) as Array<
    Bucket & { latencyN: number; latencySum: number; hours: number }
  >;
  const summary = {
    total: 0,
    up: 0,
    timeouts: 0,
    slow: 0,
    maintenance: 0,
    latencyMs: null as number | null,
    latencyN: 0,
    hours: 0,
  };
  let latencySum = 0;
  const byTs = new Map<number, Bucket>();
  for (const { latencySum: sum, hours, ...bucket } of rows) {
    summary.total += bucket.total;
    summary.up += bucket.up;
    summary.timeouts += bucket.timeouts;
    summary.slow += bucket.slow;
    summary.maintenance += bucket.maintenance;
    summary.latencyN += bucket.latencyN ?? 0;
    summary.hours += hours;
    latencySum += sum;
    byTs.set(bucket.ts, bucket);
  }
  // As SQLite's ROUND does it, so the mean matches rollupSummary's.
  if (summary.latencyN > 0)
    summary.latencyMs = Math.floor(latencySum / summary.latencyN + 0.5);
  const buckets: Bucket[] = [];
  for (let i = 0; i < spec.buckets; i++) {
    const ts = start + i * bucketMs;
    buckets.push(byTs.get(ts) ?? { ts, ...EMPTY_BUCKET });
  }
  return { buckets, summary };
}

/**
 * One location's response times over a range, aligned with the buckets of
 * the same range: how many successful checks it read in each bucket and the
 * sum of their response times, so neighbours can be merged like the bars.
 */
export interface LocationLine {
  location: string;
  up: number[];
  latencySum: number[];
}

function toLines(
  rows: Array<{ ts: number; location: string; up: number; latencySum: number }>,
  spec: RangeSpec,
  start: number,
): LocationLine[] {
  const lines = new Map<string, LocationLine>();
  for (const row of rows) {
    let line = lines.get(row.location);
    if (!line) {
      line = {
        location: row.location,
        up: new Array<number>(spec.buckets).fill(0),
        latencySum: new Array<number>(spec.buckets).fill(0),
      };
      lines.set(row.location, line);
    }
    const i = Math.round((row.ts - start) / spec.bucketMs);
    if (i < 0 || i >= spec.buckets) continue;
    line.up[i] += row.up;
    line.latencySum[i] += row.latencySum;
  }
  return [...lines.values()].sort((a, b) => (a.location < b.location ? -1 : 1));
}

/** Response times per location from the raw checks, one line per location. */
export function locationLines(
  db: Database.Database,
  monitorId: string,
  spec: RangeSpec,
  now = Date.now(),
): LocationLine[] {
  const { start, end } = rangeWindow(spec, now);
  const { bucketMs } = spec;
  const rows = db
    .prepare(
      `SELECT (ts / ${bucketMs}) * ${bucketMs} AS ts,
              ${READING_LOCATION_SQL} AS location,
              COUNT(*) AS up,
              SUM(latency_ms) AS latencySum
       FROM check_result
       WHERE monitor_num = ${MONITOR_NUM_SQL} AND ts >= ? AND ts < ?
         AND ok = 1 AND maintenance = 0 AND latency_ms IS NOT NULL
         AND ${READING_LOCATION_SQL} IS NOT NULL
       GROUP BY 1, 2`,
    )
    .all(monitorId, start, end) as Array<{
    ts: number;
    location: string;
    up: number;
    latencySum: number;
  }>;
  return toLines(rows, spec, start);
}

/** The same lines from the rollups, for buckets of an hour or more. */
export function rollupLocationLines(
  db: Database.Database,
  monitorId: string,
  spec: RangeSpec,
  now = Date.now(),
): LocationLine[] {
  const { start, end } = rangeWindow(spec, now);
  const { bucketMs } = spec;
  const rows = db
    .prepare(
      `SELECT (ts / ${bucketMs}) * ${bucketMs} AS ts,
              location,
              SUM(up) AS up,
              SUM(latency_sum) AS latencySum
       FROM (${LOCATION_ROLLUP_ROWS})
       GROUP BY 1, 2`,
    )
    .all({ monitorId, start, end }) as Array<{
    ts: number;
    location: string;
    up: number;
    latencySum: number;
  }>;
  return toLines(rows, spec, start);
}

/**
 * One place's verdicts over a range, aligned with the buckets: the runs its
 * region passed and failed with the reading taken here. Regions' lanes are
 * made of these (regionViews).
 */
export interface PlaceLine {
  location: string;
  up: number[];
  down: number[];
  /** Of the failed runs, those while the region was down. */
  outage: number[];
}

function toPlaceLines(
  rows: Array<{
    ts: number;
    location: string;
    up: number;
    down: number;
    outage: number;
  }>,
  spec: RangeSpec,
  start: number,
): PlaceLine[] {
  const lines = new Map<string, PlaceLine>();
  const empty = () => new Array<number>(spec.buckets).fill(0);
  for (const row of rows) {
    let line = lines.get(row.location);
    if (!line) {
      line = {
        location: row.location,
        up: empty(),
        down: empty(),
        outage: empty(),
      };
      lines.set(row.location, line);
    }
    const i = Math.round((row.ts - start) / spec.bucketMs);
    if (i < 0 || i >= spec.buckets) continue;
    line.up[i] += row.up;
    line.down[i] += row.down;
    line.outage[i] += row.outage;
  }
  return [...lines.values()].sort((a, b) => (a.location < b.location ? -1 : 1));
}

/**
 * Every place's verdicts from the raw checks: the runs' own rows outside
 * maintenance, and what the other regions saw in them (check_region).
 */
export function placeLines(
  db: Database.Database,
  monitorId: string,
  spec: RangeSpec,
  now = Date.now(),
): PlaceLine[] {
  const { start, end } = rangeWindow(spec, now);
  const { bucketMs } = spec;
  const rows = db
    .prepare(
      `SELECT (ts / ${bucketMs}) * ${bucketMs} AS ts, location,
              SUM(ok = 1) AS up, SUM(ok = 0) AS down,
              SUM(ok = 0 AND outage = 1) AS outage
       FROM (
         SELECT ts, ${READING_LOCATION_SQL} AS location, ok, outage
         FROM check_result
         WHERE monitor_num = ${MONITOR_NUM_SQL} AND ts >= ? AND ts < ? AND maintenance = 0
         UNION ALL
         SELECT ts, ${READING_LOCATION_SQL} AS location, ok, outage
         FROM check_region
         WHERE monitor_num = ${MONITOR_NUM_SQL} AND ts >= ? AND ts < ?
       )
       WHERE location IS NOT NULL
       GROUP BY 1, 2`,
    )
    .all(monitorId, start, end, monitorId, start, end) as Array<{
    ts: number;
    location: string;
    up: number;
    down: number;
    outage: number;
  }>;
  return toPlaceLines(rows, spec, start);
}

/** The same from the rollups, for buckets of an hour or more. */
export function rollupPlaceLines(
  db: Database.Database,
  monitorId: string,
  spec: RangeSpec,
  now = Date.now(),
): PlaceLine[] {
  const { start, end } = rangeWindow(spec, now);
  const { bucketMs } = spec;
  const rows = db
    .prepare(
      `SELECT (ts / ${bucketMs}) * ${bucketMs} AS ts, location,
              SUM(up) AS up, SUM(down) AS down, SUM(outage) AS outage
       FROM (
         SELECT ts, location, up, down, ${OUTAGE_OR_GUESS_SQL} AS outage
         FROM check_location_hour WHERE monitor_id = @monitorId AND ts >= @start AND ts < @end
         UNION ALL
         SELECT ts, location, up, down, ${OUTAGE_OR_GUESS_SQL} AS outage
         FROM check_location_day WHERE monitor_id = @monitorId AND ts >= @start AND ts < @end
       )
       GROUP BY 1, 2`,
    )
    .all({ monitorId, start, end }) as Array<{
    ts: number;
    location: string;
    up: number;
    down: number;
    outage: number;
  }>;
  return toPlaceLines(rows, spec, start);
}

/**
 * Each place's hours and days in [start, end) with passed readings: how
 * many, their median and their 95th percentile. An hour not yet given its
 * medians (finishPlaceHours) is read from the raw checks when it is this
 * hour or the last; older ones, and days added up before medians were
 * kept, stand in with their mean.
 */
export function placePeriods(
  db: Database.Database,
  monitorId: string,
  start: number,
  end: number,
  now = Date.now(),
): PlacePeriod[] {
  const rows = db
    .prepare(
      `SELECT ts, location, up AS n, latency_sum AS sum, latency_p50 AS p50, latency_p95 AS p95
       FROM check_location_hour WHERE monitor_id = @monitorId AND ts >= @start AND ts < @end AND up > 0
       UNION ALL
       SELECT ts, location, up AS n, latency_sum AS sum, latency_p50 AS p50, latency_p95 AS p95
       FROM check_location_day WHERE monitor_id = @monitorId AND ts >= @start AND ts < @end AND up > 0`,
    )
    .all({ monitorId, start, end }) as Array<{
    ts: number;
    location: string;
    n: number;
    sum: number;
    p50: number | null;
    p95: number | null;
  }>;
  const recent = Math.floor(now / HOUR_MS) * HOUR_MS - HOUR_MS;
  const open = rows.filter((r) => r.p50 === null && r.ts >= recent);
  const read =
    open.length === 0
      ? new Map<string, PlacePeriod>()
      : new Map(
          hoursOf(
            passedReadings(
              db,
              monitorId,
              Math.min(...open.map((r) => r.ts)),
              end,
            ),
          ).map((p) => [`${p.ts}\0${p.location}`, p]),
        );
  return rows.map((r) => {
    if (r.p50 !== null && r.p95 !== null)
      return { ts: r.ts, location: r.location, n: r.n, p50: r.p50, p95: r.p95 };
    const fresh = read.get(`${r.ts}\0${r.location}`);
    if (fresh) return fresh;
    const mean = r.sum / r.n;
    return { ts: r.ts, location: r.location, n: r.n, p50: mean, p95: mean };
  });
}

export interface WindowSummary {
  /** Checks outside maintenance windows. */
  total: number;
  up: number;
  timeouts: number;
  slow: number;
  maintenance: number;
  /** The mean response time; on a page, the median (response-times.ts). */
  latencyMs: number | null;
  /** How many readings it is over. */
  latencyN?: number;
  /** On a page: 95 in 100 counted readings were at or under this. */
  latencyP95?: number | null;
  /** Hours in the window with at least one counted check; rollups only. */
  hours?: number;
}

/** Totals over [sinceMs, untilMs). Maintenance checks are counted apart. */
export function windowSummary(
  db: Database.Database,
  monitorId: string,
  sinceMs: number,
  untilMs: number,
  slowThresholdMs: number | null = null,
): WindowSummary {
  return db
    .prepare(
      `SELECT COALESCE(SUM(maintenance = 0), 0) AS total,
              COALESCE(SUM(ok = 1 AND maintenance = 0), 0) AS up,
              COALESCE(SUM(ok = 0 AND maintenance = 0 AND error = 'timeout'), 0) AS timeouts,
              COALESCE(SUM(${SLOW_SQL}), 0) AS slow,
              COALESCE(SUM(maintenance = 1), 0) AS maintenance,
              ROUND(AVG(CASE WHEN ok = 1 AND maintenance = 0 AND latency_counted = 1 THEN latency_ms END)) AS latencyMs,
              COALESCE(SUM(ok = 1 AND maintenance = 0 AND latency_counted = 1 AND latency_ms IS NOT NULL), 0) AS latencyN
       FROM check_result
       WHERE monitor_num = ${MONITOR_NUM_SQL} AND ts >= ? AND ts < ?`,
    )
    .get(
      slowThresholdMs,
      slowThresholdMs,
      slowThresholdMs,
      monitorId,
      sinceMs,
      untilMs,
    ) as WindowSummary;
}

/**
 * Checks and passes over [sinceMs, untilMs) for every checked monitor on a
 * team's pages, in one statement: the home page's day per page.
 */
export function teamWindowTotals(
  db: Database.Database,
  teamId: string,
  sinceMs: number,
  untilMs: number,
): Map<string, { up: number; total: number }> {
  const rows = db
    .prepare(
      `SELECT m.id AS monitorId,
              COALESCE(SUM(c.maintenance = 0), 0) AS total,
              COALESCE(SUM(c.ok = 1 AND c.maintenance = 0), 0) AS up
       FROM monitor m
       JOIN status_page p ON p.id = m.page_id
       JOIN check_result c ON c.monitor_num = m.num AND c.ts >= ? AND c.ts < ?
       WHERE p.user_id = ? AND m.type != 'component' AND ${LIVE_MONITOR_SQL}
       GROUP BY m.id`,
    )
    .all(sinceMs, untilMs, teamId) as Array<{
    monitorId: string;
    up: number;
    total: number;
  }>;
  return new Map(rows.map((r) => [r.monitorId, { up: r.up, total: r.total }]));
}

/**
 * Checks and passes per UTC hour over [sinceMs, untilMs) for some of a
 * team's monitors added together, from the hourly rollups, in one
 * statement: a project's checks hour by hour. Hours with no row are left
 * out; a monitor on another team's page is not counted.
 */
export function teamHourTotals(
  db: Database.Database,
  teamId: string,
  monitorIds: string[],
  sinceMs: number,
  untilMs: number,
): Array<{ ts: number; up: number; total: number }> {
  if (monitorIds.length === 0) return [];
  return db
    .prepare(
      `SELECT h.ts AS ts, SUM(h.total) AS total, SUM(h.up) AS up
       FROM check_hour h
       JOIN monitor m ON m.id = h.monitor_id
       JOIN status_page p ON p.id = m.page_id
       WHERE h.monitor_id IN (SELECT value FROM json_each(?))
         AND h.ts >= ? AND h.ts < ? AND p.user_id = ?
       GROUP BY h.ts
       ORDER BY h.ts`,
    )
    .all(JSON.stringify(monitorIds), sinceMs, untilMs, teamId) as Array<{
    ts: number;
    up: number;
    total: number;
  }>;
}

/**
 * Totals over [sinceMs, untilMs) from the rollups: hour-aligned, and
 * day-aligned where the hours have become days.
 */
export function rollupSummary(
  db: Database.Database,
  monitorId: string,
  sinceMs: number,
  untilMs: number,
): WindowSummary {
  return db
    .prepare(
      `SELECT COALESCE(SUM(total), 0) AS total,
              COALESCE(SUM(up), 0) AS up,
              COALESCE(SUM(timeouts), 0) AS timeouts,
              COALESCE(SUM(slow), 0) AS slow,
              COALESCE(SUM(maintenance), 0) AS maintenance,
              CASE WHEN SUM(latency_n) > 0 THEN ROUND(SUM(latency_sum) * 1.0 / SUM(latency_n)) END AS latencyMs,
              COALESCE(SUM(latency_n), 0) AS latencyN,
              COALESCE(SUM(hours), 0) AS hours
       FROM (${ROLLUP_ROWS})`,
    )
    .get({ monitorId, start: sinceMs, end: untilMs }) as WindowSummary;
}

export interface FailureRun {
  /** Time of the first failed check in the run. */
  startTs: number;
  /** Time of the last failed check in the run. */
  endTs: number;
  checks: number;
  timeouts: number;
  /** Distinct stored error strings, in no particular order. */
  errors: string[];
  /** The locations that saw a failure in the run, by prober name. */
  locations: string[];
  /** Time of the first successful check after the run, or null if none yet. */
  recoveredTs: number | null;
  /** True when the run includes the monitor's most recent check. */
  ongoing: boolean;
}

/** A failed check outside maintenance, one of those a run is made of. */
interface FailedCheck {
  ts: number;
  /**
   * The location as the row's key holds it, '' for none: checks at the
   * same moment follow each other in its order.
   */
  place: string;
  error: string | null;
  location: string | null;
  /** The second location, when it saw the failure too. */
  agreed: string | null;
}

/**
 * A monitor's failure runs with the checks each is made of, oldest first,
 * so that a window can cut them the way reading only that window would.
 */
export interface RunSource {
  runs: Array<{ checks: FailedCheck[]; recoveredTs: number | null }>;
  /** Time of the monitor's latest check outside maintenance. */
  latestTs: number | null;
}

/**
 * The failure runs among the checks in [sinceMs, untilMs), every raw row
 * by default. Only the failed checks are read, from the partial index;
 * the success that ends a run is one seek from its first check. Checks go
 * in (ts, location) order, the order they come off the index in.
 */
export function readFailureRuns(
  db: Database.Database,
  monitorId: string,
  sinceMs = 0,
  untilMs = Number.MAX_SAFE_INTEGER,
): RunSource {
  const latest = db
    .prepare(
      `SELECT ts FROM check_result
       WHERE monitor_num = ${MONITOR_NUM_SQL} AND maintenance = 0
       ORDER BY ts DESC LIMIT 1`,
    )
    .get(monitorId) as { ts: number } | undefined;
  const failed = db
    .prepare(
      `SELECT ts, location AS place, error, NULLIF(location, '') AS location,
              CASE WHEN remote_ok = 0 THEN remote_location END AS agreed
       FROM check_result
       WHERE monitor_num = ${MONITOR_NUM_SQL} AND ok = 0 AND maintenance = 0
         AND ts >= ? AND ts < ?
       ORDER BY ts, place`,
    )
    .all(monitorId, sinceMs, untilMs) as FailedCheck[];
  const nextSuccess = db.prepare(
    `SELECT ts, location AS place FROM check_result
     WHERE monitor_num = ${MONITOR_NUM_SQL} AND ts >= ? AND ok = 1 AND maintenance = 0
       AND (ts > ? OR location > ?)
     ORDER BY ts, place LIMIT 1`,
  );
  const runs: RunSource["runs"] = [];
  let i = 0;
  while (i < failed.length) {
    const first = failed[i];
    const next = nextSuccess.get(monitorId, first.ts, first.ts, first.place) as
      { ts: number; place: string } | undefined;
    // Every failed check before that success belongs to this run.
    const checks = [failed[i++]];
    while (
      i < failed.length &&
      (next === undefined ||
        failed[i].ts < next.ts ||
        (failed[i].ts === next.ts && failed[i].place < next.place))
    )
      checks.push(failed[i++]);
    runs.push({ checks, recoveredTs: next?.ts ?? null });
  }
  return { runs, latestTs: latest?.ts ?? null };
}

/**
 * The runs in [sinceMs, untilMs), newest first, as reading only that
 * window gives them: a run that crosses the start keeps only its checks
 * after it, and one whose success comes after the end has not recovered.
 */
export function sliceFailureRuns(
  source: RunSource,
  sinceMs: number,
  untilMs: number,
): FailureRun[] {
  const out: FailureRun[] = [];
  for (const run of source.runs) {
    const checks = run.checks.filter((c) => c.ts >= sinceMs && c.ts < untilMs);
    if (checks.length === 0) continue;
    const errors = new Set<string>();
    const locations = new Set<string>();
    let timeouts = 0;
    for (const c of checks) {
      if (c.error === "timeout") timeouts++;
      if (c.error) errors.add(c.error);
      if (c.location) locations.add(c.location);
      if (c.agreed) locations.add(c.agreed);
    }
    const endTs = checks[checks.length - 1].ts;
    out.push({
      startTs: checks[0].ts,
      endTs,
      checks: checks.length,
      timeouts,
      errors: [...errors],
      locations: [...locations].sort(),
      recoveredTs:
        run.recoveredTs !== null && run.recoveredTs < untilMs
          ? run.recoveredTs
          : null,
      ongoing: endTs === source.latestTs,
    });
  }
  return out.reverse();
}

/**
 * Consecutive failed checks grouped into runs, newest first. A run ends at the
 * next successful check. This shows a single timeout as clearly as an outage.
 * Returns every run in the window, so callers can count them exactly.
 */
export function failureRuns(
  db: Database.Database,
  monitorId: string,
  sinceMs: number,
  untilMs: number,
): FailureRun[] {
  return sliceFailureRuns(
    readFailureRuns(db, monitorId, sinceMs, untilMs),
    sinceMs,
    untilMs,
  );
}

/**
 * When a monitor's history begins: the start of its oldest rollup, hour or
 * day, or null before its first check. Rollups outlive the raw rows, so
 * this is as far back as any range can read.
 */
export function firstRollupTs(
  db: Database.Database,
  monitorId: string,
): number | null {
  const row = db
    .prepare(
      `SELECT MIN(ts) AS ts FROM (
         SELECT MIN(ts) AS ts FROM check_hour WHERE monitor_id = @monitorId
         UNION ALL
         SELECT MIN(ts) AS ts FROM check_day WHERE monitor_id = @monitorId
       )`,
    )
    .get({ monitorId }) as { ts: number | null } | undefined;
  return row?.ts ?? null;
}

/** One location's response times over a window, from the raw checks. */
export interface LocationLatency {
  /** The prober name, as READING_LOCATION_SQL gives it. */
  location: string;
  /** Successful checks read at this location. */
  n: number;
  mean: number;
  /** The median and the 95th percentile, nearest rank. */
  p50: number;
  p95: number;
}

/**
 * The value at percentile `p` (0 to 100) of sorted numbers, by nearest
 * rank: the smallest value with at least p percent of them at or below it.
 */
export function nearestRank(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

/**
 * Response times per location over [sinceMs, untilMs): every successful
 * check outside maintenance, by the location its reading came from, as
 * the strips' lines read them. Rows without a location are left out, as
 * the lines leave them out. Sorted by location.
 */
export function latencyByLocation(
  db: Database.Database,
  monitorId: string,
  sinceMs: number,
  untilMs: number,
): LocationLatency[] {
  const rows = db
    .prepare(
      `SELECT ${READING_LOCATION_SQL} AS location, latency_ms AS ms
       FROM check_result
       WHERE monitor_num = ${MONITOR_NUM_SQL} AND ts >= ? AND ts < ?
         AND ok = 1 AND maintenance = 0 AND latency_ms IS NOT NULL
         AND ${READING_LOCATION_SQL} IS NOT NULL`,
    )
    .all(monitorId, sinceMs, untilMs) as Array<{
    location: string;
    ms: number;
  }>;
  const by = new Map<string, number[]>();
  for (const row of rows) {
    const list = by.get(row.location);
    if (list) list.push(row.ms);
    else by.set(row.location, [row.ms]);
  }
  return [...by]
    .map(([location, list]) => {
      const sorted = list.sort((a, b) => a - b);
      const sum = sorted.reduce((s, ms) => s + ms, 0);
      return {
        location,
        n: sorted.length,
        mean: Math.round(sum / sorted.length),
        p50: nearestRank(sorted, 50),
        p95: nearestRank(sorted, 95),
      };
    })
    .sort((a, b) => (a.location < b.location ? -1 : 1));
}

/** The time of a monitor's oldest raw check still kept, or null without any. */
export function firstCheckTs(
  db: Database.Database,
  monitorId: string,
): number | null {
  const row = db
    .prepare(
      `SELECT ts FROM check_result WHERE monitor_num = ${MONITOR_NUM_SQL}
       ORDER BY ts LIMIT 1`,
    )
    .get(monitorId) as { ts: number } | undefined;
  return row?.ts ?? null;
}
