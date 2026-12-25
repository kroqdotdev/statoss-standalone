import { serverLimits } from "./server-limits";
import { and, eq, inArray, isNull, lt, max, sql } from "drizzle-orm";
import type { Db } from "@/db";
import {
  incident,
  incidentUpdate,
  statusPage,
  user,
  type Incident,
} from "@/db/schema";
import { pageDestinations, tickedByPage } from "./alert-destinations";
import type { AlertDestination, AlertEvent } from "./alerts";
import { env } from "./env";
import { activePageIds } from "./limits";
import { pageUrl } from "./pages";

/**
 * The nudge: an open incident whose newest update is an hour old tells the
 * page's owner, through the page's alert destinations, and again each hour
 * it stays open and quiet, for a day at most. A page whose status lags
 * behind the outage is what visitors complain about most. Only incidents a
 * person opened or has posted to: an automatic one is the monitor's, and
 * its alerts already repeat. Email, the chats (Slack, Discord, Teams,
 * Telegram) and the phone pushes (Pushover, ntfy) get it; a pager or a
 * webhook is not a place for a reminder to write.
 */

export const QUIET_MS = 60 * 60_000;

/** Nudges one incident gets at most: a day's worth. */
export const MAX_NUDGES = 24;

const NUDGED: ReadonlySet<AlertDestination["kind"]> = new Set([
  "email",
  "slack",
  "discord",
  "teams",
  "telegram",
  "pushover",
  "ntfy",
]);

export interface QuietIncident {
  incident: Incident;
  /** When its newest update was posted. */
  lastUpdateAt: number;
}

/** Open incidents quiet for an hour, and not nudged within the hour. */
export function quietIncidents(db: Db, now: number): QuietIncident[] {
  const open = db
    .select()
    .from(incident)
    .where(
      and(
        eq(incident.kind, "incident"),
        isNull(incident.resolvedAt),
        eq(incident.auto, false),
        // A nudge asks for an update for subscribers; internal ones have none.
        eq(incident.internal, false),
        lt(incident.nudges, MAX_NUDGES),
      ),
    )
    .all();
  if (open.length === 0) return [];
  const newest = new Map(
    db
      .select({
        id: incidentUpdate.incidentId,
        at: max(incidentUpdate.createdAt),
      })
      .from(incidentUpdate)
      .where(
        inArray(
          incidentUpdate.incidentId,
          open.map((r) => r.id),
        ),
      )
      .groupBy(incidentUpdate.incidentId)
      .all()
      .map((r) => [r.id, r.at ?? 0]),
  );
  const out: QuietIncident[] = [];
  for (const row of open) {
    const lastUpdateAt = newest.get(row.id) ?? row.startedAt;
    const since = Math.max(lastUpdateAt, row.nudgedAt ?? 0);
    if (now - since >= QUIET_MS) out.push({ incident: row, lastUpdateAt });
  }
  return out;
}

/** Marks an incident nudged, so the next nudge waits an hour. */
export function markNudged(db: Db, incidentId: string, at: number): void {
  db.update(incident)
    .set({ nudgedAt: at, nudges: sql`${incident.nudges} + 1` })
    .where(eq(incident.id, incidentId))
    .run();
}

/**
 * Whether a nudge still tells the truth, for a retry: the incident is open
 * and nothing was posted since the update it counted from.
 */
export function nudgeStillTrue(
  db: Db,
  incidentId: string,
  lastUpdateAt: number,
): boolean {
  const row = db
    .select({ resolvedAt: incident.resolvedAt })
    .from(incident)
    .where(eq(incident.id, incidentId))
    .get();
  if (!row || row.resolvedAt !== null) return false;
  const newest = db
    .select({ at: max(incidentUpdate.createdAt) })
    .from(incidentUpdate)
    .where(eq(incidentUpdate.incidentId, incidentId))
    .get()?.at;
  return (newest ?? 0) <= lastUpdateAt;
}

/**
 * The nudges due now, each with where it goes: the page's destinations
 * but pagers, on pages the page limit keeps active with alerts on. Each
 * incident found is marked nudged, whether or not it has anywhere to go.
 */
export function dueNudges(
  db: Db,
  now: number,
): Array<{
  pageId: string;
  destinations: AlertDestination[];
  event: AlertEvent;
}> {
  const quiet = quietIncidents(db, now);
  if (quiet.length === 0) return [];
  const pageIds = [...new Set(quiet.map((q) => q.incident.pageId))];
  const pages = new Map(
    db
      .select({ page: statusPage, ownerEmail: user.email })
      .from(statusPage)
      .innerJoin(user, eq(user.id, statusPage.userId))
      .where(inArray(statusPage.id, pageIds))
      .all()
      .map((r) => [r.page.id, r]),
  );
  const ticked = tickedByPage(db, pageIds);
  const active = new Map<string, Set<string>>();
  const app = env.appUrl.replace(/\/$/, "");
  const out: ReturnType<typeof dueNudges> = [];
  for (const q of quiet) {
    markNudged(db, q.incident.id, now);
    const found = pages.get(q.incident.pageId);
    if (!found) continue;
    const { page, ownerEmail } = found;
    const limits = serverLimits();
    let ids = active.get(page.userId);
    if (!ids) {
      ids = activePageIds(db, page.userId, limits);
      active.set(page.userId, ids);
    }
    if (!ids.has(page.id)) continue;
    const destinations = (
      pageDestinations(page, ownerEmail, ticked.get(page.id) ?? []) ?? []
    ).filter((d) => NUDGED.has(d.kind));
    if (destinations.length === 0) continue;
    out.push({
      pageId: page.id,
      destinations,
      event: {
        kind: "quiet-incident",
        page: page.name,
        monitor: q.incident.title,
        url: "",
        pageUrl: pageUrl(page),
        dashboardUrl: `${app}/app/${page.id}/incidents/${q.incident.id}`,
        incidentId: q.incident.id,
        downSince: q.lastUpdateAt,
        now,
      },
    });
  }
  return out;
}
