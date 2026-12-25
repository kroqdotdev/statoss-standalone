import type Database from "better-sqlite3";
import {
  hoursOf,
  periodQuantile,
  type PlacePeriod,
  type Reading,
} from "./response-times";
import type { RegionState } from "./state";
import { LIVE_MONITOR_SQL } from "./monitor-live";

/**
 * Reads and writes for the `check_result` and `monitor_state` tables. These
 * use the raw connection because the page queries lean on window functions,
 * and the hot path (one insert per monitor per minute) stays a prepared
 * statement.
 */

/** Where a reading's time went, as the check recorded it. */
export interface CheckTiming {
  dnsMs: number | null;
  connectMs: number | null;
  tlsMs: number | null;
  firstByteMs: number | null;
}

export interface CheckRow {
  monitorId: string;
  ts: number;
  ok: 0 | 1;
  statusCode: number | null;
  latencyMs: number | null;
  error: string | null;
  /** 1 when the check ran inside a maintenance window. */
  maintenance?: 0 | 1;
  /** What the second location saw, when it was asked. */
  remoteOk?: 0 | 1 | null;
  remoteLatencyMs?: number | null;
  /**
   * 1 for a successful check judged slow (both looks over the threshold).
   * Unset: not judged here, and pages judge it against today's threshold.
   */
  slow?: 0 | 1;
  /** The location that ran the check, and the one asked for a second opinion. */
  location?: string | null;
  remoteLocation?: string | null;
  /**
   * 0 when the recorded reading's location does not count toward the
   * monitor's response time. Unset counts.
   */
  latencyCounted?: 0 | 1;
  /** The first reading's error, when a second place got through and overruled it. */
  firstError?: string | null;
  /** The recorded reading's phases, when the check recorded them. */
  timing?: CheckTiming | null;
  /** The address the recorded reading connected to. */
  address?: string | null;
}

/**
 * The location a row's recorded response time was read at. When the second
 * location reached the site and its reading is the one kept, that is the
 * second location. The per-location queries apply the same rule in SQL.
 */
export function readingLocation(row: CheckRow): string | null {
  const remoteKept =
    row.remoteOk === 1 &&
    row.remoteLocation != null &&
    row.remoteLatencyMs === row.latencyMs;
  return (remoteKept ? row.remoteLocation : row.location) ?? null;
}

/**
 * A check_result row judged slow: as the check was judged, or on a row from
 * before that was kept, against the threshold bound three times where this
 * stands: it passed, counts toward response time, read over the threshold,
 * and no second look got through under it (reconcile keeps the first
 * reading and calls it slow only when both were).
 */
export const SLOW_SQL = `(ok = 1 AND maintenance = 0 AND COALESCE(slow = 1, latency_counted = 1 AND ? IS NOT NULL AND latency_ms > ? AND NOT (remote_ok = 1 AND remote_latency_ms IS NOT NULL AND remote_latency_ms <= ?)))`;

/** The same rule over the columns of check_result, where '' is no location. */
export const READING_LOCATION_SQL = `CASE WHEN remote_ok = 1 AND remote_location IS NOT NULL AND remote_latency_ms = latency_ms THEN remote_location ELSE NULLIF(location, '') END`;

/**
 * The number a monitor's check rows are keyed by, from its id: in a WHERE
 * clause it is looked up once and the rows are read through the key.
 */
export const MONITOR_NUM_SQL = `(SELECT num FROM monitor WHERE id = ?)`;

/**
 * A place hour's or day's failed runs while its region was down: as kept,
 * or, on one from before it was kept, all of them when nothing passed
 * there and none otherwise. Reads the row's own columns.
 */
export const OUTAGE_OR_GUESS_SQL = `COALESCE(outage, CASE WHEN up = 0 THEN down ELSE 0 END)`;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * Hours stay hours for this many days, as long as the raw checks are kept
 * and past the 7-day range's hourly bars; older ones are added up into days.
 */
export const HOURLY_DAYS = 14;

export interface StateRow {
  monitorId: string;
  status: "up" | "slow" | "down";
  consecutiveFails: number;
  consecutiveSlow: number;
  since: number;
  lastAlertAt: number | null;
  /**
   * While down from some of the regions that count and up in the others:
   * those it is down from. Null when down everywhere, or not down.
   */
  scope: string[] | null;
}

/**
 * Folds one region's verdict into its place's hour: a success with its
 * response time where it was read, a failure where the region last failed.
 * A success that lands in an hour already given its medians (a region
 * reporting late) clears them, for finishPlaceHours to take again.
 */
function foldPlace(
  db: Database.Database,
  monitorId: string,
  ts: number,
  place: string | null,
  ok: boolean,
  latencyMs: number | null,
): void {
  if (place === null || place === "") return;
  // A pass with no time (the web process standing in for the prober)
  // still counts as up; it only adds nothing to the sum.
  const hour = Math.floor(ts / HOUR_MS) * HOUR_MS;
  db.prepare(
    `INSERT INTO check_location_hour (monitor_id, location, ts, up, latency_sum, down, outage)
     VALUES (?, ?, ?, ?, ?, ?, 0)
     ON CONFLICT(monitor_id, ts, location) DO UPDATE SET
       up = up + excluded.up,
       latency_sum = latency_sum + excluded.latency_sum,
       down = down + excluded.down,
       latency_p50 = CASE WHEN excluded.up > 0 THEN NULL ELSE latency_p50 END,
       latency_p95 = CASE WHEN excluded.up > 0 THEN NULL ELSE latency_p95 END`,
  ).run(
    monitorId,
    place,
    hour,
    ok ? 1 : 0,
    ok ? (latencyMs ?? 0) : 0,
    ok ? 0 : 1,
  );
}

/**
 * Writes the raw row and folds it into the hour's rollup, in one transaction.
 * Every location's reading goes into its own line; only a counted one into
 * the monitor's mean. A row already there for the same monitor, location
 * and millisecond moves this one on a millisecond at a time until it fits.
 * Returns the time the row was written at.
 */
