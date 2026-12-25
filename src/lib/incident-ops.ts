import { and, eq } from "drizzle-orm";
import { formatDuration, isTimezone } from "./format";
import { getDrizzle, type Db } from "@/db";
import {
  incident,
  incidentMonitor,
  monitor,
  statusPage,
  type Incident,
  type IncidentUpdate,
  type StatusPage,
} from "@/db/schema";
import { visiblePage } from "./page-visibility";
import { bumpDataVersion } from "./data-version";
import { incidentMessage } from "./emails/subscriber";
import {
  addUpdate,
  incidentMonitorIds,
  type IncidentStatus,
  isImpact,
  isIncidentStatus,
  latestUpdate,
  worstImpact,
} from "./incidents";
import { incidentUpdate, maintenanceSeries } from "@/db/schema";
import { newId } from "./ids";
import {
  insertWindow,
  MAX_SERIES,
  runningSeries,
  stopSeries,
} from "./maintenance";
import { FIRST_START_RANGE_MS, isCadence, longestWindow } from "./repeats";
import { pageUrl } from "./pages";
import type { IncidentImpact } from "./state";
import { mailSubscribers } from "./subscribers";
import { liveMonitor } from "./monitor-live";

/**
 * What the dashboard and the API do to incidents: open, schedule, post,
 * end, edit, delete. Both go through here so the page's subscribers hear
 * the same things whichever door was used. Server only: the settings lookup
 * behind the subscriber mail opens the database.
 */

export const MAX_MAINTENANCE_MS = 7 * 24 * 60 * 60 * 1000;

export type IncidentError = { error: string };

/** Keeps only the ids that are monitors on this page. */
export function pageMonitorIds(
  db: Db,
  pageId: string,
  wanted: Iterable<string>,
): string[] {
  const set = new Set(wanted);
  if (set.size === 0) return [];
  return db
    .select({ id: monitor.id })
    .from(monitor)
    .where(and(eq(monitor.pageId, pageId), liveMonitor))
    .all()
    .map((m) => m.id)
    .filter((id) => set.has(id));
}

/**
 * Mails the page's subscribers about an update, on plans that have them.
 * A quiet window (a deploy's) is never mailed about: not when it is
 * scheduled, updated or ended early.
 */
export function notifySubscribers(
  db: Db,
  page: StatusPage,
  row: Incident,
  update: { status: string; body: string; createdAt: number },
): void {
  // Internal incidents are never mailed, whatever the caller asked.
  if (row.quiet || row.internal) return;
  const target = { id: page.id, name: page.name, url: pageUrl(page) };
  db.update(incident)
    .set({ notifiedAt: update.createdAt })
    .where(and(eq(incident.id, row.id)))
    .run();
  mailSubscribers(target, incidentMessage(target, row, update), {
    db,
    monitorIds: incidentMonitorIds(db, row.id),
  }).catch((err: unknown) =>
    console.error("[incidents] subscriber mail failed", err),
  );
}

export interface OpenIncidentInput {
  title: string;
  /** Who opened it from the dashboard; the API and MCP leave it out. */
  authorId?: string | null;
  status: string;
  /** The whole page's impact, and the state of any monitor not given one below. */
  impact: string;
  message: string;
  monitorIds: string[];
  /** The state each named monitor's row takes, by id; see incidentMonitor.impact. */
  monitorImpacts?: Record<string, string>;
  /** When it began, if before now: noticed late, or entered afterwards. */
  startedAt?: number;
  /** When it ended, for one entered after it was over. Never mailed. */
  resolvedAt?: number;
  /** False posts it without telling the page's subscribers. */
  notify?: boolean;
  /** On-call: off the page and never mailed until published. */
  internal?: boolean;
}

/** How far back an incident may be entered: a year. */
const MAX_BACKFILL_MS = 366 * 24 * 60 * 60 * 1000;

/**
 * The monitors an incident names on this page, each with its row's state:
 * its own when given and valid, the incident's otherwise.
 */
