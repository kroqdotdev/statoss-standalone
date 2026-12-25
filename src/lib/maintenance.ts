import { and, eq, gt, inArray, isNull, lte } from "drizzle-orm";
import type { Db } from "@/db";
import {
  incident,
  incidentMonitor,
  maintenanceSeries,
  monitor,
  statusPage,
  type Incident,
  type incidentUpdate,
  type MaintenanceSeries,
} from "@/db/schema";
import type { ReminderLead } from "./emails/subscriber";
import { newId } from "./ids";
import { addUpdate } from "./incidents";
import { pageUrl } from "./pages";
import { startsBetween } from "./repeats";
import { liveMonitor } from "./monitor-live";

/**
 * What the scheduler does for maintenance windows on its own: the
 * windows a repeating entry plans a week ahead, the reminders a day and
 * an hour before one starts, as its owner chose, and the close when its
 * end passes. Kept apart
 * from incidents.ts because these open the database, which the incident forms in the browser must
 * never import.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** How far ahead of the start each reminder goes. */
const LEADS: Record<ReminderLead, number> = { day: DAY_MS, hour: HOUR_MS };

/**
 * How late a reminder may still go and say what it says: "starts in 24
 * hours" an hour late, "starts in an hour" a quarter of an hour late.
 * Past that (a box that was down, a window moved closer, a box ticked
 * late) it is marked sent without a mail rather than tell the wrong time.
 */
const SLACK: Record<ReminderLead, number> = {
  day: HOUR_MS,
  hour: 15 * MINUTE_MS,
};

/** A page as the subscriber mails need it, with whether it takes subscribers. */
export interface MaintenancePage {
  id: string;
  name: string;
  url: string;
}

function pagesById(
  db: Db,
  ids: string[],
): Map<string, { page: MaintenancePage; subscribersEnabled: boolean }> {
  const out = new Map<
    string,
    { page: MaintenancePage; subscribersEnabled: boolean }
  >();
  if (ids.length === 0) return out;
  for (const row of db
    .select()
    .from(statusPage)
    .where(inArray(statusPage.id, ids))
    .all()) {
    out.set(row.id, {
      page: { id: row.id, name: row.name, url: pageUrl(row) },
      subscribersEnabled: true,
    });
  }
  return out;
}

/**
 * Reminders due: a window that starts within its reminder's lead (a day,
 * an hour), asked for, and not yet sent. One that would go later than its
 * words allow, a window planned less than an hour before a reminder would
 * go (the notice that scheduled it is recent enough), and a quiet window
 * are marked sent without a mail.
 */
export function dueMaintenanceReminders(
  db: Db,
  now: number,
): Array<{
  incident: Incident;
  lead: ReminderLead;
  page: MaintenancePage;
  subscribersEnabled: boolean;
}> {
  const rows = db
    .select()
    .from(incident)
    .where(
      and(
        eq(incident.kind, "maintenance"),
        isNull(incident.resolvedAt),
        gt(incident.startedAt, now),
        lte(incident.startedAt, now + DAY_MS),
      ),
    )
    .all();
  const pages = pagesById(
    db,
    rows.map((r) => r.pageId),
  );
  const out: ReturnType<typeof dueMaintenanceReminders> = [];
  for (const row of rows) {
    const target = pages.get(row.pageId);
    if (!target) continue;
    const plannedAhead = row.startedAt - row.createdAt.getTime();
    const left = row.startedAt - now;
    const due: ReminderLead[] = [];
    if (row.remindHour && row.remindedAt === null && left <= HOUR_MS)
      due.push("hour");
    if (row.remindDay && row.remindedDayAt === null && left <= DAY_MS)
      due.push("day");
    for (const lead of due)
      out.push({
        incident: row,
        lead,
        page: target.page,
        subscribersEnabled:
          target.subscribersEnabled &&
          !row.quiet &&
          plannedAhead > LEADS[lead] + HOUR_MS &&
          left > LEADS[lead] - SLACK[lead],
      });
  }
  return out;
}

