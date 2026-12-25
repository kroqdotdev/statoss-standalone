import { and, eq, gt, isNull } from "drizzle-orm";
import type { Db } from "@/db";
import {
  incident,
  incidentMonitor,
  incidentUpdate,
  maintenanceSeries,
  type Incident,
  type IncidentUpdate,
  type MaintenanceSeries,
  type Provisioned,
  type StatusPage,
} from "@/db/schema";
import { clockParts } from "../format";
import { notifySubscribers } from "../incident-ops";
import { DEFAULT_NOTICE, SERIES_AHEAD_MS, stopSeries } from "../maintenance";
import { startsBetween } from "../repeats";
import type { Apply, AppliedPage } from "./apply";
import { dropMark, marksOf, saveMark } from "./marks";
import type { FileMaintenance } from "./schema";

/**
 * The maintenance windows of config.yaml, as the maintenance rows the
 * dashboard also makes. A window keeps the id the standalone releases gave
 * it, which its page's address and the feeds are made of. One with `repeat`
 * becomes a repeating entry; the scheduler plans its windows from there.
 *
 * A window that has left the file is deleted when it had not started, ended
 * when it was on, and kept as history when it was over.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** How far back the repeats of a window are written, as the old page had them. */
const REPEATS_BACK_MS = 400 * DAY_MS;

/**
 * "maintenance-2026-09-20-0100-database-upgrade": from when it starts and
 * what it is called, so it stays the same when the list around it changes.
 */
export function maintenanceId(title: string, start: number): string {
  const stamp = new Date(start)
    .toISOString()
    .slice(0, 16)
    .replace("T", "-")
    .replace(":", "");
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return `maintenance-${stamp}${slug ? `-${slug}` : ""}`;
}

/** An incident's id, or with the page's address added when another page has it. */
export function freeId(db: Db, page: StatusPage, id: string): string {
  const held = db
    .select({ pageId: incident.pageId })
    .from(incident)
    .where(eq(incident.id, id))
    .get();
  return !held || held.pageId === page.id ? id : `${id}-${page.slug}`;
}

export function incidentRow(db: Db, id: string): Incident | undefined {
  return db.select().from(incident).where(eq(incident.id, id)).get();
}

interface WindowTimes {
  title: string;
  start: number;
  end: number;
  notice: string;
  monitorIds: string[];
}

export function applyMaintenance(ctx: Apply, page: AppliedPage): void {
  const prefix = `${page.page.id}/`;
  const marks = new Map(
    [...marksOf(ctx.db, "maintenance")].filter(([k]) => k.startsWith(prefix)),
  );
  const keyOf = (w: FileMaintenance) =>
    `${prefix}${maintenanceId(w.title, w.start)}`;
  const windows = page.entry.maintenance;
  const keys = new Set(windows.map(keyOf));
  // A window whose title was corrected is the one left over with its start.
  const spare = [...marks.values()].filter((m) => !keys.has(m.key));
  const matched = windows.map((w) => {
    const mark = marks.get(keyOf(w));
    if (mark) return mark;
    const at = spare.findIndex((m) => m.detail.start === w.start);
    return at < 0 ? undefined : spare.splice(at, 1)[0];
  });
  for (const mark of spare) removeWindow(ctx, mark);
  windows.forEach((w, i) => {
    const mark = matched[i];
    const key = keyOf(w);
    if (mark && mark.key !== key) dropMark(ctx.db, "maintenance", mark.key);
    const times: WindowTimes = {
      title: w.title,
      start: w.start,
      end: w.end,
      notice: w.notes?.trim() || DEFAULT_NOTICE,
      monitorIds: (w.monitors ?? []).flatMap(
        (name) => page.monitorIds.get(name) ?? [],
      ),
    };
    if (w.repeat) applySeries(ctx, page.page, w, times, key, mark);
    else applyWindow(ctx, page.page, times, key, mark);
  });
}

/** The parts of a window that make it another one when they change. */
function signature(times: WindowTimes, w?: FileMaintenance): string {
  return JSON.stringify([
    times.title,
    times.start,
    times.end,
    times.notice,
    times.monitorIds,
    w?.repeat ?? null,
    w?.until ?? null,
  ]);
}

function applyWindow(
  ctx: Apply,
  page: StatusPage,
  times: WindowTimes,
  key: string,
  mark: Provisioned | undefined,
): void {
  const { db, now } = ctx;
  if (mark?.detail.series) removeWindow(ctx, mark);
  const sign = signature(times);
  const detail = { start: times.start, sign };
  const row =
    mark && !mark.detail.series ? incidentRow(db, mark.itemId) : undefined;
  if (row) {
    if (mark?.detail.sign !== sign) rewriteWindow(ctx, row, times);
    return saveMark(db, "maintenance", key, row.id, detail, now);
  }
  // Deleted in the dashboard: it stays deleted until the file changes it.
  if (mark && !mark.detail.series && mark.detail.sign === sign) return;
  const id = insertWindow(ctx, page, times, null);
  saveMark(db, "maintenance", key, id, detail, now);
}

