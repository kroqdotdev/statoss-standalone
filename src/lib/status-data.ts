import { componentBuckets } from "./component-history";
import { cache } from "react";
import { and, eq } from "drizzle-orm";
import { getDrizzle, getSqlite } from "@/db";
import {
  statusPage,
  type Deploy,
  type Monitor,
  type StatusPage,
} from "@/db/schema";
import { visiblePage } from "./page-visibility";
import type { MonitorView } from "@/components/status/MonitorSection";
import { checkLate, LATENCY_TYPES } from "./monitor-types";
import { cached, cachedFor } from "./cache";
import {
  getHomePlaces,
  getRegionStates,
  getState,
  latestCheck,
  passedReadings,
  type StateRow,
} from "./checks";
import type { MonitorStatus } from "./state";
import { deploysBetween, markersFor } from "./deploys";
import {
  currentIncidents,
  incidentsBetween,
  incidentView,
  maintenanceOver,
  pastIncidents,
  pastIncidentsStarted,
  type IncidentView,
} from "./incidents";
import {
  fillMonths,
  HISTORY_LIMIT,
  historyMonths,
  historyPage,
  monthsSpan,
} from "./incident-history";
import { slugFromHost } from "./pages";
import {
  choiceRegions,
  countsForLatency,
  homePlacesFor,
  homeRegion,
  labelledLines,
  latencyLocationsFor,
  locationLabel,
} from "./locations";
import { regionViews } from "./region-views";
import { isRegion, regionName, regionOf, type Region } from "./regions";
import {
  judgesSpeed,
  sharedThreshold,
  storedThresholds,
} from "./slow-thresholds";
import {
  bucketSeries,
  EMPTY_BUCKET,
  failureRuns,
  firstCheckTs,
  placeLines,
  placePeriods,
  rangeWindow,
  readFailureRuns,
  rollupPlaceLines,
  rollupView,
  sliceFailureRuns,
  type Bucket,
  type LocationLine,
  windowSummary,
  type WindowSummary,
} from "./queries";
import {
  BASELINE_MS,
  median,
  rawResponseTimes,
  rollupResponseTimes,
  windowFigures,
  type Figures,
  type PlacePeriod,
  type Reading,
  type ResponseTimes,
} from "./response-times";
import { RANGES, readsFromRollups, type RangeKey } from "./ranges";
import { storedVendor, vendorView } from "./vendors";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** How far back the feeds list past incidents, and the shortest incident history a page has. */
export const INCIDENT_HISTORY_DAYS = 30;
/** How far back the public page itself lists past incidents; older ones are in its history. */
export const PAGE_INCIDENT_DAYS = 7;

/** How far back a page's incident history and incident pages go: the server's history, and never less than 30 days. */
export function incidentHistoryDays(limits: { historyDays: number }): number {
  return Math.max(INCIDENT_HISTORY_DAYS, limits.historyDays);
}

/**
 * How long a range read from the rollups is served from cache while ticks
 * land: its bars are an hour or a day wide, and a year of a 50-monitor page
 * is seconds of work, too much to redo every minute. So the 7 days lag by
 * up to 5 minutes, the 30 and 90 days and the year by up to 15. An edit clears
 * them at once, and none outlives the bucket it was computed in. The 24
 * hours are not here: they follow every tick.
 */
export const LONG_RANGE_CACHE_MS: Partial<Record<RangeKey, number>> = {
  "7d": 5 * MINUTE_MS,
  "30d": 15 * MINUTE_MS,
  "90d": 15 * MINUTE_MS,
  "1y": 15 * MINUTE_MS,
};

export type PageWithMonitors = StatusPage & { monitors: Monitor[] };

/**
 * A page by its slug. Once per request (React's cache: the page and its
 * metadata both ask); outside a render it simply runs.
 */
export const findPageBySlug = cache(
  (slug: string): PageWithMonitors | undefined =>
    getDrizzle()
      .query.statusPage.findFirst({
        where: and(eq(statusPage.slug, slug), visiblePage),
        with: {
          monitors: {
            where: (m, { isNull }) => isNull(m.archivedAt),
            orderBy: (m, { asc }) => [asc(m.position), asc(m.createdAt)],
          },
        },
      })
      .sync(),
);