export function insertCheck(db: Database.Database, row: CheckRow): number {
  const maintenance = row.maintenance ?? 0;
  const counted = maintenance === 0;
  const ok = counted && row.ok === 1;
  const latencyCounted = row.latencyCounted ?? 1;
  const timed = ok && row.latencyMs !== null && latencyCounted === 1;
  const latency = timed ? (row.latencyMs ?? 0) : 0;
  return db.transaction(() => {
    const insert = db.prepare(
      `INSERT INTO check_result (monitor_num, ts, location, ok, status_code, latency_ms, error, maintenance, remote_ok, remote_latency_ms, remote_location, latency_counted, first_error, dns_ms, connect_ms, tls_ms, first_byte_ms, slow, address, outage)
       VALUES (${MONITOR_NUM_SQL}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
       ON CONFLICT DO NOTHING`,
    );
    const timing = row.timing ?? null;
    let ts = row.ts;
    while (
      insert.run(
        row.monitorId,
        ts,
        row.location ?? "",
        row.ok,
        row.statusCode,
        row.latencyMs,
        row.error,
        maintenance,
        row.remoteOk ?? null,
        row.remoteLatencyMs ?? null,
        row.remoteLocation ?? null,
        latencyCounted,
        row.firstError ?? null,
        timing?.dnsMs ?? null,
        timing?.connectMs ?? null,
        timing?.tlsMs ?? null,
        timing?.firstByteMs ?? null,
        row.slow === undefined ? null : ok && row.slow === 1 ? 1 : 0,
        row.address ?? null,
      ).changes === 0
    )
      ts++;
    const hour = Math.floor(ts / HOUR_MS) * HOUR_MS;
    if (counted)
      foldPlace(
        db,
        row.monitorId,
        ts,
        readingLocation(row),
        row.ok === 1,
        row.latencyMs,
      );
    db.prepare(
      `INSERT INTO check_hour (monitor_id, ts, total, up, timeouts, slow, maintenance, latency_sum, latency_max, latency_n)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(monitor_id, ts) DO UPDATE SET
         total = total + excluded.total,
         up = up + excluded.up,
         timeouts = timeouts + excluded.timeouts,
         slow = slow + excluded.slow,
         maintenance = maintenance + excluded.maintenance,
         latency_sum = latency_sum + excluded.latency_sum,
         latency_max = MAX(latency_max, excluded.latency_max),
         latency_n = latency_n + excluded.latency_n`,
    ).run(
      row.monitorId,
      hour,
      counted ? 1 : 0,
      ok ? 1 : 0,
      counted && row.ok === 0 && row.error === "timeout" ? 1 : 0,
      ok && row.slow === 1 ? 1 : 0,
      maintenance,
      latency,
      latency,
      timed ? 1 : 0,
    );
    return ts;
  })();
}

/** What another region saw in a run: its reading, and the second one there when it failed. */
export interface RegionCheckRow {
  monitorId: string;
  /** The run's time, as insertCheck wrote it. */
  ts: number;
  region: string;
  location: string | null;
  ok: 0 | 1;
  statusCode: number | null;
  latencyMs: number | null;
  error: string | null;
  remoteOk?: 0 | 1 | null;
  remoteLatencyMs?: number | null;
  remoteLocation?: string | null;
  /** 0 when it is from a place not running its region's turns. Unset counts by region. */
  latencyCounted?: 0 | 1;
}

/**
 * Writes another region's verdict in a run beside the run's own row, and
 * folds it into its place's hour. Uptime and the monitor's hour are the
 * run's alone, so they are left as they are.
 */