/** Writes a window as it stands now: planned, or over with its last word. */
function insertWindow(
  ctx: Apply,
  page: StatusPage,
  times: WindowTimes,
  seriesId: string | null,
): string {
  const { db, now } = ctx;
  const id = freeId(db, page, maintenanceId(times.title, times.start));
  if (incidentRow(db, id)) return id;
  const over = times.end <= now;
  db.insert(incident)
    .values({
      id,
      pageId: page.id,
      kind: "maintenance",
      title: times.title,
      status: over ? "completed" : "scheduled",
      impact: "none",
      startedAt: times.start,
      endsAt: times.end,
      resolvedAt: over ? times.end : null,
      seriesId,
      seriesAt: seriesId ? times.start : null,
      createdAt: new Date(Math.min(now, times.start)),
      updatedAt: new Date(now),
    })
    .run();
  linkMonitors(db, id, times.monitorIds);
  const update: IncidentUpdate = {
    id: `${id}-notice`,
    incidentId: id,
    status: "scheduled",
    body: times.notice,
    createdAt: Math.min(now, times.start),
    authorId: null,
  };
  db.insert(incidentUpdate).values(update).run();
  if (over)
    db.insert(incidentUpdate)
      .values({
        id: `${id}-completed`,
        incidentId: id,
        status: "completed",
        body: "Maintenance completed.",
        createdAt: times.end,
      })
      .run();
  if (times.start > now)
    ctx.later(() => {
      const row = incidentRow(db, id);
      if (row) notifySubscribers(db, page, row, update);
    });
  return id;
}

/** Brings a window up to date with the file, with its ended state kept unless its end moved ahead. */
function rewriteWindow(ctx: Apply, row: Incident, times: WindowTimes): void {
  const { db, now } = ctx;
  const again =
    row.resolvedAt !== null && times.end > now && times.end !== row.endsAt;
  db.update(incident)
    .set({
      title: times.title,
      startedAt: times.start,
      endsAt: times.end,
      ...(again ? { resolvedAt: null, status: "scheduled" } : {}),
      updatedAt: new Date(now),
    })
    .where(eq(incident.id, row.id))
    .run();
  db.delete(incidentMonitor)
    .where(eq(incidentMonitor.incidentId, row.id))
    .run();
  linkMonitors(db, row.id, times.monitorIds);
  db.update(incidentUpdate)
    .set({ body: times.notice })
    .where(eq(incidentUpdate.id, `${row.id}-notice`))
    .run();
}

function linkMonitors(db: Db, incidentId: string, monitorIds: string[]): void {
  for (const monitorId of new Set(monitorIds))
    db.insert(incidentMonitor).values({ incidentId, monitorId }).run();
}

// ---------------------------------------------------------------------------
// Windows that repeat

/** The day a moment falls on in a zone, like 2027-03-31. */
function localDate(ts: number, zone: string): string {
  const p = clockParts(ts, zone);
  return new Date(Date.UTC(p.year, p.month, p.day)).toISOString().slice(0, 10);
}

/** Whether a start is past the last day the file lets the window repeat on. */
function pastUntil(start: number, until: unknown, zone: string): boolean {
  return typeof until === "string" && localDate(start, zone) > until;
}

function applySeries(
  ctx: Apply,
  page: StatusPage,
  w: FileMaintenance,
  times: WindowTimes,
  key: string,
  mark: Provisioned | undefined,
): void {
  const { db, now } = ctx;
  if (!w.repeat) return;
  const sign = signature(times, w) + page.timezone;
  const held = mark?.detail.series ? seriesRow(db, mark.itemId) : undefined;
  if (mark && !held && !mark.detail.series) removeWindow(ctx, mark);
  const same = held !== undefined && mark?.detail.sign === sign;
  const id = held?.id ?? freeSeriesId(db, page, `series-${key.split("/")[1]}`);
  const columns = {
    cadence: w.repeat,
    zone: page.timezone,
    firstStartsAt: times.start,
    durationMs: times.end - times.start,
    title: times.title,
    body: times.notice,
    monitorIds: JSON.stringify(times.monitorIds),
  };
  if (!held)
    db.insert(maintenanceSeries)
      .values({
        id,
        pageId: page.id,
        ...columns,
        madeThrough: Math.max(times.start - 1, now - REPEATS_BACK_MS),
        createdAt: new Date(now),
      })
      .run();
  else if (!same) {
    // Changed in the file: what was planned from the old words goes, and is
    // planned again from the new ones.
    forgetPlanned(ctx, id);
    db.update(maintenanceSeries)
      .set({
        ...columns,
        stoppedAt: null,
        madeThrough: Math.max(times.start - 1, now),
      })
      .where(eq(maintenanceSeries.id, id))
      .run();
  }
  saveMark(
    db,
    "maintenance",
    key,
    id,
    { start: times.start, sign, series: true, until: w.until ?? null },
    now,
  );
  // The window as written is always there, however long ago it was.
  if (!held && times.start <= now - REPEATS_BACK_MS)
    insertWindow(ctx, page, times, id);
  const series = seriesRow(db, id);
  if (series && series.stoppedAt === null)
    planAhead(ctx, page, series, times, w.until);
}

