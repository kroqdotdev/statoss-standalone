import { and, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import type { Db } from "@/db";
import {
  alert,
  alertLog,
  alertPage,
  alertSource,
  personSetting,
} from "@/db/schema";
import { clockParts, isTimezone } from "./format";
import { firstPageZone, onCallPages, teamPeople } from "./on-call-views";
import { scheduleShifts, teamSchedules } from "./schedules";

/**
 * How on-call weighs on people and where it comes from: for each person,
 * the alerts that paged them, split by when in their own day, and their
 * hours on call; for each source, how many alerts it opened and how long
 * they took to be acknowledged and resolved.
 */

export type HourKind = "working" | "evening" | "sleeping";

/**
 * Working hours are 09:00 to 18:00, Monday to Friday; sleeping hours
 * 23:00 to 07:00 every day; the rest is evening.
 */
export function hourKind(ts: number, zone: string): HourKind {
  const p = clockParts(ts, zone);
  if (p.hours >= 23 || p.hours < 7) return "sleeping";
  if (p.weekday >= 1 && p.weekday <= 5 && p.hours >= 9 && p.hours < 18)
    return "working";
  return "evening";
}

/** The zone a person's hours are read in: their own, else the team's first page's. */
export function personZone(db: Db, userId: string, teamZone: string): string {
  const own = db
    .select({ zone: personSetting.timeZone })
    .from(personSetting)
    .where(eq(personSetting.userId, userId))
    .get()?.zone;
  return own && isTimezone(own) ? own : teamZone;
}

export function setPersonZone(
  db: Db,
  userId: string,
  zone: string,
): string | null {
  if (zone !== "" && !isTimezone(zone)) return "Pick a time zone.";
  const timeZone = zone === "" ? null : zone;
  db.insert(personSetting)
    .values({ userId, timeZone })
    .onConflictDoUpdate({ target: personSetting.userId, set: { timeZone } })
    .run();
  return null;
}

export interface PersonLoad {
  userId: string;
  name: string;
  zone: string;
  /** Alerts that paged them, by when the first page went. */
  pages: Record<HourKind, number>;
  /** Hours on call in the range, over every schedule. */
  onCallHours: number;
}

export interface SourceLoad {
  /** The source's id, or "monitor:<page id>" for a page's checks. */
  key: string;
  name: string;
  page: string;
  alerts: number;
  acknowledged: number;
  ackMedianMs: number | null;
  resolveMedianMs: number | null;
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** The team's pages, an on-call page named "On-call for Shop" (src/lib/on-call-place.ts). */
function teamPages(db: Db, teamId: string) {
  return onCallPages(db, teamId).map((p) => ({ id: p.id, name: p.title }));
}

/** Each of the team's people, with the alerts that paged them and their hours on call. */
export function personLoad(
  db: Db,
  teamId: string,
  from: number,
  to: number,
): PersonLoad[] {
  const pageIds = teamPages(db, teamId).map((p) => p.id);
  const teamZone = firstPageZone(db, teamId);
  const people = teamPeople(db, teamId);
  const out = new Map<string, PersonLoad>(
    people.map((p) => [
      p.userId,
      {
        userId: p.userId,
        name: p.name,
        zone: personZone(db, p.userId, teamZone),
        pages: { working: 0, evening: 0, sleeping: 0 },
        onCallHours: 0,
      },
    ]),
  );
  // One count per alert per person: the first page that went to them.
  const paged =
    pageIds.length === 0
      ? []
      : db
          .select({
            userId: alertPage.userId,
            first: sql<number>`min(${alertPage.sentAt})`,
          })
          .from(alertPage)
          .innerJoin(alert, eq(alert.id, alertPage.alertId))
          .where(
            and(
              inArray(alert.pageId, pageIds),
              gte(alertPage.sentAt, from),
              lt(alertPage.sentAt, to),
            ),
          )
          .groupBy(alertPage.alertId, alertPage.userId)
          .all();
  for (const p of paged) {
    const row = out.get(p.userId);
    if (row) row.pages[hourKind(p.first, row.zone)]++;
  }
  for (const s of teamSchedules(db, teamId))
    for (const shift of scheduleShifts(db, s, from, to)) {
      const row = out.get(shift.userId);
      if (!row) continue;
      const span = Math.min(shift.end, to) - Math.max(shift.start, from);
      if (span > 0) row.onCallHours += span / 3_600_000;
    }
  return [...out.values()].sort(
    (a, b) =>
      b.pages.sleeping - a.pages.sleeping ||
      b.pages.evening + b.pages.working - (a.pages.evening + a.pages.working) ||
      a.name.localeCompare(b.name),
  );
}

/**
 * Each source that opened alerts in the range, and each page's checks:
 * alerts opened (a group counts once), how many were acknowledged, and the
 * middle times to the first acknowledgement or snooze and to resolving.
 */
export function sourceLoad(
  db: Db,
  teamId: string,
  from: number,
  to: number,
): SourceLoad[] {
  const pages = teamPages(db, teamId);
  if (pages.length === 0) return [];
  const pageNames = new Map(pages.map((p) => [p.id, p.name]));
  const pageIds = pages.map((p) => p.id);
  // The first acknowledgement or snooze of each of the team's alerts in
  // the range, not of everyone's.
  const firstAck = db
    .select({
      alertId: alertLog.alertId,
      at: sql<number>`min(${alertLog.at})`.as("at"),
    })
    .from(alertLog)
    .innerJoin(alert, eq(alert.id, alertLog.alertId))
    .where(
      and(
        inArray(alert.pageId, pageIds),
        gte(alert.createdAt, from),
        lt(alert.createdAt, to),
        inArray(alertLog.kind, ["acknowledged", "snoozed"]),
      ),
    )
    .groupBy(alertLog.alertId)
    .as("first_ack");
  const rows = db
    .select({
      sourceId: alert.sourceId,
      via: alert.via,
      pageId: alert.pageId,
      createdAt: alert.createdAt,
      resolvedAt: alert.resolvedAt,
      ackAt: firstAck.at,
      sourceName: alertSource.name,
    })
    .from(alert)
    .leftJoin(firstAck, eq(firstAck.alertId, alert.id))
    .leftJoin(alertSource, eq(alertSource.id, alert.sourceId))
    .where(
      and(
        inArray(alert.pageId, pageIds),
        gte(alert.createdAt, from),
        lt(alert.createdAt, to),
        isNull(alert.groupedInto),
      ),
    )
    .all();
  const groups = new Map<
    string,
    {
      name: string;
      page: string;
      acks: number[];
      resolves: number[];
      n: number;
    }
  >();
  for (const r of rows) {
    const key = r.sourceId ?? `monitor:${r.pageId}`;
    const g = groups.get(key) ?? {
      name:
        r.sourceName ??
        (r.via === "monitor" ? "The page's checks" : "A removed source"),
      page: pageNames.get(r.pageId) ?? "",
      acks: [],
      resolves: [],
      n: 0,
    };
    g.n++;
    if (r.ackAt !== null) g.acks.push(r.ackAt - r.createdAt);
    if (r.resolvedAt !== null) g.resolves.push(r.resolvedAt - r.createdAt);
    groups.set(key, g);
  }
  return [...groups.entries()]
    .map(([key, g]) => ({
      key,
      name: g.name,
      page: g.page,
      alerts: g.n,
      acknowledged: g.acks.length,
      ackMedianMs: median(g.acks),
      resolveMedianMs: median(g.resolves),
    }))
    .sort((a, b) => b.alerts - a.alerts || a.name.localeCompare(b.name));
}