/** Records that a reminder went; null takes the mark back after a failed send. */
export function markReminded(
  db: Db,
  incidentId: string,
  at: number | null,
  lead: ReminderLead = "hour",
): void {
  const column = lead === "day" ? incident.remindedDayAt : incident.remindedAt;
  db.update(incident)
    .set(lead === "day" ? { remindedDayAt: at } : { remindedAt: at })
    .where(
      at === null
        ? eq(incident.id, incidentId)
        : and(eq(incident.id, incidentId), isNull(column)),
    )
    .run();
}

/**
 * Closes maintenance windows whose planned end has passed, with a final
 * update, so the page's list and the subscribers hear that it is over.
 */
export function completeDueMaintenance(
  db: Db,
  now: number,
): Array<{
  incident: Incident;
  update: typeof incidentUpdate.$inferSelect;
  page: MaintenancePage;
  subscribersEnabled: boolean;
}> {
  const rows = db
    .select()
    .from(incident)
    .where(
      and(
        eq(incident.kind, "maintenance"),
        isNull(incident.resolvedAt),
        lte(incident.endsAt, now),
      ),
    )
    .all();
  const pages = pagesById(
    db,
    rows.map((r) => r.pageId),
  );
  const out: ReturnType<typeof completeDueMaintenance> = [];
  for (const row of rows) {
    const endedAt = row.endsAt ?? now;
    const update = addUpdate(
      db,
      row.id,
      "completed",
      "Maintenance completed.",
      endedAt,
    );
    db.update(incident)
      .set({
        resolvedAt: endedAt,
        status: "completed",
        updatedAt: new Date(now),
      })
      .where(eq(incident.id, row.id))
      .run();
    const fresh = db
      .select()
      .from(incident)
      .where(eq(incident.id, row.id))
      .get();
    const target = pages.get(row.pageId);
    if (!fresh || !target) continue;
    out.push({
      incident: fresh,
      update,
      page: target.page,
      subscribersEnabled: target.subscribersEnabled,
    });
  }
  return out;
}

/** How far ahead a repeating entry plans its windows. */
export const SERIES_AHEAD_MS = 7 * DAY_MS;
/** Repeating entries a page may have running at once. */
export const MAX_SERIES = 20;

export const DEFAULT_NOTICE =
  "Planned maintenance. Checks are not counted while it runs.";

/** The ids of `wanted` that are monitors on the page. */
function onPage(db: Db, pageId: string, wanted: string[]): string[] {
  if (wanted.length === 0) return [];
  const set = new Set(wanted);
  return db
    .select({ id: monitor.id })
    .from(monitor)
    .where(and(eq(monitor.pageId, pageId), liveMonitor))
    .all()
    .map((m) => m.id)
    .filter((id) => set.has(id));
}

/**
 * Writes one maintenance window and its notice, as planned by hand or by
 * a repeating entry. Nothing is mailed here.
 */
export function insertWindow(
  db: Db,
  input: {
    pageId: string;
    title: string;
    startsAt: number;
    endsAt: number;
    notice: string;
    monitorIds: string[];
    quiet: boolean;
    remind: { day: boolean; hour: boolean };
    series?: { id: string; at: number };
    authorId?: string | null;
  },
  now: number,
): { incident: Incident; update: typeof incidentUpdate.$inferSelect } {
  const id = newId();
  db.insert(incident)
    .values({
      id,
      pageId: input.pageId,
      kind: "maintenance",
      title: input.title,
      status: "scheduled",
      impact: "none",
      startedAt: input.startsAt,
      endsAt: input.endsAt,
      quiet: input.quiet,
      remindDay: input.remind.day,
      remindHour: input.remind.hour,
      seriesId: input.series?.id ?? null,
      seriesAt: input.series?.at ?? null,
      createdAt: new Date(now),
      updatedAt: new Date(now),
    })
    .run();
  for (const monitorId of onPage(db, input.pageId, input.monitorIds))
    db.insert(incidentMonitor).values({ incidentId: id, monitorId }).run();
  const update = addUpdate(
    db,
    id,
    "scheduled",
    input.notice.trim() || DEFAULT_NOTICE,
    now,
    input.authorId ?? null,
  );
  const row = db.select().from(incident).where(eq(incident.id, id)).get();
  if (!row) throw new Error("maintenance vanished");
  return { incident: row, update };
}