function monitorStates(
  db: Db,
  pageId: string,
  monitorIds: string[],
  impacts: Record<string, string> | undefined,
  fallback: IncidentImpact,
): Array<{ monitorId: string; impact: IncidentImpact }> | IncidentError {
  const out: Array<{ monitorId: string; impact: IncidentImpact }> = [];
  for (const monitorId of pageMonitorIds(db, pageId, monitorIds)) {
    const own = impacts?.[monitorId];
    if (own !== undefined && own !== "" && !isImpact(own))
      return { error: "Pick a state for each monitor." };
    out.push({
      monitorId,
      impact:
        own !== undefined && own !== "" ? (own as IncidentImpact) : fallback,
    });
  }
  return out;
}

/**
 * The page-level impact of an incident naming monitors: the worst of their
 * rows' states when any row has one, the incident's own otherwise.
 */
function pageImpact(
  rows: Array<IncidentImpact | null>,
  own: IncidentImpact,
): IncidentImpact {
  const stated = rows.filter(
    (r): r is IncidentImpact => r !== null && r !== "none",
  );
  return stated.length > 0 ? worstImpact(stated) : own;
}

/** Opens an incident by hand. Returns the row, or why not. */
export function openIncident(
  db: Db,
  page: StatusPage,
  input: OpenIncidentInput,
  now: number,
): { incident: Incident; update: IncidentUpdate } | IncidentError {
  // A project's on-call page is not a status page: nothing would show it.
  if (page.internal) return { error: "Incidents go on a status page." };
  const title = input.title.trim();
  if (title === "") return { error: "Give it a title." };
  if (title.length > 120) return { error: "Keep the title to 120 characters." };
  if (!isIncidentStatus(input.status) || input.status === "resolved")
    return { error: "Pick a status: investigating, identified or monitoring." };
  if (!isImpact(input.impact))
    return { error: "Pick an impact: none, degraded, partial or major." };
  if (input.message.length > 4000)
    return { error: "Keep the update to 4000 characters." };
  const startedAt = input.startedAt ?? now;
  if (!Number.isFinite(startedAt)) return { error: "Set when it started." };
  if (startedAt > now + 60_000)
    return { error: "It cannot start in the future." };
  if (startedAt < now - MAX_BACKFILL_MS)
    return { error: "It can start at most a year ago." };
  const resolvedAt = input.resolvedAt;
  if (resolvedAt !== undefined) {
    if (!Number.isFinite(resolvedAt)) return { error: "Set when it ended." };
    if (resolvedAt <= startedAt)
      return { error: "It has to end after it started." };
    if (resolvedAt > now + 60_000)
      return { error: "It cannot end in the future. Leave it open instead." };
  }
  const rows = monitorStates(
    db,
    page.id,
    input.monitorIds,
    input.monitorImpacts,
    input.impact,
  );
  if ("error" in rows) return rows;
  const id = newId();
  const impact = pageImpact(
    rows.map((r) => r.impact),
    input.impact,
  );
  const over = resolvedAt !== undefined;
  db.insert(incident)
    .values({
      id,
      pageId: page.id,
      kind: "incident",
      title,
      status: over ? "resolved" : input.status,
      impact,
      startedAt,
      resolvedAt: resolvedAt ?? null,
      internal: input.internal === true,
      createdAt: new Date(now),
      updatedAt: new Date(now),
    })
    .run();
  for (const r of rows)
    db.insert(incidentMonitor)
      .values({ incidentId: id, monitorId: r.monitorId, impact: r.impact })
      .run();
  // Posted now, whenever it began. One entered once it was over is its
  // history instead: what was written, at its start, then its end.
  const message = input.message.trim();
  let update: IncidentUpdate | null =
    over && message === ""
      ? null
      : addUpdate(
          db,
          id,
          input.status,
          message || "We are looking into it.",
          over ? startedAt : now,
          input.authorId,
        );
  if (over)
    update = addUpdate(
      db,
      id,
      "resolved",
      `It lasted ${formatDuration(resolvedAt - startedAt)}.`,
      resolvedAt,
      input.authorId,
    );
  if (!update) throw new Error("no update");
  const row = db.select().from(incident).where(eq(incident.id, id)).get();
  if (!row) throw new Error("incident vanished");
  // One entered after it was over is history: nobody is told.
  if (!over && input.notify !== false) notifySubscribers(db, page, row, update);
  bumpDataVersion();
  return { incident: row, update };
}