/**
 * A page by the hostname it was requested on: subdomain first, then custom
 * domain.
 */
export const findPageByHost = cache(function findPageByHost(
  host: string,
): PageWithMonitors | undefined {
  const slug = slugFromHost(host);
  if (slug) return findPageBySlug(slug);
  return getDrizzle()
    .query.statusPage.findFirst({
      where: and(eq(statusPage.customDomain, host), visiblePage),
      with: {
        monitors: {
          where: (m, { isNull }) => isNull(m.archivedAt),
          orderBy: (m, { asc }) => [asc(m.position), asc(m.createdAt)],
        },
      },
    })
    .sync();
});

/**
 * A page by hostname, unless it is a custom domain that is not served.
 */
export function servedPageByHost(host: string): PageWithMonitors | undefined {
  const page = findPageByHost(host);
  if (!page) return undefined;
  return page;
}

/**
 * What a monitor's status is right now. A component has no checks: it
 * is up until its owner or an incident says otherwise, on the page, in
 * status.json and on the badge alike. Anything else is unknown until its
 * first check has run.
 */
export function effectiveStatus(
  monitor: { type: string },
  state: Pick<StateRow, "status"> | undefined,
): MonitorStatus {
  if (state) return state.status;
  return monitor.type === "component" ? "up" : "unknown";
}

/**
 * Everything the public page shows for one monitor. The aggregate queries
 * scan the whole window, so they are shared by every request: the 24 hours
 * until the next tick's checks land, a longer range for its cache time.
 * The state, the last check and the 24-hour headline follow every tick.
 */
