import type Database from "better-sqlite3";
import {
  MONITOR_NUM_SQL,
  READING_LOCATION_SQL,
  SLOW_SQL,
  type CheckTiming,
} from "./checks";
import { describeError } from "./format";
import { locationLabel } from "./locations";
import { rollupSummary } from "./queries";
import { median } from "./response-times";
import { inRegionOrder, regionName, regionOf, type Region } from "./regions";

/**
 * What the drawer on a strip shows for one bar: the checks behind it, one
 * by one, with where each ran and what the second location said. Read from
 * the raw rows; a bar older than those keeps its hourly or daily totals only.
 */

const HOUR_MS = 60 * 60 * 1000;
/** The widest bar there is: a merged bucket on the one-year range. */
export const MAX_DETAIL_WINDOW_MS = 40 * 24 * HOUR_MS;
/** How many checks are listed. A day at a check a minute is 1,440. */
export const DETAIL_ROWS = 300;

export interface DetailCheck {
  ts: number;
  ok: boolean;
  slow: boolean;
  maintenance: boolean;
  statusCode: number | null;
  latencyMs: number | null;
  /** What went wrong, in the page's own words: "Timed out". Null on a pass. */
  problem: string | null;
  /**
   * The stored error as it came from the socket. Owners only: it can name
   * a host, an address or a port the public page does not show.
   */
  error: string | null;
  /** Where it ran, as visitors know the place. Null when locations are not shown. */
  location: string | null;
  /**
   * Where the recorded reading's time went, when the check recorded it; on
   * a failure, as far as it got (a phase it never finished is null).
   */
  timing: CheckTiming | null;
  /** The address it connected to. Owners only, like the stored error. */
  address: string | null;
  /**
   * What the first place saw, when it failed and a second got through: in
   * the page's words, and to the owner word for word as `firstError`.
   */
  firstProblem: string | null;
  firstError: string | null;
  /**
   * The second opinion, when one was asked for. `kept` says its reading is
   * the one the row records, which is how a failure here that the second
   * location did not see ends up as a pass.
   */
  second: {
    location: string | null;
    ok: boolean;
    latencyMs: number | null;
    kept: boolean;
  } | null;
  /** What the other regions saw in the same run, when they were asked. */
  others?: Array<{
    region: string;
    location: string | null;
    ok: boolean;
    latencyMs: number | null;
    problem: string | null;
  }>;
}

/** What a caller may see. The public page gets less than the owner. */
export interface DetailAccess {
  /** The stored error strings, word for word. */
  rawErrors: boolean;
  /** Where each check ran and the mean per location. */
  locations: boolean;
}

export interface CheckDetail {
  from: number;
  to: number;
  total: number;
  passed: number;
  timeouts: number;
  slow: number;
  maintenance: number;
  /** The counted readings as they were read: their median, fastest and slowest. */
  latency: { median: number; min: number; max: number } | null;
  /** `counted`: whether the location's readings count toward response time. */
  locations: Array<{
    label: string;
    checks: number;
    medianMs: number;
    counted: boolean;
  }>;
  /**
   * Each region's runs in the span, with its places, when two or more were
   * checked from: how many it passed and the median of their readings.
   */
  regions?: Array<{
    name: string;
    checks: number;
    passed: number;
    medianMs: number | null;
    places: string[];
  }>;
  checks: DetailCheck[];
  /**
   * all: every check in the window is listed. trouble: there were too many,
   * so only those that did not pass cleanly are. none: the raw checks are
   * gone and the figures come from the rollups. partial: some of the
   * raw checks are gone, so the figures come from the rollups and the
   * list holds what is left.
   */
  listed: "all" | "trouble" | "none" | "partial";
}

interface Row {
  ts: number;
  ok: 0 | 1;
  statusCode: number | null;
  latencyMs: number | null;
  error: string | null;
  maintenance: 0 | 1;
  remoteOk: 0 | 1 | null;
  remoteLatencyMs: number | null;
  location: string | null;
  remoteLocation: string | null;
  latencyCounted: 0 | 1;
  slow: 0 | 1;
  firstError: string | null;
  dnsMs: number | null;
  connectMs: number | null;
  tlsMs: number | null;
  firstByteMs: number | null;
  address: string | null;
}

const COLUMNS = `ts, ok, status_code AS statusCode, latency_ms AS latencyMs, error,
  maintenance, remote_ok AS remoteOk, remote_latency_ms AS remoteLatencyMs,
  NULLIF(location, '') AS location, remote_location AS remoteLocation,
  latency_counted AS latencyCounted, ${SLOW_SQL} AS slow,
  first_error AS firstError, dns_ms AS dnsMs, connect_ms AS connectMs,
  tls_ms AS tlsMs, first_byte_ms AS firstByteMs, address`;