/**
 * Puts an internal incident on the page. Subscribers hear of it as of an
 * incident opened now, unless `notify` is false; one already resolved is
 * history and nobody is told, as with past incidents entered afterwards.
 */
export function publishIncident(
  db: Db,
  page: StatusPage,
  row: Incident,
  options: { notify: boolean },
  now: number,
): { incident: Incident } | IncidentError {
  if (row.kind !== "incident" || !row.internal)
    return { error: "It is on the page already." };
  // Only the request that turns it public tells anyone: a second one at
  // the same moment finds it public already.
  const changed = db
    .update(incident)
    .set({
      internal: false,
      updatedAt: new Date(now),
      // Quiet while internal is not quiet on the page: the hour starts now.
      nudgedAt: now,
    })
    .where(and(eq(incident.id, row.id), eq(incident.internal, true)))
    .run().changes;
  if (changed === 0) return { error: "It is on the page already." };
  const fresh = db.select().from(incident).where(eq(incident.id, row.id)).get();
  if (!fresh) throw new Error("incident vanished");
  const update = latestUpdate(db, row.id);
  if (options.notify && fresh.resolvedAt === null && update)
    notifySubscribers(db, page, fresh, update);
  bumpDataVersion();
  return { incident: fresh };
}

export interface ScheduleMaintenanceInput {
  title: string;
  /** Who scheduled it from the dashboard. */
  authorId?: string | null;
  startsAt: number;
  endsAt: number;
  message: string;
  monitorIds: string[];
  /** Subscribers are not told, at the start or the end. For deploys. */
  quiet?: boolean;
  /** Which reminders subscribers get before it starts. Left out: an hour before only. */
  remind?: { day: boolean; hour: boolean };
  /** Repeats: each window after this one is planned a week before it starts. */
  repeat?: { cadence: string; zone: string };
}

export function windowProblem(startsAt: number, endsAt: number): string | null {
  if (!Number.isFinite(startsAt) || !Number.isFinite(endsAt))
    return "Set when the maintenance starts and ends.";
  if (endsAt <= startsAt) return "The end has to come after the start.";
  if (endsAt - startsAt > MAX_MAINTENANCE_MS)
    return "A maintenance window can last up to 7 days.";
  return null;
}

export function scheduleMaintenance(
  db: Db,
  page: StatusPage,
  input: ScheduleMaintenanceInput,
  now: number,
): { incident: Incident; update: IncidentUpdate } | IncidentError {
  const title = input.title.trim();
  if (title === "") return { error: "Give it a title." };
  if (title.length > 120) return { error: "Keep the title to 120 characters." };
  const problem = windowProblem(input.startsAt, input.endsAt);
  if (problem) return { error: problem };
  if (input.message.length > 4000)
    return { error: "Keep the notice to 4000 characters." };
  const repeat = input.repeat;
  if (repeat) {
    if (!isCadence(repeat.cadence))
      return { error: "Pick how often it repeats: weekly or monthly." };
    if (!isTimezone(repeat.zone)) return { error: "Pick a time zone." };
    if (
      input.startsAt < now - 24 * 60 * 60 * 1000 ||
      input.startsAt > now + FIRST_START_RANGE_MS
    )
      return {
        error: "A window that repeats has to start within the next year.",
      };
    if (input.endsAt - input.startsAt >= longestWindow(repeat.cadence))
      return {
        error:
          repeat.cadence === "weekly"
            ? "A window that repeats every week has to be shorter than a week."
            : "A window that repeats every month has to be shorter than four weeks.",
      };
    if (runningSeries(db, page.id).length >= MAX_SERIES)
      return {
        error: `A page can have ${MAX_SERIES} repeating windows. Stop one first.`,
      };
  }
  const remind = {
    day: input.remind?.day ?? false,
    hour: input.remind?.hour ?? true,
  };
  const monitorIds = pageMonitorIds(db, page.id, input.monitorIds);
  const quiet = input.quiet === true;
  const made = db.transaction(() => {
    let series: { id: string; at: number } | undefined;
    if (repeat && isCadence(repeat.cadence)) {
      series = { id: newId(), at: input.startsAt };
      db.insert(maintenanceSeries)
        .values({
          id: series.id,
          pageId: page.id,
          cadence: repeat.cadence,
          zone: repeat.zone,
          firstStartsAt: input.startsAt,
          durationMs: input.endsAt - input.startsAt,
          title,
          body: input.message.trim(),
          monitorIds: JSON.stringify(monitorIds),
          quiet,
          remindDay: remind.day,
          remindHour: remind.hour,
          madeThrough: input.startsAt,
          createdAt: new Date(now),
        })
        .run();
    }
    return insertWindow(
      db,
      {
        pageId: page.id,
        title,
        startsAt: input.startsAt,
        endsAt: input.endsAt,
        notice: input.message,
        monitorIds,
        quiet,
        remind,
        series,
        authorId: input.authorId,
      },
      now,
    );
  });
  notifySubscribers(db, page, made.incident, made.update);
  bumpDataVersion();
  return made;
}