export function monitorView(
  monitor: Monitor,
  range: RangeKey,
  now: number,
  /** The page's deploys, when they should be drawn; the monitor's own are picked out. */
  deploys: Deploy[] = [],
  /** Whether the strip gets a lane per region, and the regions' response times. */
  withLocations = false,
  /** Whether a component follows its vendor. */
  withVendors = false,
  /** The server's check interval, for saying when a check is late. */
  intervalSeconds = 60,
  /** The page's choice of locations for response times; null is all. */
  pageLatencyLocations: string[] | null = null,
): MonitorView {
  const sqlite = getSqlite();
  const spec = RANGES[range];
  const { start, end } = rangeWindow(spec, now);
  const state = getState(sqlite, monitor.id);
  const lastCheckedAt =
    monitor.type === "component"
      ? null
      : (latestCheck(sqlite, monitor.id)?.ts ?? null);
  const late = checkLate(
    monitor.type,
    lastCheckedAt,
    intervalSeconds,
    now,
    monitor.intervalSeconds,
  );
  const threshold = monitor.slowThresholdMs;
  const rolled = readsFromRollups(spec);
  if (monitor.type === "component") {
    // Its states over the range, once a tick like the checked strips.
    const states = cached(`${monitor.id}\0${range}\0states`, () =>
      componentBuckets(getDrizzle(), monitor.id, spec, now),
    );
    const vendor =
      withVendors && monitor.vendorUrl
        ? cached(`${monitor.id}\0vendor`, () =>
            vendorView(
              storedVendor(getDrizzle(), monitor.vendorUrl ?? ""),
              monitor.vendorUrl ?? "",
              monitor.vendorComponent,
              now,
            ),
          )
        : null;
    return {
      id: monitor.id,
      name: monitor.name,
      type: monitor.type,
      group: monitor.groupName,
      slowThresholdMs: null,
      status: effectiveStatus(monitor, state),
      since: state?.since ?? null,
      lastCheckedAt,
      late,
      buckets: states,
      summary: { ...EMPTY_BUCKET },
      runs: [],
      last24h: { ...EMPTY_BUCKET },
      vendor:
        vendor === null
          ? null
          : {
              name: vendor.name,
              url: vendor.url,
              incidents: vendor.incidents,
              problem: vendor.problem,
            },
    };
  }
  const ttl = LONG_RANGE_CACHE_MS[range];
  const hold = <T>(key: string, compute: () => T): T =>
    ttl === undefined
      ? cached(key, compute)
      : cachedFor(key, ttl, compute, end);
  // A threshold change bumps both versions, so it is not part of the key;
  // the rollups keep the slow counts as recorded in any case.
  // Keyed by the range's start too, so bars and their response times read
  // in the same tick share one grid when a bucket ends between them.
  const data = hold(`${monitor.id}\0${range}\0${start}`, () => {
    return rolled
      ? rollupView(sqlite, monitor.id, spec, now)
      : {
          buckets: bucketSeries(sqlite, monitor.id, spec, now, threshold),
          summary: windowSummary(sqlite, monitor.id, start, end, threshold),
        };
  });
  // Runs follow every tick on every range, like the state shown beside
  // them: a held run would still say "ongoing" after the monitor is back.
  // They come from the raw rows, read once a tick for whichever long
  // ranges need them through the index of failed checks, and cut to each.
  const runs = cached(`${monitor.id}\0${range}\0runs`, () =>
    (rolled
      ? sliceFailureRuns(
          cached(`${monitor.id}\0runs`, () =>
            readFailureRuns(sqlite, monitor.id),
          ),
          start,
          end,
        )
      : failureRuns(sqlite, monitor.id, start, end)
    ).map((run) => ({ ...run, locations: run.locations.map(locationLabel) })),
  );
  // The headline's last 24 hours, whichever range is on show.
  const last24h = cached(`${monitor.id}\0last24h`, () =>
    windowSummary(sqlite, monitor.id, now - DAY_MS, now + 1, threshold),
  );
  // A heartbeat, a certificate or a domain has no response time worth
  // showing: the rollups carry zeros for it, which would read as "0 ms".
  const timed = LATENCY_TYPES.has(monitor.type);
  const choice = countedChoice(monitor, pageLatencyLocations);
  const counts = (location: string) => countsForLatency(choice, location);
  const times = !timed
    ? null
    : rolled
      ? hold(
          `${monitor.id}\0${range}\0times\0${start}\0${choiceKey(choice)}`,
          () =>
            rollupResponseTimes(
              placePeriods(sqlite, monitor.id, start, end, now),
              { start, bucketMs: spec.bucketMs, buckets: spec.buckets },
              counts,
              // Thirty and ninety days and a year are long enough to compare the
              // places over themselves without turning over.
              range === "7d" ? weekBefore(monitor.id, start, now) : undefined,
              homesNow(monitor),
            ),
        )
      : dayTimes(monitor, pageLatencyLocations, now);
  const day = timed ? dayFigures(monitor, pageLatencyLocations, now) : null;
  return {
    id: monitor.id,
    name: monitor.name,
    type: monitor.type,
    group: monitor.groupName,
    slowThresholdMs: timed ? stripThreshold(monitor, choice) : threshold,
    judgesSpeed:
      timed && judgesSpeed(threshold, storedThresholds(monitor.slowThresholds)),
    status: state?.status ?? "unknown",
    since: state?.since ?? null,
    lastCheckedAt,
    late,
    buckets: withTimes(data.buckets, times),
    summary: withFigures(data.summary, times),
    runs,
    runsFrom: rolled
      ? cached(`${monitor.id}\0firstCheck`, () =>
          firstCheckTs(sqlite, monitor.id),
        )
      : null,
    last24h: withFigures(last24h, day),
    lines: [],
    checkedFrom: [],
    ...(withLocations
      ? regionParts(monitor, state, choice, times, hold, range, now, start)
      : {}),
    deploys: markersFor(deploys, monitor.id),
  };
}

/** Bars with the response times a page shows (response-times.ts), or none. */
export function withTimes(
  buckets: Bucket[],
  times: Pick<ResponseTimes, "buckets"> | null,
): Bucket[] {
  return buckets.map((b, i) => {
    const t = times?.buckets[i];
    // A bar whose checks all failed has no response time to show.
    return t && b.up > 0 && t.ms !== null
      ? { ...b, latencyMs: t.ms, latencyN: Math.max(1, t.n) }
      : { ...b, latencyMs: null, latencyN: 0 };
  });
}