export function checkDetail(
  db: Database.Database,
  monitor: { id: string; slowThresholdMs: number | null },
  from: number,
  to: number,
  access: DetailAccess = { rawErrors: true, locations: true },
): CheckDetail {
  const threshold = monitor.slowThresholdMs;
  const totals = db
    .prepare(
      `SELECT COALESCE(SUM(maintenance = 0), 0) AS total,
              COALESCE(SUM(ok = 1 AND maintenance = 0), 0) AS passed,
              COALESCE(SUM(ok = 0 AND maintenance = 0 AND error = 'timeout'), 0) AS timeouts,
              COALESCE(SUM(${SLOW_SQL}), 0) AS slow,
              COALESCE(SUM(maintenance = 1), 0) AS maintenance
       FROM check_result WHERE monitor_num = ${MONITOR_NUM_SQL} AND ts >= ? AND ts < ?`,
    )
    .get(threshold, threshold, threshold, monitor.id, from, to) as {
    total: number;
    passed: number;
    timeouts: number;
    slow: number;
    maintenance: number;
  };
  if (totals.total === 0 && totals.maintenance === 0) {
    // Hour-aligned, like the rows it reads: a bar this old is a day or more.
    const start = Math.floor(from / HOUR_MS) * HOUR_MS;
    const end = Math.ceil(to / HOUR_MS) * HOUR_MS;
    const rolled = rollupSummary(db, monitor.id, start, end);
    return {
      from,
      to,
      total: rolled.total,
      passed: rolled.up,
      timeouts: rolled.timeouts,
      slow: rolled.slow,
      maintenance: rolled.maintenance,
      latency: null,
      locations: [],
      checks: [],
      listed: "none",
    };
  }
  // A bar that straddles the end of the raw checks: the rollups know
  // of more than the rows that are left, so they give the figures.
  const hourly =
    from % HOUR_MS === 0 && to % HOUR_MS === 0
      ? rollupSummary(db, monitor.id, from, to)
      : null;
  const pruned = hourly !== null && hourly.total > totals.total;
  const everything = totals.total + totals.maintenance <= DETAIL_ROWS;
  const rows = db
    .prepare(
      `SELECT ${COLUMNS} FROM check_result
       WHERE monitor_num = ${MONITOR_NUM_SQL} AND ts >= ? AND ts < ?
         ${everything ? "" : `AND (ok = 0 OR maintenance = 1 OR remote_ok IS NOT NULL OR ${SLOW_SQL})`}
       ORDER BY ts DESC LIMIT ${DETAIL_ROWS}`,
    )
    .all(
      ...(everything
        ? [threshold, threshold, threshold, monitor.id, from, to]
        : [
            threshold,
            threshold,
            threshold,
            monitor.id,
            from,
            to,
            threshold,
            threshold,
            threshold,
          ]),
    ) as Row[];
  // Every passed reading in the span, for the medians: by place, and the
  // counted ones together.
  const readings = db
    .prepare(
      `SELECT ${READING_LOCATION_SQL} AS location, latency_ms AS ms,
              latency_counted AS counted
       FROM check_result
       WHERE monitor_num = ${MONITOR_NUM_SQL} AND ts >= ? AND ts < ?
         AND ok = 1 AND maintenance = 0 AND latency_ms IS NOT NULL`,
    )
    .all(monitor.id, from, to) as Array<{
    location: string | null;
    ms: number;
    counted: 0 | 1;
  }>;
  const counted = readings.filter((r) => r.counted === 1).map((r) => r.ms);
  const byPlace = new Map<string, { values: number[]; counted: boolean }>();
  for (const r of readings) {
    if (r.location === null) continue;
    const place = byPlace.get(r.location) ?? { values: [], counted: false };
    place.values.push(r.ms);
    place.counted ||= r.counted === 1;
    byPlace.set(r.location, place);
  }
  const places = [...byPlace].map(([location, p]) => ({
    location,
    checks: p.values.length,
    medianMs: Math.round(median(p.values) ?? 0),
    counted: p.counted,
  }));
  const showRegions = access.locations && !pruned;
  const regions = showRegions ? regionTotals(db, monitor.id, from, to) : [];
  const others = new Map<number, NonNullable<DetailCheck["others"]>>();
  if (regions.length > 1)
    for (const r of db
      .prepare(
        `SELECT ts, region, NULLIF(location, '') AS location, ok,
                latency_ms AS latencyMs, error
         FROM check_region
         WHERE monitor_num = ${MONITOR_NUM_SQL} AND ts >= ? AND ts < ?`,
      )
      .all(monitor.id, from, to) as Array<{
      ts: number;
      region: string;
      location: string | null;
      ok: 0 | 1;
      latencyMs: number | null;
      error: string | null;
    }>) {
      const list = others.get(r.ts) ?? [];
      list.push({
        region: regionName(r.region),
        location: r.location === null ? null : locationLabel(r.location),
        ok: r.ok === 1,
        latencyMs: r.latencyMs,
        problem: r.ok === 1 ? null : describeError(r.error),
      });
      others.set(r.ts, list);
    }
  return {
    from,
    to,
    ...(regions.length > 1 ? { regions } : {}),
    total: pruned ? hourly.total : totals.total,
    passed: pruned ? hourly.up : totals.passed,
    timeouts: pruned ? hourly.timeouts : totals.timeouts,
    slow: pruned ? hourly.slow : totals.slow,
    maintenance: pruned ? hourly.maintenance : totals.maintenance,
    latency:
      pruned || counted.length === 0
        ? null
        : {
            median: Math.round(median(counted) ?? 0),
            min: Math.min(...counted),
            max: Math.max(...counted),
          },
    locations: (access.locations && !pruned ? places : [])
      .map((p) => ({
        label: locationLabel(p.location),
        checks: p.checks,
        medianMs: p.medianMs,
        counted: p.counted,
      }))
      .sort((a, b) => a.label.localeCompare(b.label)),
    checks: rows.map((r) => ({
      ts: r.ts,
      ok: r.ok === 1,
      slow: r.slow === 1,
      maintenance: r.maintenance === 1,
      statusCode: r.statusCode,
      latencyMs: r.latencyMs,
      problem: r.ok === 1 ? null : describeError(r.error),
      error: access.rawErrors ? r.error : null,
      location:
        access.locations && r.location !== null
          ? locationLabel(r.location)
          : null,
      timing:
        r.maintenance === 0 &&
        [r.dnsMs, r.connectMs, r.tlsMs, r.firstByteMs].some((v) => v !== null)
          ? {
              dnsMs: r.dnsMs,
              connectMs: r.connectMs,
              tlsMs: r.tlsMs,
              firstByteMs: r.firstByteMs,
            }
          : null,
      address: access.rawErrors ? r.address : null,
      firstProblem: r.firstError === null ? null : describeError(r.firstError),
      firstError: access.rawErrors ? r.firstError : null,
      second:
        r.remoteOk === null
          ? null
          : {
              location:
                access.locations && r.remoteLocation !== null
                  ? locationLabel(r.remoteLocation)
                  : null,
              ok: r.remoteOk === 1,
              latencyMs: r.remoteLatencyMs,
              // The rule readingLocation applies: the row carries the
              // second location's reading when the two latencies agree.
              kept: r.remoteOk === 1 && r.remoteLatencyMs === r.latencyMs,
            },
      ...(others.has(r.ts) ? { others: others.get(r.ts) } : {}),
    })),
    listed: pruned ? "partial" : everything ? "all" : "trouble",
  };
}