/**
 * Stops the repeating entry a window was planned from. The windows already
 * planned stay; each can be deleted on its own.
 */
export function stopRepeating(
  db: Db,
  row: Incident,
  now: number,
): { ok: true } | IncidentError {
  if (row.seriesId === null) return { error: "That window does not repeat." };
  if (!stopSeries(db, row.seriesId, now))
    return { error: "It has already stopped repeating." };
  bumpDataVersion();
  return { ok: true };
}

/**
 * Posts an update. On an incident the status can move, and "resolved"
 * closes it; on maintenance the status stays. An update from a person
 * makes an automatic incident manual: it no longer resolves itself.
 */
export function postIncidentUpdate(
  db: Db,
  page: StatusPage,
  row: Incident,
  input: {
    status?: string | null;
    message: string;
    notify?: boolean;
    authorId?: string | null;
  },
  now: number,
): { incident: Incident; update: IncidentUpdate } | IncidentError {
  const message = input.message.trim();
  if (message === "") return { error: "Write the update." };
  if (message.length > 4000)
    return { error: "Keep the update to 4000 characters." };
  let status = row.status;
  if (
    row.kind === "incident" &&
    input.status !== undefined &&
    input.status !== null
  ) {
    if (!isIncidentStatus(input.status))
      return {
        error:
          "Pick a status: investigating, identified, monitoring or resolved.",
      };
    if (row.resolvedAt !== null && input.status !== "resolved")
      return {
        error:
          "That incident is resolved. Open a new one if the problem is back.",
      };
    status = input.status;
  }
  const update = addUpdate(db, row.id, status, message, now, input.authorId);
  if (
    row.kind === "incident" &&
    status === "resolved" &&
    row.resolvedAt === null
  )
    db.update(incident)
      .set({ resolvedAt: now })
      .where(eq(incident.id, row.id))
      .run();
  if (row.auto)
    db.update(incident)
      .set({ auto: false })
      .where(eq(incident.id, row.id))
      .run();
  const fresh = db.select().from(incident).where(eq(incident.id, row.id)).get();
  if (!fresh) throw new Error("incident vanished");
  if (input.notify !== false) notifySubscribers(db, page, fresh, update);
  bumpDataVersion();
  return { incident: fresh, update };
}

/**
 * Fixes the text of an update already posted. Nothing is mailed: the
 * subscribers who were told keep what they got, and the page and the
 * feeds show the new text.
 */