/** A window's totals with its median and spread, or with none. */
export function withFigures<T extends WindowSummary>(
  summary: T,
  figures: Figures | null,
): T {
  return figures === null || summary.up === 0
    ? { ...summary, latencyMs: null, latencyN: 0, latencyP95: null }
    : {
        ...summary,
        latencyMs: figures.medianMs,
        latencyN: figures.n,
        latencyP95: figures.p95Ms,
      };
}

/**
 * The regions whose readings count toward a monitor's response time, as
 * the scheduler judges them (loadJobs): this box's alone on a plan without
 * locations, a pinned monitor's own region, else its choice or its
 * page's. Readings say for themselves whether they counted; this decides
 * for the other regions' readings in a run and for the rollups.
 */
export function countedChoice(
  monitor: Pick<Monitor, "pageId" | "latencyLocations" | "pinnedRegion">,
  pageLatencyLocations: string[] | null,
): string[] | null {
  const owner = cached(`page-owner\0${monitor.pageId}`, () =>
    getDrizzle()
      .select({ userId: statusPage.userId })
      .from(statusPage)
      .where(eq(statusPage.id, monitor.pageId))
      .get(),
  );
  if (!owner) return null;
  return monitor.pinnedRegion
    ? [monitor.pinnedRegion]
    : latencyLocationsFor(monitor.latencyLocations, pageLatencyLocations);
}

/**
 * The monitor's own thresholds by region
 * and the one threshold its counted regions share for the strip's line
 * (null when they differ).
 */
export function stripThreshold(
  monitor: Pick<
    Monitor,
    | "pageId"
    | "slowThresholdMs"
    | "slowThresholds"
    | "latencyLocations"
    | "pinnedRegion"
  >,
  choice: string[] | null,
): number | null {
  const owner = cached(`page-owner\0${monitor.pageId}`, () =>
    getDrizzle()
      .select({ userId: statusPage.userId })
      .from(statusPage)
      .where(eq(statusPage.id, monitor.pageId))
      .get(),
  );
  if (!owner) return monitor.slowThresholdMs;
  return sharedThreshold(
    monitor.slowThresholdMs,
    storedThresholds(monitor.slowThresholds),
    choiceRegions(choice),
  );
}

/** A choice as part of a cache key: pages can differ in it. */
function choiceKey(choice: string[] | null): string {
  return choice === null ? "home" : choice.join(",");
}

/**
 * A monitor's passed readings from an hour before the 24-hour range on,
 * so its first bars have readings to take a median of. Once a tick.
 */
function dayReadings(monitorId: string, now: number): Reading[] {
  return cached(`${monitorId}\0readings`, () =>
    passedReadings(
      getSqlite(),
      monitorId,
      rangeWindow(RANGES["24h"], now).start - HOUR_MS,
      Number.MAX_SAFE_INTEGER,
    ),
  );
}

/**
 * Each region's median over the last 24 hours, as read, not levelled: the
 * number a reading there is judged against a threshold by.
 */
export function dayRegionMedians(
  monitorId: string,
  now: number,
): Partial<Record<Region, number>> {
  const byRegion = new Map<Region, number[]>();
  for (const r of dayReadings(monitorId, now)) {
    if (r.ts < now - DAY_MS) continue;
    const region = r.location ? regionOf(r.location) : homeRegion();
    const list = byRegion.get(region) ?? [];
    list.push(r.ms);
    byRegion.set(region, list);
  }
  const out: Partial<Record<Region, number>> = {};
  for (const [region, list] of byRegion) {
    const m = median(list);
    if (m !== null) out[region] = Math.round(m);
  }
  return out;
}

/**
 * Each place's hours in the week before `start`, which the short ranges
 * compare their places over (BASELINE_MS in src/lib/response-times.ts).
 * They change once an hour, so they are kept for ten minutes.
 */
function weekBefore(
  monitorId: string,
  start: number,
  now: number,
): PlacePeriod[] {
  const until = Math.floor(start / HOUR_MS) * HOUR_MS;
  return cachedFor(`${monitorId}\0weekBefore\0${until}`, 10 * 60_000, () =>
    placePeriods(getSqlite(), monitorId, until - BASELINE_MS, until, now),
  );
}

