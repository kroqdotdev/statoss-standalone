import { type ServerLimits } from "./server-limits";
import { and, asc, eq, ne } from "drizzle-orm";
import type { Db } from "@/db";
import { getDrizzle } from "@/db";
import { monitor, statusPage } from "@/db/schema";
import { liveMonitor } from "./monitor-live";
import { visiblePage } from "./page-visibility";

/**
 * The server's limits are applied in creation order: a team's oldest pages up
 * to the page count are active, on each active page the first monitors by
 * position are checked, and across the team the monitor count is filled page
 * by page in that same order. Anything past that is paused, not deleted, so
 * raising a limit turns it back on.
 */

/**
 * The ids of the pages the limits keep active for a team, in creation order. A
 * project's on-call page is not a status page and takes no room.
 */
export function activePageIds(
  db: Db,
  userId: string,
  limits: ServerLimits,
): Set<string> {
  const ids = db
    .select({ id: statusPage.id })
    .from(statusPage)
    .where(and(eq(statusPage.userId, userId), visiblePage))
    .orderBy(asc(statusPage.createdAt), asc(statusPage.id))
    .all()
    .map((r) => r.id);
  return new Set(ids.slice(0, limits.pages));
}

/**
 * The ids of the monitors the limits keep active on one page. Components run
 * no checks, so they are always active and never take a slot.
 */
export function activeMonitorIds(
  db: Db,
  pageId: string,
  limits: ServerLimits,
): Set<string> {
  const rows = db
    .select({ id: monitor.id, type: monitor.type })
    .from(monitor)
    .where(and(eq(monitor.pageId, pageId), liveMonitor))
    .orderBy(asc(monitor.position), asc(monitor.createdAt), asc(monitor.id))
    .all();
  const checked = rows.filter((r) => r.type !== "component").map((r) => r.id);
  return new Set([
    ...checked.slice(0, limits.monitorsPerPage),
    ...rows.filter((r) => r.type === "component").map((r) => r.id),
  ]);
}

/**
 * Every monitor checked for one team, keyed by page: the active
 * pages in order, each page's first monitors by position, until the
 * team's count is used up. Components are always active on an active
 * page and take no slot.
 */
export function activeMonitorsByUser(
  db: Db,
  userId: string,
  limits: ServerLimits,
): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  let room = limits.monitors;
  const pages = db
    .select({ id: statusPage.id })
    .from(statusPage)
    .where(and(eq(statusPage.userId, userId), visiblePage))
    .orderBy(asc(statusPage.createdAt), asc(statusPage.id))
    .all()
    .map((r) => r.id)
    .slice(0, limits.pages);
  for (const pageId of pages) {
    const rows = db
      .select({ id: monitor.id, type: monitor.type })
      .from(monitor)
      .where(and(eq(monitor.pageId, pageId), liveMonitor))
      .orderBy(asc(monitor.position), asc(monitor.createdAt), asc(monitor.id))
      .all();
    const checked = rows
      .filter((r) => r.type !== "component")
      .map((r) => r.id)
      .slice(0, Math.min(limits.monitorsPerPage, Math.max(0, room)));
    room -= checked.length;
    out.set(
      pageId,
      new Set([
        ...checked,
        ...rows.filter((r) => r.type === "component").map((r) => r.id),
      ]),
    );
  }
  return out;
}

/** Monitors that run checks, across all of a user's pages. */
export function accountMonitorCount(db: Db, userId: string): number {
  return db
    .select({ id: monitor.id })
    .from(monitor)
    .innerJoin(statusPage, eq(statusPage.id, monitor.pageId))
    .where(
      and(
        eq(statusPage.userId, userId),
        ne(monitor.type, "component"),
        liveMonitor,
      ),
    )
    .all().length;
}

export interface PageActivity {
  limits: ServerLimits;
  /** False when the page is past the page limit. */
  pageActive: boolean;
  /** How many of the page's monitors are checked. */
  activeMonitors: number;
  totalMonitors: number;
}

/** Whether a page and its monitors are being checked under the server's limits. */
export function pageActivity(
  page: { id: string; userId: string },
  limits: ServerLimits,
): PageActivity {
  const db = getDrizzle();
  const active = activeMonitorsByUser(db, page.userId, limits).get(page.id);
  const total = db
    .select({ id: monitor.id })
    .from(monitor)
    .where(
      and(
        eq(monitor.pageId, page.id),
        ne(monitor.type, "component"),
        liveMonitor,
      ),
    )
    .all().length;
  const activeMonitors = active
    ? db
        .select({ id: monitor.id, type: monitor.type })
        .from(monitor)
        .where(and(eq(monitor.pageId, page.id), liveMonitor))
        .all()
        .filter((m) => m.type !== "component" && active.has(m.id)).length
    : 0;
  return {
    limits,
    pageActive: active !== undefined,
    activeMonitors,
    totalMonitors: total,
  };
}