/** Writes the windows from the last planned one to a week ahead. */
function planAhead(
  ctx: Apply,
  page: StatusPage,
  series: MaintenanceSeries,
  times: WindowTimes,
  until: string | undefined,
): void {
  const { db, now } = ctx;
  const starts = startsBetween(
    series,
    series.madeThrough,
    now + SERIES_AHEAD_MS,
    100,
  ).filter((start) => !pastUntil(start, until, series.zone));
  for (const start of starts)
    insertWindow(
      ctx,
      page,
      { ...times, start, end: start + series.durationMs },
      series.id,
    );
  if (starts.length > 0)
    db.update(maintenanceSeries)
      .set({ madeThrough: starts[starts.length - 1] })
      .where(eq(maintenanceSeries.id, series.id))
      .run();
  endSeriesPastUntil(db, series.id, until, now);
}

function endSeriesPastUntil(
  db: Db,
  id: string,
  until: unknown,
  now: number,
): void {
  const series = seriesRow(db, id);
  if (!series || series.stoppedAt !== null) return;
  const [next] = startsBetween(
    series,
    series.madeThrough,
    series.madeThrough + 70 * DAY_MS,
    1,
  );
  if (next !== undefined && pastUntil(next, until, series.zone))
    stopSeries(db, id, now);
}

/**
 * Stops the repeating windows whose `until` comes before their next start.
 * The scheduler plans a week ahead and does not know of `until`, so this
 * runs well within every week.
 */
export function endFinishedSeries(db: Db, now: number): void {
  for (const mark of marksOf(db, "maintenance").values())
    if (mark.detail.series)
      endSeriesPastUntil(db, mark.itemId, mark.detail.until, now);
}

function seriesRow(db: Db, id: string): MaintenanceSeries | undefined {
  return db
    .select()
    .from(maintenanceSeries)
    .where(eq(maintenanceSeries.id, id))
    .get();
}

function freeSeriesId(db: Db, page: StatusPage, id: string): string {
  const held = seriesRow(db, id);
  return held ? `${id}-${page.slug}` : id;
}

/** Deletes the windows planned from a repeating entry that have not started. */
function forgetPlanned(ctx: Apply, seriesId: string): void {
  ctx.db
    .delete(incident)
    .where(
      and(
        eq(incident.seriesId, seriesId),
        isNull(incident.resolvedAt),
        gt(incident.startedAt, ctx.now),
      ),
    )
    .run();
}

/** The windows of a page that has left the file go as if each had. */
export function removePageMaintenance(ctx: Apply, pageId: string): void {
  for (const [key, mark] of marksOf(ctx.db, "maintenance"))
    if (key.startsWith(`${pageId}/`)) removeWindow(ctx, mark);
}

function removeWindow(ctx: Apply, mark: Provisioned): void {
  const { db, now } = ctx;
  dropMark(db, "maintenance", mark.key);
  if (mark.detail.series) {
    forgetPlanned(ctx, mark.itemId);
    for (const row of db
      .select()
      .from(incident)
      .where(
        and(eq(incident.seriesId, mark.itemId), isNull(incident.resolvedAt)),
      )
      .all())
      endNow(ctx, row);
    db.delete(maintenanceSeries)
      .where(eq(maintenanceSeries.id, mark.itemId))
      .run();
    return;
  }
  const row = incidentRow(db, mark.itemId);
  if (!row || row.resolvedAt !== null) return;
  if (row.startedAt > now)
    db.delete(incident).where(eq(incident.id, row.id)).run();
  else endNow(ctx, row);
}

/** Ends a window that is on; past its end it was already over. */
function endNow(ctx: Apply, row: Incident): void {
  const at = Math.min(ctx.now, row.endsAt ?? ctx.now);
  ctx.db
    .insert(incidentUpdate)
    .values({
      id: `${row.id}-completed`,
      incidentId: row.id,
      status: "completed",
      body: "Maintenance completed.",
      createdAt: at,
    })
    .onConflictDoNothing()
    .run();
  ctx.db
    .update(incident)
    .set({
      resolvedAt: at,
      endsAt: at,
      status: "completed",
      updatedAt: new Date(ctx.now),
    })
    .where(eq(incident.id, row.id))
    .run();
}