/**
 * The places running a monitor's regions now (src/lib/home-places.ts): the
 * ones its page or itself names, else the ones kept as its fastest. The
 * longer ranges, drawn from every place's hours, are put on their level.
 */
export function homesNow(
  monitor: Pick<Monitor, "id" | "pageId" | "homePlaces">,
): Set<string> {
  return cached(`${monitor.id}\0homes`, () => {
    const page = getDrizzle()
      .select({ homePlaces: statusPage.homePlaces })
      .from(statusPage)
      .where(eq(statusPage.id, monitor.pageId))
      .get();
    const named = homePlacesFor(monitor.homePlaces, page?.homePlaces);
    const regions = new Set<string>(named.map(regionOf));
    const kept = [...getHomePlaces(getSqlite(), monitor.id)]
      .filter(([region]) => !regions.has(region))
      .map(([, home]) => home.place);
    return new Set([...named, ...kept]);
  });
}

/**
 * The 24-hour range's response times as the strip draws them, once a
 * tick: for the page, and for the dashboard's cards.
 */
export function dayTimes(
  monitor: Pick<Monitor, "id" | "pageId" | "latencyLocations" | "pinnedRegion">,
  pageLatencyLocations: string[] | null,
  now: number,
): ResponseTimes {
  const choice = countedChoice(monitor, pageLatencyLocations);
  const spec = RANGES["24h"];
  const { start } = rangeWindow(spec, now);
  return cached(
    `${monitor.id}\0day\0times\0${start}\0${choiceKey(choice)}`,
    () =>
      rawResponseTimes(
        dayReadings(monitor.id, now),
        { start, bucketMs: spec.bucketMs, buckets: spec.buckets },
        (location) => countsForLatency(choice, location),
        weekBefore(monitor.id, start - HOUR_MS, now),
      ),
  );
}

/**
 * A monitor's response time over the last 24 hours as its page gives it:
 * the median of its counted readings, each region levelled to its fastest
 * shared place, and the 95th percentile. The same figure on the page, in
 * the API, in status.json and on the dashboard.
 */
export function dayFigures(
  monitor: Pick<Monitor, "id" | "pageId" | "latencyLocations" | "pinnedRegion">,
  pageLatencyLocations: string[] | null,
  now: number,
): Figures {
  const choice = countedChoice(monitor, pageLatencyLocations);
  return cached(`${monitor.id}\0last24h\0times\0${choiceKey(choice)}`, () =>
    windowFigures(
      dayReadings(monitor.id, now),
      (location) => countsForLatency(choice, location),
      now - DAY_MS,
      now + 1,
      weekBefore(
        monitor.id,
        rangeWindow(RANGES["24h"], now).start - HOUR_MS,
        now,
      ),
    ),
  );
}

/**
 * What a strip shows of its regions: a lane and response times per region
 * over the range, where its response times come from (each counted
 * region's fastest shared place, or the region when it has one), and each
 * region's state now. Nothing when fewer than two regions have readings.
 */
function regionParts(
  monitor: Monitor,
  state: StateRow | undefined,
  choice: string[] | null,
  times: ResponseTimes | null,
  hold: <T>(key: string, compute: () => T) => T,
  range: RangeKey,
  now: number,
  start: number,
): Pick<MonitorView, "regions" | "speedFrom" | "downFrom" | "regionNow"> {
  const sqlite = getSqlite();
  const spec = RANGES[range];
  const regions = hold(`${monitor.id}\0${range}\0regions\0${start}`, () =>
    regionViews(
      readsFromRollups(spec)
        ? rollupPlaceLines(sqlite, monitor.id, spec, now)
        : placeLines(sqlite, monitor.id, spec, now),
      times?.regions,
    ),
  );
  if (regions.length === 0) return { regions: [] };
  const regionNow = [...getRegionStates(sqlite, monitor.id)]
    .filter(([region]) => isRegion(region))
    .map(([region, s]) => ({
      region,
      name: regionName(region),
      down: s.status === "down",
      since: s.since,
    }));
  return {
    regions,
    // "from Falkenstein" where Europe's times come from its home place or
    // are levelled to its fastest place.
    speedFrom: choiceRegions(choice).flatMap((r) => {
      const from = times?.counted.get(r);
      return [
        from?.speedPlace
          ? locationLabel(from.speedPlace).split(", ")[0]
          : regionName(r),
      ];
    }),
    downFrom:
      state?.status === "down" && state.scope
        ? state.scope.filter(isRegion).map((r) => regionName(r))
        : null,
    regionNow,
  };
}