export function insertRegionCheck(
  db: Database.Database,
  row: RegionCheckRow,
): void {
  db.transaction(() => {
    db.prepare(
      `INSERT OR REPLACE INTO check_region (monitor_num, ts, region, location, ok, status_code, latency_ms, error, remote_ok, remote_latency_ms, remote_location, latency_counted, outage)
       VALUES (${MONITOR_NUM_SQL}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    ).run(
      row.monitorId,
      row.ts,
      row.region,
      row.location ?? "",
      row.ok,
      row.statusCode,
      row.latencyMs,
      row.error,
      row.remoteOk ?? null,
      row.remoteLatencyMs ?? null,
      row.remoteLocation ?? null,
      row.latencyCounted ?? null,
    );
    foldPlace(
      db,
      row.monitorId,
      row.ts,
      readingLocation(row),
      row.ok === 1,
      row.latencyMs,
    );
  })();
}

/**
 * Every passed reading with a response time in [since, until): the runs'
 * own rows outside maintenance, which say whether they counted toward
 * response time, and what the other regions read in them, by the place
 * each was read at, as the place hours add them up.
 */
export function passedReadings(
  db: Database.Database,
  monitorId: string,
  since: number,
  until: number,
): Reading[] {
  const rows = db
    .prepare(
      `SELECT ts, location, ms, counted FROM (
         SELECT ts, ${READING_LOCATION_SQL} AS location, latency_ms AS ms,
                latency_counted AS counted
         FROM check_result
         WHERE monitor_num = ${MONITOR_NUM_SQL} AND ts >= ? AND ts < ?
           AND ok = 1 AND maintenance = 0 AND latency_ms IS NOT NULL
         UNION ALL
         SELECT ts, ${READING_LOCATION_SQL} AS location, latency_ms AS ms,
                latency_counted AS counted
         FROM check_region
         WHERE monitor_num = ${MONITOR_NUM_SQL} AND ts >= ? AND ts < ?
           AND ok = 1 AND latency_ms IS NOT NULL
       )
       WHERE location IS NOT NULL`,
    )
    .all(monitorId, since, until, monitorId, since, until) as Array<{
    ts: number;
    location: string;
    ms: number;
    counted: 0 | 1 | null;
  }>;
  return rows.map(({ counted, ...r }) =>
    counted === null ? r : { ...r, counted: counted === 1 },
  );
}

/**
 * How long after an hour ends its medians are taken: a run is filed at
 * its start, and its regions report within a minute or two of it. One
 * that reports later clears them again (foldPlace).
 */
const FINISH_AFTER_MS = 5 * 60 * 1000;
/** Place hours finished per monitor in one go: a day and a half of six places. */
const FINISH_CHUNK = 200;

/**
 * Takes the median and the 95th percentile of up to `limit` of a
 * monitor's place hours in [since, before) that have readings and no
 * medians yet, newest first, from the raw checks. An hour whose checks
 * are gone gets its mean for both. Returns how many were finished.
 */
function finishMonitorHours(
  db: Database.Database,
  monitorId: string,
  since: number,
  before: number,
  limit: number,
): number {
  const pending = db
    .prepare(
      `SELECT ts, location, up, latency_sum AS sum FROM check_location_hour
       WHERE monitor_id = ? AND ts >= ? AND ts < ? AND up > 0 AND latency_p50 IS NULL
       ORDER BY ts DESC LIMIT ?`,
    )
    .all(monitorId, since, before, limit) as Array<{
    ts: number;
    location: string;
    up: number;
    sum: number;
  }>;
  if (pending.length === 0) return 0;
  const read = new Map(
    hoursOf(
      passedReadings(
        db,
        monitorId,
        pending[pending.length - 1].ts,
        pending[0].ts + HOUR_MS,
      ),
    ).map((p) => [`${p.ts}\0${p.location}`, p]),
  );
  const set = db.prepare(
    `UPDATE check_location_hour SET latency_p50 = ?, latency_p95 = ?
     WHERE monitor_id = ? AND ts = ? AND location = ?`,
  );
  db.transaction(() => {
    for (const row of pending) {
      const p = read.get(`${row.ts}\0${row.location}`);
      const mean = Math.round(row.sum / row.up);
      set.run(p?.p50 ?? mean, p?.p95 ?? mean, monitorId, row.ts, row.location);
    }
  })();
  return pending.length;
}

/**
 * Gives finished place hours from `since` on their median and 95th
 * percentile, the figures the ranges read from the rollups show, about
 * `limit` of them at a time, newest first. `more` says some were left for
 * the next call: after an upgrade, the fourteen days of hours before it.
 */
export function finishPlaceHours(
  db: Database.Database,
  now: number,
  since = 0,
  limit = 1500,
): { finished: number; more: boolean } {
  const before = Math.floor((now - FINISH_AFTER_MS) / HOUR_MS) * HOUR_MS;
  const ids = db.prepare(`SELECT id FROM monitor`).pluck().all() as string[];
  let finished = 0;
  for (const id of ids) {
    for (;;) {
      if (finished >= limit) return { finished, more: true };
      const asked = Math.min(FINISH_CHUNK, limit - finished);
      const n = finishMonitorHours(db, id, since, before, asked);
      finished += n;
      if (n < asked) break;
    }
  }
  return { finished, more: false };
}

/**
 * When a monitor's current run of failures began: the first of the failed
 * checks up to `ts` with no pass, no check in maintenance and no gap over
 * `maxGapMs` between them (a pause). Null when no check failed within
 * that gap before `ts`.
 */
export function failingSince(
  db: Database.Database,
  monitorId: string,
  ts: number,
  maxGapMs: number,
): number | null {
  const failed = db
    .prepare(
      `SELECT ts FROM check_result
       WHERE monitor_num = ${MONITOR_NUM_SQL} AND ok = 0 AND maintenance = 0 AND ts <= ?
         AND ts > COALESCE((SELECT MAX(ts) FROM check_result
                            WHERE monitor_num = ${MONITOR_NUM_SQL} AND (ok = 1 OR maintenance = 1) AND ts <= ?), -1)
       ORDER BY ts DESC LIMIT 1000`,
    )
    .pluck()
    .all(monitorId, ts, monitorId, ts) as number[];
  if (failed.length === 0 || ts - failed[0] > maxGapMs) return null;
  let first = failed[0];
  for (const at of failed.slice(1)) {
    if (first - at > maxGapMs) break;
    first = at;
  }
  return first;
}

/**
 * When one region's failing streak began, as `failingSince` has it for the
 * monitor, from that region's rows alone: the run's own row
 * (`check_result`) belongs to the region `regionOfRow` gives its location,
 * the other regions' are in `check_region`. A pass there, a maintenance
 * run or a gap over `maxGapMs` ends the streak.
 */
export function regionFailingSince(
  db: Database.Database,
  monitorId: string,
  region: string,
  ts: number,
  maxGapMs: number,
  regionOfRow: (location: string) => string,
): number | null {
  const own = db
    .prepare(
      `SELECT ts, ok, maintenance, location FROM check_result
       WHERE monitor_num = ${MONITOR_NUM_SQL} AND ts <= ?
       ORDER BY ts DESC LIMIT 1000`,
    )
    .all(monitorId, ts) as Array<{
    ts: number;
    ok: number;
    maintenance: number;
    location: string;
  }>;
  const others = db
    .prepare(
      `SELECT ts, ok FROM check_region
       WHERE monitor_num = ${MONITOR_NUM_SQL} AND region = ? AND ts <= ?
       ORDER BY ts DESC LIMIT 1000`,
    )
    .all(monitorId, region, ts) as Array<{ ts: number; ok: number }>;
  // A maintenance run ends every region's streak; it sorts first at its time.
  const looks = [
    ...own
      .filter((r) => r.maintenance === 1 || regionOfRow(r.location) === region)
      .map((r) => ({ ts: r.ts, failed: r.maintenance === 0 && r.ok === 0 })),
    ...others.map((r) => ({ ts: r.ts, failed: r.ok === 0 })),
  ].sort((a, b) => b.ts - a.ts || Number(a.failed) - Number(b.failed));
  if (!looks[0]?.failed || ts - looks[0].ts > maxGapMs) return null;
  let first = looks[0].ts;
  for (const look of looks.slice(1)) {
    if (!look.failed || first - look.ts > maxGapMs) break;
    first = look.ts;
  }
  return first;
}

/** A region down from `from` to `to`, both inclusive, for markRegionOutages. */
export interface OutageSpan {
  region: string;
  from: number;
  to: number;
}

/**
 * Marks the failed runs in each span as part of their region's outage,
 * the run's own rows by the region `regionOfRow` gives their location and
 * the other regions' rows by theirs, and counts each in its place's hour,
 * in one transaction. A run already marked is left alone, so a span can
 * reach back over runs an earlier call marked. Returns how many it marked.
 */
export function markRegionOutages(
  db: Database.Database,
  monitorId: string,
  spans: OutageSpan[],
  regionOfRow: (location: string) => string,
): number {
  if (spans.length === 0) return 0;
  const own = db.prepare(
    `SELECT ts, location FROM check_result
     WHERE monitor_num = ${MONITOR_NUM_SQL} AND ts >= ? AND ts <= ?
       AND ok = 0 AND maintenance = 0 AND outage IS NOT 1`,
  );
  const markOwn = db.prepare(
    `UPDATE check_result SET outage = 1
     WHERE monitor_num = ${MONITOR_NUM_SQL} AND ts = ? AND location = ?`,
  );
  const others = db.prepare(
    `SELECT ts, location FROM check_region
     WHERE monitor_num = ${MONITOR_NUM_SQL} AND region = ? AND ts >= ? AND ts <= ?
       AND ok = 0 AND outage IS NOT 1`,
  );
  const markOther = db.prepare(
    `UPDATE check_region SET outage = 1
     WHERE monitor_num = ${MONITOR_NUM_SQL} AND ts = ? AND region = ?`,
  );
  const countHour = db.prepare(
    `UPDATE check_location_hour SET outage = COALESCE(outage, 0) + 1
     WHERE monitor_id = ? AND ts = ? AND location = ?`,
  );
  // A failed run's reading is its own place's: no second look got through.
  const count = (ts: number, location: string) => {
    if (location !== "")
      countHour.run(monitorId, Math.floor(ts / HOUR_MS) * HOUR_MS, location);
  };
  return db.transaction(() => {
    let marked = 0;
    for (const { region, from, to } of spans) {
      const rows = own.all(monitorId, from, to) as Array<{
        ts: number;
        location: string;
      }>;
      for (const row of rows) {
        if (regionOfRow(row.location) !== region) continue;
        markOwn.run(monitorId, row.ts, row.location);
        count(row.ts, row.location);
        marked++;
      }
      const theirs = others.all(monitorId, region, from, to) as Array<{
        ts: number;
        location: string;
      }>;
      for (const row of theirs) {
        markOther.run(monitorId, row.ts, region);
        count(row.ts, row.location);
        marked++;
      }
    }
    return marked;
  })();
}

/**
 * Gives the raw checks from before outages were kept their mark, and the
 * place hours they fall in their counts: a failed run is part of an
 * outage when it is one of `downAfter` or more failed runs in a row in its
 * region, a pass ending the row; a maintenance run is passed over, as the
 * region's state passes over it. Runs once: it does
 * nothing when no raw check lacks its mark. Hours and days older than the
 * raw checks get a guess. Returns how many runs it marked.
 */
export function backfillOutages(
  db: Database.Database,
  regionOfRow: (location: string) => string,
  downAfter: number,
): number {
  const monitors = db.prepare(`SELECT id, num FROM monitor`).all() as Array<{
    id: string;
    num: number;
  }>;
  // Rows without a mark are the oldest (from before it was kept) or the
  // newest (written by an older version after a rollback), so each
  // monitor's first and last row in each table say it through the key.
  const ends = (table: string) => [
    db.prepare(
      `SELECT outage IS NULL FROM ${table} WHERE monitor_num = ? ORDER BY ts LIMIT 1`,
    ),
    db.prepare(
      `SELECT outage IS NULL FROM ${table} WHERE monitor_num = ? ORDER BY ts DESC LIMIT 1`,
    ),
  ];
  const probes = [...ends("check_result"), ...ends("check_region")];
  const pending = monitors.some(({ num }) =>
    probes.some((probe) => probe.pluck().get(num) === 1),
  );
  if (!pending) return 0;
  const own = db.prepare(
    `SELECT ts, location, ok, maintenance FROM check_result
     WHERE monitor_num = ? ORDER BY ts`,
  );
  const theirs = db.prepare(
    `SELECT ts, region, location, ok FROM check_region
     WHERE monitor_num = ? ORDER BY ts`,
  );
  const clearOwn = db.prepare(
    `UPDATE check_result SET outage = 0 WHERE monitor_num = ? AND outage IS NULL`,
  );
  const clearTheirs = db.prepare(
    `UPDATE check_region SET outage = 0 WHERE monitor_num = ? AND outage IS NULL`,
  );
  const markOwn = db.prepare(
    `UPDATE check_result SET outage = 1 WHERE monitor_num = ? AND ts = ? AND location = ?`,
  );
  const markTheirs = db.prepare(
    `UPDATE check_region SET outage = 1 WHERE monitor_num = ? AND ts = ? AND region = ?`,
  );
  const clearHours = db.prepare(
    `UPDATE check_location_hour SET outage = 0 WHERE monitor_id = ? AND ts >= ?`,
  );
  // Each place hour's count from the marks themselves, those made live
  // included, so an hour reads as its raw checks do.
  const marksByHour = db.prepare(
    `SELECT (ts / ${HOUR_MS}) * ${HOUR_MS} AS hour, location, COUNT(*) AS n FROM (
       SELECT ts, location FROM check_result
       WHERE monitor_num = ? AND outage = 1 AND location <> ''
       UNION ALL
       SELECT ts, location FROM check_region
       WHERE monitor_num = ? AND outage = 1 AND location <> ''
     )
     GROUP BY 1, 2`,
  );
  const setHour = db.prepare(
    `UPDATE check_location_hour SET outage = ?
     WHERE monitor_id = ? AND ts = ? AND location = ?`,
  );
  type Look = {
    ts: number;
    region: string;
    failed: boolean;
    mark: () => void;
  };
  let total = 0;
  for (const { id, num } of monitors) {
    total += db.transaction(() => {
      const looks: Look[] = [
        ...(
          own.all(num) as Array<{
            ts: number;
            location: string;
            ok: number;
            maintenance: number;
          }>
        )
          .filter((r) => r.maintenance === 0)
          .map((r) => ({
            ts: r.ts,
            region: regionOfRow(r.location),
            failed: r.ok === 0,
            mark: () => markOwn.run(num, r.ts, r.location),
          })),
        ...(
          theirs.all(num) as Array<{
            ts: number;
            region: string;
            location: string;
            ok: number;
          }>
        ).map((r) => ({
          ts: r.ts,
          region: r.region,
          failed: r.ok === 0,
          mark: () => markTheirs.run(num, r.ts, r.region),
        })),
      ].sort((a, b) => a.ts - b.ts);
      clearOwn.run(num);
      clearTheirs.run(num);
      if (looks.length === 0) return 0;
      const streaks = new Map<string, Look[]>();
      let marked = 0;
      const end = (region: string) => {
        const streak = streaks.get(region) ?? [];
        if (streak.length >= downAfter)
          for (const look of streak) {
            look.mark();
            marked++;
          }
        streaks.delete(region);
      };
      for (const look of looks) {
        if (look.failed) {
          const streak = streaks.get(look.region) ?? [];
          streak.push(look);
          streaks.set(look.region, streak);
        } else end(look.region);
      }
      // A row still failing at the newest check is an outage going on.
      for (const region of [...streaks.keys()]) end(region);
      clearHours.run(id, Math.floor(looks[0].ts / HOUR_MS) * HOUR_MS);
      for (const h of marksByHour.all(num, num) as Array<{
        hour: number;
        location: string;
        n: number;
      }>)
        setHour.run(h.n, id, h.hour, h.location);
      return marked;
    })();
  }
  // Place hours and days older than the raw checks: down where nothing
  // passed, or where an outage the checks opened an incident for touched
  // them, since every region that counts opens one when it goes down.
  for (const [table, span] of [
    ["check_location_hour", HOUR_MS],
    ["check_location_day", DAY_MS],
  ] as const)
    db.prepare(
      `UPDATE ${table} SET outage = CASE
         WHEN up = 0 OR EXISTS (
           SELECT 1 FROM incident i JOIN incident_monitor im ON im.incident_id = i.id
           WHERE im.monitor_id = ${table}.monitor_id AND i.auto = 1
             AND i.kind = 'incident' AND i.started_at < ${table}.ts + ${span}
             AND (i.resolved_at IS NULL OR i.resolved_at >= ${table}.ts)
         ) THEN down ELSE 0 END
       WHERE outage IS NULL`,
    ).run();
  return total;
}

/** A monitor's state in each region, by region. */
export function getRegionStates(
  db: Database.Database,
  monitorId: string,
): Map<string, RegionState> {
  const rows = db
    .prepare(
      `SELECT region, status, consecutive_fails AS consecutiveFails, since,
              checked_at AS checkedAt
       FROM monitor_region_state WHERE monitor_id = ?`,
    )
    .all(monitorId) as Array<RegionState & { region: string }>;
  return new Map(rows.map(({ region, ...state }) => [region, state]));
}

/** Replaces a monitor's region states with these. */
/**
 * Whether a monitor is still live: not archived and not removed. A check
 * that waited on the network asks before it writes anything, since the
 * owner may have archived or removed the monitor meanwhile.
 */
export function stillLive(db: Database.Database, monitorId: string): boolean {
  const row = db
    .prepare(`SELECT archived_at AS archivedAt FROM monitor WHERE id = ?`)
    .get(monitorId) as { archivedAt: number | null } | undefined;
  return row !== undefined && row.archivedAt === null;
}

/**
 * Forgets a monitor's state, overall and per region: it reads as not yet
 * checked until its next check. For a monitor restored from the archive,
 * whose last state is from before it was archived.
 */
export function forgetState(db: Database.Database, monitorId: string): void {
  db.transaction(() => {
    db.prepare(`DELETE FROM monitor_state WHERE monitor_id = ?`).run(monitorId);
    db.prepare(`DELETE FROM monitor_region_state WHERE monitor_id = ?`).run(
      monitorId,
    );
  })();
}

export function setRegionStates(
  db: Database.Database,
  monitorId: string,
  states: Map<string, RegionState>,
): void {
  db.transaction(() => {
    db.prepare(`DELETE FROM monitor_region_state WHERE monitor_id = ?`).run(
      monitorId,
    );
    const insert = db.prepare(
      `INSERT INTO monitor_region_state (monitor_id, region, status, consecutive_fails, since, checked_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const [region, s] of states)
      insert.run(
        monitorId,
        region,
        s.status,
        s.consecutiveFails,
        s.since,
        s.checkedAt ?? 0,
      );
  })();
}

/** A region's home place for a monitor, as monitor_home keeps it. */
export interface StoredHome {
  place: string;
  since: number;
}

/** A monitor's home places, by region. */
export function getHomePlaces(
  db: Database.Database,
  monitorId: string,
): Map<string, StoredHome> {
  const rows = db
    .prepare(
      `SELECT region, place, since FROM monitor_home WHERE monitor_id = ?`,
    )
    .all(monitorId) as Array<StoredHome & { region: string }>;
  return new Map(rows.map(({ region, ...home }) => [region, home]));
}

/** Makes `place` the monitor's home place in `region`. */
export function setHomePlace(
  db: Database.Database,
  monitorId: string,
  region: string,
  home: StoredHome,
): void {
  db.prepare(
    `INSERT INTO monitor_home (monitor_id, region, place, since)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (monitor_id, region)
     DO UPDATE SET place = excluded.place, since = excluded.since`,
  ).run(monitorId, region, home.place, home.since);
}

/**
 * The response times a place read for a monitor since `since`, newest
 * first, at most `limit`: its turns, its second looks, and its readings
 * for another region's run. A row whose second look got through after it
 * failed keeps the second place's time, which is that place's. Readings taken in the web process standing
 * in for a prober kept no time and are not among them.
 */
export function recentReadingsAt(
  db: Database.Database,
  monitorId: string,
  location: string,
  since: number,
  limit: number,
): number[] {
  const rows = db
    .prepare(
      `SELECT ms FROM (
         SELECT ts, latency_ms AS ms FROM check_result
         WHERE monitor_num = ${MONITOR_NUM_SQL} AND ts >= ? AND location = ?
           AND ok = 1 AND maintenance = 0 AND latency_ms IS NOT NULL
           AND NOT (remote_ok = 1 AND remote_location IS NOT NULL
                    AND remote_latency_ms = latency_ms)
         UNION ALL
         SELECT ts, remote_latency_ms AS ms FROM check_result
         WHERE monitor_num = ${MONITOR_NUM_SQL} AND ts >= ?
           AND remote_location = ? AND remote_ok = 1
           AND maintenance = 0 AND remote_latency_ms IS NOT NULL
         UNION ALL
         SELECT ts, latency_ms AS ms FROM check_region
         WHERE monitor_num = ${MONITOR_NUM_SQL} AND ts >= ? AND location = ?
           AND ok = 1 AND latency_ms IS NOT NULL
           AND NOT (remote_ok = 1 AND remote_location IS NOT NULL
                    AND remote_latency_ms = latency_ms)
         UNION ALL
         SELECT ts, remote_latency_ms AS ms FROM check_region
         WHERE monitor_num = ${MONITOR_NUM_SQL} AND ts >= ?
           AND remote_location = ? AND remote_ok = 1
           AND remote_latency_ms IS NOT NULL
       )
       ORDER BY ts DESC LIMIT ?`,
    )
    .all(
      monitorId,
      since,
      location,
      monitorId,
      since,
      location,
      monitorId,
      since,
      location,
      monitorId,
      since,
      location,
      limit,
    ) as Array<{ ms: number }>;
  return rows.map((r) => r.ms);
}

/**
 * Builds the rollups from the raw rows that exist, for a database that
 * predates the table. Runs once: it does nothing while there are hours or
 * days. Slow counts use each monitor's current threshold.
 */
export function backfillRollups(db: Database.Database): number {
  const existing = db
    .prepare(
      `SELECT EXISTS (SELECT 1 FROM check_hour) OR EXISTS (SELECT 1 FROM check_day)`,
    )
    .pluck()
    .get();
  if (existing) return 0;
  return db
    .prepare(
      `INSERT INTO check_hour (monitor_id, ts, total, up, timeouts, slow, maintenance, latency_sum, latency_max, latency_n)
       SELECT m.id,
              (c.ts / ${HOUR_MS}) * ${HOUR_MS},
              SUM(c.maintenance = 0),
              SUM(c.ok = 1 AND c.maintenance = 0),
              SUM(c.ok = 0 AND c.maintenance = 0 AND c.error = 'timeout'),
              SUM(c.ok = 1 AND c.maintenance = 0 AND c.latency_counted = 1 AND m.slow_threshold_ms IS NOT NULL AND c.latency_ms > m.slow_threshold_ms),
              SUM(c.maintenance = 1),
              COALESCE(SUM(CASE WHEN c.ok = 1 AND c.maintenance = 0 AND c.latency_counted = 1 THEN c.latency_ms END), 0),
              COALESCE(MAX(CASE WHEN c.ok = 1 AND c.maintenance = 0 AND c.latency_counted = 1 THEN c.latency_ms END), 0),
              SUM(c.ok = 1 AND c.maintenance = 0 AND c.latency_counted = 1 AND c.latency_ms IS NOT NULL)
       FROM check_result c JOIN monitor m ON m.num = c.monitor_num
       GROUP BY c.monitor_num, (c.ts / ${HOUR_MS}) * ${HOUR_MS}`,
    )
    .run().changes;
}

/**
 * Adds each monitor's hours from before the day HOURLY_DAYS ago into one
 * row per day and deletes them, the per-location hours likewise; one
 * transaction per monitor. Day rows hold the same sums, so a bar, a total
 * or the error budget reads the same from either. A day that is already
 * there (an hour that arrived late) is added to; its count of hours with
 * checks cannot pass 24. A place's day gets its median and 95th
 * percentile from its hours' (periodQuantile). Returns how many hours went.
 */
export function rollUpOldHours(db: Database.Database, now: number): number {
  const before = Math.floor((now - HOURLY_DAYS * DAY_MS) / DAY_MS) * DAY_MS;
  const placeHours = db.prepare(
    `SELECT (ts / ${DAY_MS}) * ${DAY_MS} AS ts, location, up AS n,
            COALESCE(latency_p50, ROUND(latency_sum * 1.0 / up)) AS p50,
            COALESCE(latency_p95, ROUND(latency_sum * 1.0 / up)) AS p95
     FROM check_location_hour WHERE monitor_id = ? AND ts < ? AND up > 0`,
  );
  const placeDay = db.prepare(
    `SELECT up AS n,
            COALESCE(latency_p50, ROUND(latency_sum * 1.0 / up)) AS p50,
            COALESCE(latency_p95, ROUND(latency_sum * 1.0 / up)) AS p95
     FROM check_location_day
     WHERE monitor_id = ? AND ts = ? AND location = ? AND up > 0`,
  );
  const setPlaceDay = db.prepare(
    `UPDATE check_location_day SET latency_p50 = ?, latency_p95 = ?
     WHERE monitor_id = ? AND ts = ? AND location = ?`,
  );
  const days = db.prepare(
    `INSERT INTO check_day (monitor_id, ts, total, up, timeouts, slow, maintenance, latency_sum, latency_max, latency_n, hours)
     SELECT monitor_id, (ts / ${DAY_MS}) * ${DAY_MS}, SUM(total), SUM(up), SUM(timeouts), SUM(slow),
            SUM(maintenance), SUM(latency_sum), MAX(latency_max), SUM(latency_n), SUM(total > 0)
     FROM check_hour WHERE monitor_id = ? AND ts < ?
     GROUP BY 2
     ON CONFLICT(monitor_id, ts) DO UPDATE SET
       total = total + excluded.total,
       up = up + excluded.up,
       timeouts = timeouts + excluded.timeouts,
       slow = slow + excluded.slow,
       maintenance = maintenance + excluded.maintenance,
       latency_sum = latency_sum + excluded.latency_sum,
       latency_max = MAX(latency_max, excluded.latency_max),
       latency_n = latency_n + excluded.latency_n,
       hours = MIN(24, hours + excluded.hours)`,
  );
  const locationDays = db.prepare(
    `INSERT INTO check_location_day (monitor_id, ts, location, up, latency_sum, down, outage)
     SELECT monitor_id, (ts / ${DAY_MS}) * ${DAY_MS}, location, SUM(up), SUM(latency_sum), SUM(down),
            SUM(${OUTAGE_OR_GUESS_SQL})
     FROM check_location_hour WHERE monitor_id = ? AND ts < ?
     GROUP BY 2, 3
     ON CONFLICT(monitor_id, ts, location) DO UPDATE SET
       outage = ${OUTAGE_OR_GUESS_SQL} + excluded.outage,
       up = up + excluded.up,
       latency_sum = latency_sum + excluded.latency_sum,
       down = down + excluded.down`,
  );
  const hours = db.prepare(
    `DELETE FROM check_hour WHERE monitor_id = ? AND ts < ?`,
  );
  const locationHours = db.prepare(
    `DELETE FROM check_location_hour WHERE monitor_id = ? AND ts < ?`,
  );
  const rollUp = db.transaction((monitorId: string) => {
    // Each place's day from its hours, and from what the day already held.
    const byDay = new Map<string, PlacePeriod[]>();
    for (const h of placeHours.all(monitorId, before) as PlacePeriod[]) {
      const key = `${h.ts}\0${h.location}`;
      const list = byDay.get(key);
      if (list) list.push(h);
      else {
        const held = placeDay.get(monitorId, h.ts, h.location) as
          PlacePeriod | undefined;
        byDay.set(key, held ? [{ ...held, ts: h.ts }, h] : [h]);
      }
    }
    days.run(monitorId, before);
    locationDays.run(monitorId, before);
    for (const [key, list] of byDay) {
      const [ts, location] = key.split("\0");
      const p50 = periodQuantile(list, 0.5);
      const p95 = periodQuantile(list, 0.95);
      setPlaceDay.run(
        p50 === null ? null : Math.round(p50),
        p95 === null ? null : Math.round(p95),
        monitorId,
        Number(ts),
        location,
      );
    }
    locationHours.run(monitorId, before);
    return hours.run(monitorId, before).changes;
  });
  const ids = db.prepare(`SELECT id FROM monitor`).pluck().all() as string[];
  let merged = 0;
  for (const id of ids) {
    // Hours still without medians get them while their checks are kept.
    while (finishMonitorHours(db, id, 0, before, FINISH_CHUNK) > 0);
    merged += rollUp(id);
  }
  return merged;
}

/**
 * Every monitor's rollups before `before`, monitor by monitor through each
 * table's key. A rollup cannot outlive its monitor: the foreign key deletes it.
 */
export function pruneOldRollups(db: Database.Database, before: number): number {
  const ids = db.prepare(`SELECT id FROM monitor`).pluck().all() as string[];
  let deleted = 0;
  for (const id of ids) deleted += pruneMonitorRollups(db, id, before);
  return deleted;
}

/**
 * One monitor's hours before `before`, and its days before the day that
 * holds `before`: a day stays while any of its hours is still wanted.
 * Returns the hours and days deleted.
 */
export function pruneMonitorRollups(
  db: Database.Database,
  monitorId: string,
  before: number,
): number {
  const dayBefore = Math.floor(before / DAY_MS) * DAY_MS;
  db.prepare(
    `DELETE FROM check_location_hour WHERE monitor_id = ? AND ts < ?`,
  ).run(monitorId, before);
  db.prepare(
    `DELETE FROM check_location_day WHERE monitor_id = ? AND ts < ?`,
  ).run(monitorId, dayBefore);
  return (
    db
      .prepare(`DELETE FROM check_hour WHERE monitor_id = ? AND ts < ?`)
      .run(monitorId, before).changes +
    db
      .prepare(`DELETE FROM check_day WHERE monitor_id = ? AND ts < ?`)
      .run(monitorId, dayBefore).changes
  );
}

export function getState(
  db: Database.Database,
  monitorId: string,
): StateRow | undefined {
  const row = db
    .prepare(
      `SELECT monitor_id AS monitorId, status, consecutive_fails AS consecutiveFails,
              consecutive_slow AS consecutiveSlow, since, last_alert_at AS lastAlertAt,
              scope
       FROM monitor_state WHERE monitor_id = ?`,
    )
    .get(monitorId) as
    (Omit<StateRow, "scope"> & { scope: string | null }) | undefined;
  if (!row) return undefined;
  return {
    ...row,
    scope: row.scope ? row.scope.split(",").filter(Boolean) : null,
  };
}

/** One monitor's name, page and state, for the dashboard's frame. */
export interface TeamMonitorState {
  id: string;
  name: string;
  pageId: string;
  type: string;
  /** Null before its first check. */
  status: "up" | "slow" | "down" | null;
  since: number | null;
}

/**
 * Every monitor on a team's pages with its state, in one read: the sidebar's
 * page dots and the pulse band at the top of each dashboard page.
 */
export function teamMonitorStates(
  db: Database.Database,
  teamId: string,
): TeamMonitorState[] {
  return db
    .prepare(
      `SELECT m.id, m.name, m.page_id AS pageId, m.type, s.status, s.since
       FROM monitor m
       JOIN status_page p ON p.id = m.page_id
       LEFT JOIN monitor_state s ON s.monitor_id = m.id
       WHERE p.user_id = ? AND ${LIVE_MONITOR_SQL}
       ORDER BY m.position, m.created_at`,
    )
    .all(teamId) as TeamMonitorState[];
}

export function setState(
  db: Database.Database,
  state: Omit<StateRow, "lastAlertAt" | "scope"> & {
    lastAlertAt?: number | null;
    scope?: string[] | null;
  },
): void {
  db.prepare(
    `INSERT INTO monitor_state (monitor_id, status, consecutive_fails, consecutive_slow, since, last_alert_at, scope)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(monitor_id) DO UPDATE SET
       status = excluded.status,
       consecutive_fails = excluded.consecutive_fails,
       consecutive_slow = excluded.consecutive_slow,
       since = excluded.since,
       last_alert_at = excluded.last_alert_at,
       scope = excluded.scope`,
  ).run(
    state.monitorId,
    state.status,
    state.consecutiveFails,
    state.consecutiveSlow,
    state.since,
    state.lastAlertAt ?? null,
    state.scope && state.scope.length > 0 ? state.scope.join(",") : null,
  );
}

/** Rows deleted per statement: a day of checks goes in short writes, not one long lock. */
const PRUNE_CHUNK = 5000;

/**
 * Every monitor's checks before `before`, monitor by monitor through the
 * key; a check cannot outlive its monitor, the foreign key deletes it.
 */
export function pruneOldChecks(db: Database.Database, before: number): number {
  const ids = db.prepare(`SELECT id FROM monitor`).pluck().all() as string[];
  let deleted = 0;
  for (const id of ids) deleted += pruneMonitorChecks(db, id, before);
  return deleted;
}

/**
 * One monitor's checks before `before`, oldest first, in deletes of about
 * PRUNE_CHUNK rows: each ends after the time of the chunk's last row.
 */
export function pruneMonitorChecks(
  db: Database.Database,
  monitorId: string,
  before: number,
): number {
  let deleted = 0;
  for (const table of ["check_result", "check_region"]) {
    const stmt = db.prepare(
      `DELETE FROM ${table} WHERE monitor_num = ${MONITOR_NUM_SQL} AND ts < COALESCE(
         (SELECT ts + 1 FROM ${table} WHERE monitor_num = ${MONITOR_NUM_SQL} AND ts < ?
          ORDER BY ts LIMIT 1 OFFSET ${PRUNE_CHUNK - 1}),
         ?)`,
    );
    for (;;) {
      const { changes } = stmt.run(monitorId, monitorId, before, before);
      // The regions' rows go with their runs and are not counted.
      if (table === "check_result") deleted += changes;
      if (changes < PRUNE_CHUNK) break;
    }
  }
  return deleted;
}

export interface LatestCheck {
  ts: number;
  ok: 0 | 1;
  statusCode: number | null;
  latencyMs: number | null;
  error: string | null;
  maintenance: 0 | 1;
  remoteOk: 0 | 1 | null;
  location: string | null;
  remoteLocation: string | null;
  /** Where the recorded reading was taken: the second look's place when it was the one kept. */
  readingLocation: string | null;
}

export function latestCheck(
  db: Database.Database,
  monitorId: string,
): LatestCheck | undefined {
  return db
    .prepare(
      `SELECT ts, ok, status_code AS statusCode, latency_ms AS latencyMs, error,
              maintenance, remote_ok AS remoteOk, NULLIF(location, '') AS location,
              remote_location AS remoteLocation,
              ${READING_LOCATION_SQL} AS readingLocation
       FROM check_result WHERE monitor_num = ${MONITOR_NUM_SQL}
       ORDER BY ts DESC LIMIT 1`,
    )
    .get(monitorId) as LatestCheck | undefined;
}

export interface CheckTotals {
  total: number;
  failed: number;
  timeouts: number;
  maintenance: number;
  /** Checks where the second location was asked. */
  remoteAsked: number;
  /** Failures the second location agreed with. */
  remoteConfirmed: number;
  /** Failures the second location did not see, so they did not count. */
  remoteOverruled: number;
  /** Distinct monitors with at least one failed check in the window. */
  failingMonitors: number;
}

/**
 * Everything that happened across all monitors since `sinceMs`, for the
 * operations page. Read monitor by monitor through the key, which touches
 * the same rows an index on ts would.
 */
export function checkTotals(
  db: Database.Database,
  sinceMs: number,
): CheckTotals {
  return db
    .prepare(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(ok = 0 AND maintenance = 0), 0) AS failed,
              COALESCE(SUM(ok = 0 AND maintenance = 0 AND error = 'timeout'), 0) AS timeouts,
              COALESCE(SUM(maintenance = 1), 0) AS maintenance,
              COALESCE(SUM(remote_ok IS NOT NULL), 0) AS remoteAsked,
              COALESCE(SUM(remote_ok = 0), 0) AS remoteConfirmed,
              COALESCE(SUM(remote_ok = 1), 0) AS remoteOverruled,
              COUNT(DISTINCT CASE WHEN ok = 0 AND maintenance = 0 THEN monitor_num END) AS failingMonitors
       FROM check_result WHERE monitor_num IN (SELECT num FROM monitor) AND ts >= ?`,
    )
    .get(sinceMs) as CheckTotals;
}

/** How many monitors are in each state right now. */
export function stateCounts(
  db: Database.Database,
): Record<"up" | "slow" | "down", number> {
  const rows = db
    .prepare(`SELECT status, COUNT(*) AS n FROM monitor_state GROUP BY status`)
    .all() as Array<{ status: "up" | "slow" | "down"; n: number }>;
  const out = { up: 0, slow: 0, down: 0 };
  for (const row of rows) out[row.status] = row.n;
  return out;
}

/** The rollup tables, for the operations page. */
export const ROLLUP_TABLES = [
  "check_hour",
  "check_day",
  "check_location_hour",
  "check_location_day",
] as const;

/**
 * Row counts and the oldest raw check, for the database section. The counts
 * walk the tables; the oldest check is each monitor's first, one seek apiece.
 */
export function checkTableStats(db: Database.Database): {
  checks: number;
  oldestCheck: number | null;
  rollups: Array<{ name: (typeof ROLLUP_TABLES)[number]; rows: number }>;
} {
  const checks = db.prepare(`SELECT COUNT(*) AS n FROM check_result`).get() as {
    n: number;
  };
  const oldest = db
    .prepare(
      `SELECT MIN((SELECT MIN(ts) FROM check_result WHERE monitor_num = m.num)) AS ts
       FROM monitor m`,
    )
    .get() as { ts: number | null };
  const rollups = ROLLUP_TABLES.map((name) => ({
    name,
    rows: db.prepare(`SELECT COUNT(*) FROM ${name}`).pluck().get() as number,
  }));
  return { checks: checks.n, oldestCheck: oldest.ts, rollups };
}