/**
 * Each region's runs in a span: the runs' own rows and what the other
 * regions saw in them, by the place that read them, gathered per region.
 */
function regionTotals(
  db: Database.Database,
  monitorId: string,
  from: number,
  to: number,
): NonNullable<CheckDetail["regions"]> {
  const rows = db
    .prepare(
      `SELECT location, ok, latency_ms AS ms
       FROM (
         SELECT ${READING_LOCATION_SQL} AS location, ok, latency_ms
         FROM check_result
         WHERE monitor_num = ${MONITOR_NUM_SQL} AND ts >= ? AND ts < ? AND maintenance = 0
         UNION ALL
         SELECT ${READING_LOCATION_SQL} AS location, ok, latency_ms
         FROM check_region
         WHERE monitor_num = ${MONITOR_NUM_SQL} AND ts >= ? AND ts < ?
       )
       WHERE location IS NOT NULL`,
    )
    .all(monitorId, from, to, monitorId, from, to) as Array<{
    location: string;
    ok: 0 | 1;
    ms: number | null;
  }>;
  const byRegion = new Map<
    Region,
    { checks: number; passed: number; values: number[]; places: string[] }
  >();
  for (const row of rows) {
    const region = regionOf(row.location);
    const r = byRegion.get(region) ?? {
      checks: 0,
      passed: 0,
      values: [],
      places: [],
    };
    r.checks++;
    if (row.ok === 1) {
      r.passed++;
      if (row.ms !== null) r.values.push(row.ms);
    }
    const label = locationLabel(row.location);
    if (!r.places.includes(label)) r.places.push(label);
    byRegion.set(region, r);
  }
  return inRegionOrder(byRegion.keys()).flatMap((region) => {
    const r = byRegion.get(region);
    const mid = r ? median(r.values) : null;
    return r
      ? [
          {
            name: regionName(region),
            checks: r.checks,
            passed: r.passed,
            medianMs: mid === null ? null : Math.round(mid),
            places: r.places.sort(),
          },
        ]
      : [];
  });
}

/** The window a request asks for, or null when it is not one a bar could have. */
export function detailWindow(
  params: URLSearchParams,
): { monitorId: string; from: number; to: number } | null {
  const monitorId = params.get("monitor") ?? "";
  const from = Number(params.get("from"));
  const to = Number(params.get("to"));
  if (!monitorId || !Number.isFinite(from) || !Number.isFinite(to)) return null;
  if (from < 0 || to <= from || to - from > MAX_DETAIL_WINDOW_MS) return null;
  return { monitorId, from, to };
}