/**
 * The lines a strip draws, from the locations whose readings count toward
 * response time, and every location with readings in the range, marked by
 * whether it counts: one that does not still checks up and down.
 */
export function locationViews(
  all: LocationLine[],
  choice: string[] | null,
): Pick<MonitorView, "lines" | "checkedFrom"> {
  const withData = all.filter((line) => line.up.some((n) => n > 0));
  return {
    lines: labelledLines(
      withData.filter((line) => countsForLatency(choice, line.location)),
    ),
    checkedFrom: withData
      .map((line) => ({
        label: locationLabel(line.location),
        counted: countsForLatency(choice, line.location),
      }))
      .sort((a, b) => a.label.localeCompare(b.label)),
  };
}

/** The incidents a page's strips name on their bars over a range, cached per tick. */
export function stripIncidents(
  pageId: string,
  range: RangeKey,
  now: number,
): ReturnType<typeof incidentsBetween> {
  const { start, end } = rangeWindow(RANGES[range], now);
  return cached(`strip-incidents\0${pageId}\0${range}`, () =>
    incidentsBetween(getDrizzle(), pageId, start, end),
  );
}

/** The page's deploys inside a range, for the charts. Cached per tick like the rest. */
export function pageDeploys(
  pageId: string,
  range: RangeKey,
  now: number,
): Deploy[] {
  const { start, end } = rangeWindow(RANGES[range], now);
  return cached(`deploys\0${pageId}\0${range}`, () =>
    deploysBetween(getDrizzle(), pageId, start, end),
  );
}

export interface PageIncidents {
  current: IncidentView[];
  past: IncidentView[];
}

/** Open incidents and maintenance, plus the last week of history. */
export function pageIncidents(pageId: string, now: number): PageIncidents {
  const db = getDrizzle();
  return cached(`incidents\0${pageId}`, () => ({
    current: currentIncidents(db, pageId, now),
    past: pastIncidents(db, pageId, now - PAGE_INCIDENT_DAYS * DAY_MS, now),
  }));
}

/**
 * One page of the history: its months with the incidents that started in
 * each, read for those months only and at most HISTORY_LIMIT of them.
 */
export function incidentHistoryPage(
  pageId: string,
  now: number,
  days: number,
  tz: string,
  page: number,
): ReturnType<typeof historyPage> & { more: boolean } {
  const shown = historyPage(historyMonths(now, days, tz), page);
  const since = now - days * DAY_MS;
  const span = monthsSpan(shown.months);
  const rows = cached(`history\0${pageId}\0${days}\0${tz}\0${shown.page}`, () =>
    pastIncidentsStarted(
      getDrizzle(),
      pageId,
      Math.max(span.from, since),
      span.to,
      now,
      HISTORY_LIMIT + 1,
    ),
  );
  return {
    ...shown,
    months: fillMonths(shown.months, rows.slice(0, HISTORY_LIMIT), since, tz),
    more: rows.length > HISTORY_LIMIT,
  };
}

/**
 * One incident or maintenance window of a page, as its own page shows it:
 * anything still open or planned, and anything that ended within the
 * page's history. Another page's incident is not found here.
 */
export function publicIncident(
  pageId: string,
  incidentId: string,
  now: number,
  days: number,
): IncidentView | undefined {
  const view = cached(`incident\0${pageId}\0${incidentId}`, () =>
    incidentView(getDrizzle(), incidentId, pageId, true),
  );
  if (!view) return undefined;
  const over =
    view.kind === "maintenance"
      ? maintenanceOver(view, now)
      : view.resolvedAt !== null;
  const ended = view.resolvedAt ?? view.endsAt ?? view.startedAt;
  if (over && ended <= now - days * DAY_MS) return undefined;
  return view;
}