export function editUpdateText(
  db: Db,
  row: Incident,
  updateId: string,
  body: string,
): { ok: true } | IncidentError {
  const text = body.trim();
  if (text === "") return { error: "Write the update." };
  if (text.length > 4000)
    return { error: "Keep the update to 4000 characters." };
  const changed = db
    .update(incidentUpdate)
    .set({ body: text })
    .where(
      and(
        eq(incidentUpdate.id, updateId),
        eq(incidentUpdate.incidentId, row.id),
      ),
    )
    .run().changes;
  if (changed === 0) return { error: "That update is not on this incident." };
  bumpDataVersion();
  return { ok: true };
}

/** Ends a maintenance window now, before its planned end. */
export function endMaintenanceNow(
  db: Db,
  page: StatusPage,
  row: Incident,
  now: number,
  /** False ends it without telling subscribers. */
  notify = true,
  /** Who ended it from the dashboard. */
  authorId: string | null = null,
): { incident: Incident; update: IncidentUpdate } | IncidentError {
  if (row.kind !== "maintenance")
    return { error: "That is not a maintenance window." };
  if (row.resolvedAt !== null)
    return { error: "That window has already ended." };
  const update = addUpdate(
    db,
    row.id,
    "completed",
    "Maintenance completed.",
    now,
    authorId,
  );
  db.update(incident)
    .set({ resolvedAt: now, status: "completed" })
    .where(eq(incident.id, row.id))
    .run();
  const fresh = db.select().from(incident).where(eq(incident.id, row.id)).get();
  if (!fresh) throw new Error("incident vanished");
  if (notify) notifySubscribers(db, page, fresh, update);
  bumpDataVersion();
  return { incident: fresh, update };
}

export interface EditIncidentInput {
  title?: string;
  impact?: string;
  startsAt?: number;
  endsAt?: number;
  monitorIds?: string[];
  /** Each named monitor's row state, by id; see OpenIncidentInput. */
  monitorImpacts?: Record<string, string>;
  postmortem?: string | null;
  /** Maintenance: which reminders subscribers get before it starts. */
  remind?: { day: boolean; hour: boolean };
}

/**
 * Changes what an incident says about itself. Nothing is posted or mailed;
 * that is what updates are for.
 */