/** A repeating entry's monitors, as stored. */
export function seriesMonitorIds(series: MaintenanceSeries): string[] {
  try {
    const parsed = JSON.parse(series.monitorIds ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

/**
 * Plans the windows repeating entries have coming up within the week.
 * One whose end passed while the box was down is skipped, not written as
 * history. The notice goes to subscribers only for a window still ahead.
 */
export function planDueWindows(
  db: Db,
  now: number,
): Array<{
  incident: Incident;
  update: typeof incidentUpdate.$inferSelect;
  page: MaintenancePage;
  subscribersEnabled: boolean;
}> {
  const running = db
    .select()
    .from(maintenanceSeries)
    .where(isNull(maintenanceSeries.stoppedAt))
    .all();
  if (running.length === 0) return [];
  const pages = pagesById(
    db,
    running.map((s) => s.pageId),
  );
  const out: ReturnType<typeof planDueWindows> = [];
  for (const series of running) {
    const target = pages.get(series.pageId);
    if (!target) continue;
    // Windows that ended while nothing was planned are not looked at.
    const starts = startsBetween(
      series,
      Math.max(series.madeThrough, now - series.durationMs),
      now + SERIES_AHEAD_MS,
      10,
    );
    if (starts.length === 0) continue;
    // An entry for some monitors, none of them on the page now (archived
    // or removed): a window with none would cover the whole page, so it
    // plans none, and moves on past these starts.
    const named = seriesMonitorIds(series);
    const none =
      named.length > 0 && onPage(db, series.pageId, named).length === 0;
    // One transaction: the windows and how far the entry has planned go
    // in together, so a crash between them cannot plan a window twice.
    db.transaction(() => {
      for (const start of none ? [] : starts) {
        const end = start + series.durationMs;
        if (end <= now) continue;
        const made = insertWindow(
          db,
          {
            pageId: series.pageId,
            title: series.title,
            startsAt: start,
            endsAt: end,
            notice: series.body,
            monitorIds: seriesMonitorIds(series),
            quiet: series.quiet,
            remind: { day: series.remindDay, hour: series.remindHour },
            series: { id: series.id, at: start },
          },
          now,
        );
        out.push({
          ...made,
          page: target.page,
          subscribersEnabled:
            target.subscribersEnabled && !series.quiet && start > now,
        });
      }
      db.update(maintenanceSeries)
        .set({ madeThrough: starts[starts.length - 1] })
        .where(eq(maintenanceSeries.id, series.id))
        .run();
    });
  }
  return out;
}

/** Stops a repeating entry: no more windows are planned from it. */
export function stopSeries(db: Db, seriesId: string, now: number): boolean {
  return (
    db
      .update(maintenanceSeries)
      .set({ stoppedAt: now })
      .where(
        and(
          eq(maintenanceSeries.id, seriesId),
          isNull(maintenanceSeries.stoppedAt),
        ),
      )
      .run().changes > 0
  );
}

/** A page's repeating entries still running, oldest first. */
export function runningSeries(db: Db, pageId: string): MaintenanceSeries[] {
  return db
    .select()
    .from(maintenanceSeries)
    .where(
      and(
        eq(maintenanceSeries.pageId, pageId),
        isNull(maintenanceSeries.stoppedAt),
      ),
    )
    .orderBy(maintenanceSeries.createdAt)
    .all();
}
