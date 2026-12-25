import { serverLimits } from "./server-limits";
import { and, asc, count, eq } from "drizzle-orm";
import { notFound } from "next/navigation";
import { getDrizzle, getSqlite } from "@/db";
import {
  monitor,
  statusPage,
  type Monitor,
  type StatusPage,
} from "@/db/schema";
import { getState, latestCheck, type LatestCheck } from "./checks";
import {
  bucketSeries,
  windowSummary,
  type Bucket,
  type WindowSummary,
} from "./queries";
import { RANGES } from "./ranges";
import { currentIncidents, openImpacts } from "./incidents";
import {
  ownOf,
  pageOverall,
  regionalOnly,
  type MonitorStatus,
  type Overall,
} from "./state";
import { activePageIds } from "./limits";
import { requireTeam } from "./session";
import type { Team } from "./teams";
import { followsVendor } from "./vendors";
import { LATENCY_TYPES } from "./monitor-types";
import { regionalScope } from "./public-feeds";
import {
  dayFigures,
  dayRegionMedians,
  dayTimes,
  withFigures,
  withTimes,
} from "./status-data";
import type { Region } from "./regions";
import type { Session } from "./auth";
import { locationLabel } from "./locations";
import { visiblePage } from "./page-visibility";
import { liveMonitor } from "./monitor-live";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface MonitorGlance {
  monitor: Monitor;
  status: MonitorStatus;
  since: number | null;
  /** While down from some regions only: those, by name. */
  downFrom: string[] | null;
  latest: LatestCheck | undefined;
  /**
   * The town the latest reading came from. The places take turns, so the
   * latest is often one the page counts for up and down only, far from
   * the site.
   */
  latestFrom: string | null;
  buckets: Bucket[];
  last24h: WindowSummary;
  /** Each region's median over the day, as read: for picking thresholds. */
  regionMedians: Partial<Record<Region, number>>;
}

/**
 * A monitor's card: its state and its day, with response times as its
 * page's strip gives them (the median, each region levelled).
 */
export function monitorGlance(
  m: Monitor,
  now: number,
  /** The page's choice of locations for response times; null is its default. */
  pageLatencyLocations: string[] | null,
): MonitorGlance {
  const sqlite = getSqlite();
  const state = getState(sqlite, m.id);
  const timed = LATENCY_TYPES.has(m.type);
  const latest = latestCheck(sqlite, m.id);
  return {
    monitor: m,
    status: state?.status ?? "unknown",
    since: state?.since ?? null,
    downFrom: regionalScope(state),
    latest,
    latestFrom: latest?.readingLocation
      ? locationLabel(latest.readingLocation).split(",")[0]
      : null,
    buckets: withTimes(
      bucketSeries(sqlite, m.id, RANGES["24h"], now),
      timed ? dayTimes(m, pageLatencyLocations, now) : null,
    ),
    last24h: withFigures(
      windowSummary(sqlite, m.id, now - DAY_MS, now + 1),
      timed ? dayFigures(m, pageLatencyLocations, now) : null,
    ),
    regionMedians: timed ? dayRegionMedians(m.id, now) : {},
  };
}

export interface PageSummary {
  page: StatusPage;
  monitors: MonitorGlance[];
  overall: Overall;
  /** True when the page is past the server's page limit. */
  paused: boolean;
}

export function pageMonitors(pageId: string): Monitor[] {
  return getDrizzle()
    .select()
    .from(monitor)
    .where(and(eq(monitor.pageId, pageId), liveMonitor))
    .orderBy(asc(monitor.position), asc(monitor.createdAt))
    .all();
}

export function pageSummary(
  page: StatusPage,
  now: number,
  paused = false,
): PageSummary {
  const monitors = pageMonitors(page.id).map((m) =>
    monitorGlance(m, now, page.latencyLocations),
  );
  return {
    page,
    monitors,
    paused,
    overall: overallOf(page, monitors, now),
  };
}

/** The page's status from its monitors' states and its open incidents. */
function overallOf(
  page: StatusPage,
  monitors: Array<{
    monitor: Monitor;
    status: MonitorStatus;
    downFrom?: string[] | null;
  }>,
  now: number,
): Overall {
  // A vendor's trouble is shown on its card, not counted as the page's own.
  const own = ownOf(
    monitors,
    (m) => followsVendor(m.monitor),
    page.vendorsCount,
  );
  return pageOverall(
    own.map((m) => m.status),
    openImpacts(currentIncidents(getDrizzle(), page.id, now)),
    regionalOnly(own),
  );
}

/**
 * The page's status for the chip above its tabs: the same answer as
 * pageSummary's, from the stored states alone, without reading a day of
 * checks for every monitor on every dashboard request.
 */
export function pageStatusNow(
  page: StatusPage,
  now: number,
): { overall: Overall; monitorCount: number; checkedCount: number } {
  const sqlite = getSqlite();
  const monitors = pageMonitors(page.id).map((m) => {
    const state = getState(sqlite, m.id);
    return {
      monitor: m,
      status: state?.status ?? ("unknown" as MonitorStatus),
      downFrom: regionalScope(state),
    };
  });
  return {
    overall: overallOf(page, monitors, now),
    monitorCount: monitors.length,
    // The count beside the Monitors tab: components take no checks.
    checkedCount: monitors.filter((m) => m.monitor.type !== "component").length,
  };
}

export function listOwnedPages(userId: string, now: number): PageSummary[] {
  const db = getDrizzle();
  const active = activePageIds(db, userId, serverLimits());
  return db
    .select()
    .from(statusPage)
    .where(and(eq(statusPage.userId, userId), visiblePage))
    .orderBy(asc(statusPage.createdAt), asc(statusPage.id))
    .all()
    .map((page) => pageSummary(page, now, !active.has(page.id)));
}

export function countOwnedPages(userId: string): number {
  return (
    getDrizzle()
      .select({ n: count() })
      .from(statusPage)
      .where(and(eq(statusPage.userId, userId), visiblePage))
      .get()?.n ?? 0
  );
}

/**
 * A page of the team the signed-in person works in, or a 404. Every
 * dashboard page under /app/[pageId] starts here. A project's on-call page
 * is found only for on-call's own screens (onCall), never as a status page.
 */
export async function ownedPage(
  pageId: string,
  onCall = false,
): Promise<{ session: Session; team: Team; page: StatusPage }> {
  const { session, team } = await requireTeam();
  const page = getDrizzle()
    .select()
    .from(statusPage)
    .where(
      and(
        eq(statusPage.id, pageId),
        eq(statusPage.userId, team.id),
        onCall ? undefined : visiblePage,
      ),
    )
    .get();
  if (!page) notFound();
  return { session, team, page };
}