export function editIncidentRecord(
  db: Db,
  page: StatusPage,
  row: Incident,
  input: EditIncidentInput,
): { incident: Incident } | IncidentError {
  const changes: Partial<typeof incident.$inferInsert> = {};
  if (input.title !== undefined) {
    const title = input.title.trim();
    if (title === "") return { error: "Give it a title." };
    if (title.length > 120)
      return { error: "Keep the title to 120 characters." };
    changes.title = title;
  }
  if (row.kind === "incident" && input.impact !== undefined) {
    if (!isImpact(input.impact)) return { error: "Pick an impact." };
    changes.impact = input.impact as IncidentImpact;
  }
  if (
    row.kind === "maintenance" &&
    (input.startsAt !== undefined || input.endsAt !== undefined)
  ) {
    const startsAt = input.startsAt ?? row.startedAt;
    const endsAt = input.endsAt ?? row.endsAt ?? NaN;
    const problem = windowProblem(startsAt, endsAt);
    if (problem) return { error: problem };
    changes.startedAt = startsAt;
    changes.endsAt = endsAt;
    // Moved, it is reminded about again ahead of its new start.
    if (startsAt !== row.startedAt) {
      changes.remindedAt = null;
      changes.remindedDayAt = null;
    }
  }
  if (row.kind === "maintenance" && input.remind !== undefined) {
    changes.remindDay = input.remind.day;
    changes.remindHour = input.remind.hour;
  }
  if (input.postmortem !== undefined) {
    if (input.postmortem !== null && input.postmortem.length > 20_000)
      return { error: "Keep the post-mortem to 20,000 characters." };
    changes.postmortem =
      input.postmortem === null || input.postmortem.trim() === ""
        ? null
        : input.postmortem.trim();
  }
  // Once the owner changes the monitors, the incident is theirs: the
  // scheduler would otherwise open a second one for the original monitor
  // and never find this one to resolve. The form always sends the list, so
  // only a real change counts; a title fix leaves it automatic.
  const had = db
    .select({
      monitorId: incidentMonitor.monitorId,
      impact: incidentMonitor.impact,
    })
    .from(incidentMonitor)
    .where(eq(incidentMonitor.incidentId, row.id))
    .all();
  const hadState = new Map(had.map((h) => [h.monitorId, h.impact]));
  // A monitor newly named starts in the incident's impact; one already
  // named keeps its state unless a new one is given for it.
  const fallback = (changes.impact ?? row.impact) as IncidentImpact;
  let wanted:
    Array<{ monitorId: string; impact: IncidentImpact | null }> | undefined;
  if (input.monitorIds !== undefined) {
    const kept: Record<string, string> = {};
    for (const [id, state] of hadState) if (state !== null) kept[id] = state;
    const states = monitorStates(
      db,
      page.id,
      input.monitorIds,
      row.kind === "incident"
        ? { ...kept, ...input.monitorImpacts }
        : undefined,
      row.kind === "incident" ? fallback : "none",
    );
    if ("error" in states) return states;
    // A link from before rows had a state, and not given one now, stays so.
    wanted = states.map((w) => ({
      monitorId: w.monitorId,
      impact:
        row.kind !== "incident" ||
        (hadState.get(w.monitorId) === null &&
          input.monitorImpacts?.[w.monitorId] === undefined)
          ? null
          : w.impact,
    }));
  } else if (row.kind === "incident" && changes.impact !== undefined) {
    // The impact alone, as a client from before row states sends it: the
    // rows that have a state take it, as the incident's impact did then.
    wanted = had.map((h) => ({
      monitorId: h.monitorId,
      impact: h.impact === null ? null : (changes.impact as IncidentImpact),
    }));
  }
  const key = (list: Array<{ monitorId: string; impact: string | null }>) =>
    list
      .map((l) => `${l.monitorId}:${l.impact ?? ""}`)
      .sort()
      .join(",");
  const moved =
    wanted !== undefined &&
    wanted
      .map((w) => w.monitorId)
      .sort()
      .join(",") !==
      had
        .map((h) => h.monitorId)
        .sort()
        .join(",");
  const relink = wanted !== undefined && key(wanted) !== key(had);
  if (moved && row.auto) changes.auto = false;
  // Rows with a state set the page's impact; without one, the incident's own does.
  if (row.kind === "incident" && wanted !== undefined)
    changes.impact = pageImpact(
      wanted.map((w) => w.impact),
      fallback,
    );
  db.transaction((tx) => {
    if (Object.keys(changes).length > 0)
      tx.update(incident).set(changes).where(eq(incident.id, row.id)).run();
    if (relink && wanted) {
      tx.delete(incidentMonitor)
        .where(eq(incidentMonitor.incidentId, row.id))
        .run();
      for (const w of wanted)
        tx.insert(incidentMonitor)
          .values({
            incidentId: row.id,
            monitorId: w.monitorId,
            impact: w.impact,
          })
          .run();
    }
  });
  bumpDataVersion();
  const fresh = db.select().from(incident).where(eq(incident.id, row.id)).get();
  if (!fresh) throw new Error("incident vanished");
  return { incident: fresh };
}

export function deleteIncidentRecord(db: Db, row: Incident): void {
  db.delete(incident).where(eq(incident.id, row.id)).run();
  bumpDataVersion();
}

/** An incident on a page, or undefined. */
export function pageIncident(
  db: Db,
  pageId: string,
  incidentId: string,
): Incident | undefined {
  return db
    .select()
    .from(incident)
    .where(and(eq(incident.id, incidentId), eq(incident.pageId, pageId)))
    .get();
}

/** The status page a signed-in user owns, by id; never an on-call page. */
export function userPage(
  userId: string,
  pageId: string,
): StatusPage | undefined {
  return getDrizzle()
    .select()
    .from(statusPage)
    .where(
      and(
        eq(statusPage.id, pageId),
        eq(statusPage.userId, userId),
        visiblePage,
      ),
    )
    .get();
}

export type { IncidentStatus };
