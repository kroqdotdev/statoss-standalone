import {
  and,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  lte,
  or,
  sql,
} from "drizzle-orm";
import type Database from "better-sqlite3";
import type { Db } from "@/db";
import {
  incident,
  incidentMonitor,
  incidentUpdate,
  maintenanceSeries,
  monitor,
  user,
  type Incident,
} from "@/db/schema";
import { getState } from "./checks";
import { describeError } from "./format";
import { newId } from "./ids";
import type { Cadence } from "./repeats";
import { SEVERITY, type IncidentImpact } from "./state";

/**
 * Incidents and maintenance windows. An incident is a titled record on a
 * page with a status and a list of dated updates. The scheduler opens one
 * when a monitor goes down and closes it when the monitor recovers;
 * the owner opens the rest by hand. A maintenance window is an incident
 * with a planned start and end, during which checks are kept but not
 * counted and no alert goes out.
 */

export const INCIDENT_STATUSES = [
  "investigating",
  "identified",
  "monitoring",
  "resolved",
] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];

export const STATUS_LABELS: Record<IncidentStatus | "scheduled", string> = {
  investigating: "Investigating",
  identified: "Identified",
  monitoring: "Monitoring",
  resolved: "Resolved",
  scheduled: "Scheduled",
};

export function isIncidentStatus(value: unknown): value is IncidentStatus {
  return (INCIDENT_STATUSES as readonly unknown[]).includes(value);
}

export const IMPACTS = ["none", "degraded", "partial", "major"] as const;
export const IMPACT_LABELS: Record<IncidentImpact, string> = {
  none: "None",
  degraded: "Degraded",
  partial: "Partial outage",
  major: "Major outage",
};

/** What the page headline says while an incident with that impact is open. */
export const IMPACT_HINTS: Record<IncidentImpact, string> = {
  none: "The headline does not change.",
  degraded: "The headline says part of the page is slow.",
  partial: "The headline says part of the page is down.",
  major: "The headline says the page is down.",
};

export function isImpact(value: unknown): value is IncidentImpact {
  return (IMPACTS as readonly unknown[]).includes(value);
}

/** The worst of some impacts: what a page reads from an incident's rows. */
export function worstImpact(impacts: Iterable<IncidentImpact>): IncidentImpact {
  let worst: IncidentImpact = "none";
  for (const i of impacts) if (SEVERITY[i] > SEVERITY[worst]) worst = i;
  return worst;
}

/** Impacts of the incidents that are open right now, for the headline. */
export function openImpacts(views: IncidentView[]): IncidentImpact[] {
  return views
    .filter((v) => v.kind === "incident" && v.resolvedAt === null)
    .map((v) => v.impact);
}

const MINUTE_MS = 60_000;

/** A maintenance window that is on right now, with the monitors it covers. */
export interface MaintenanceWindow {
  id: string;
  pageId: string;
  /** Empty means the whole page. */
  monitorIds: Set<string>;
  /** When the window ends. */
  endsAt: number;
}

/** Every maintenance window that covers `now`, keyed by page. */
export function activeMaintenance(
  db: Db,
  now: number,
): Map<string, MaintenanceWindow[]> {
  const rows = db
    .select({
      id: incident.id,
      pageId: incident.pageId,
      endsAt: incident.endsAt,
    })
    .from(incident)
    .where(
      and(
        eq(incident.kind, "maintenance"),
        isNull(incident.resolvedAt),
        lte(incident.startedAt, now),
        gt(incident.endsAt, now),
      ),
    )
    .all();
  const byPage = new Map<string, MaintenanceWindow[]>();
  if (rows.length === 0) return byPage;
  const links = db
    .select()
    .from(incidentMonitor)
    .where(
      inArray(
        incidentMonitor.incidentId,
        rows.map((r) => r.id),
      ),
    )
    .all();
  for (const row of rows) {
    const window: MaintenanceWindow = {
      id: row.id,
      pageId: row.pageId,
      monitorIds: new Set(
        links.filter((l) => l.incidentId === row.id).map((l) => l.monitorId),
      ),
      endsAt: row.endsAt ?? now,
    };
    const list = byPage.get(row.pageId) ?? [];
    list.push(window);
    byPage.set(row.pageId, list);
  }
  return byPage;
}

/**
 * The maintenance window covering a whole page now, if there is one: the
 * one that ends last. Alerts from the page's sources wait for it to end.
 */
export function wholePageMaintenance(
  db: Db,
  pageId: string,
  now: number,
): { id: string; title: string; endsAt: number | null } | undefined {
  return db
    .select({ id: incident.id, title: incident.title, endsAt: incident.endsAt })
    .from(incident)
    .where(
      and(
        eq(incident.pageId, pageId),
        eq(incident.kind, "maintenance"),
        isNull(incident.resolvedAt),
        lte(incident.startedAt, now),
        gt(incident.endsAt, now),
        sql`not exists (select 1 from ${incidentMonitor} where ${incidentMonitor.incidentId} = ${incident.id})`,
      ),
    )
    .orderBy(desc(incident.endsAt))
    .get();
}

export function inMaintenance(
  windows: Map<string, MaintenanceWindow[]>,
  pageId: string,
  monitorId: string,
): boolean {
  return maintenanceUntil(windows, pageId, monitorId) !== null;
}

/** When the last window covering the monitor now ends, or null if none does. */
export function maintenanceUntil(
  windows: Map<string, MaintenanceWindow[]>,
  pageId: string,
  monitorId: string,
): number | null {
  let until: number | null = null;
  for (const w of windows.get(pageId) ?? [])
    if (w.monitorIds.size === 0 || w.monitorIds.has(monitorId))
      until = Math.max(until ?? 0, w.endsAt);
  return until;
}

/** The open auto incident that covers this monitor, if there is one. */
export function openAutoIncidentFor(
  db: Db,
  monitorId: string,
): Incident | undefined {
  return db
    .select({ incident })
    .from(incident)
    .innerJoin(incidentMonitor, eq(incidentMonitor.incidentId, incident.id))
    .where(
      and(
        eq(incidentMonitor.monitorId, monitorId),
        eq(incident.auto, true),
        isNull(incident.resolvedAt),
      ),
    )
    .get()?.incident;
}

/** The names of the people who posted these updates from the dashboard, for the dashboard only. */
export function updateAuthors(
  db: Db,
  updateIds: string[],
): Map<string, string> {
  if (updateIds.length === 0) return new Map();
  return new Map(
    db
      .select({ id: incidentUpdate.id, name: user.name, email: user.email })
      .from(incidentUpdate)
      .innerJoin(user, eq(user.id, incidentUpdate.authorId))
      .where(inArray(incidentUpdate.id, updateIds))
      .all()
      .map((r) => [r.id, r.name || r.email]),
  );
}

export function addUpdate(
  db: Db,
  incidentId: string,
  status: string,
  body: string,
  now: number,
  /** The person who posted it from the dashboard. */
  authorId: string | null = null,
): typeof incidentUpdate.$inferSelect {
  const row = {
    id: newId(),
    incidentId,
    status,
    body,
    createdAt: now,
    authorId,
  };
  db.insert(incidentUpdate).values(row).run();
  db.update(incident)
    .set({ status, updatedAt: new Date(now) })
    .where(eq(incident.id, incidentId))
    .run();
  return row;
}

/**
 * How soon after an automatic incident closes a new outage of the same
 * monitor opens it again instead of a new one, unless the setting
 * incidentReopenMinutes (passed in by the scheduler) says otherwise.
 */
export const REOPEN_WITHIN_MS = 30 * MINUTE_MS;
/**
 * How long a reopened incident's monitors stay up before it closes and
 * the recovery alert goes, likewise (incidentSettleMinutes).
 */
export const SETTLE_AFTER_MS = 10 * MINUTE_MS;

/** The automatic incident for this monitor that closed within the window. */
function recentAutoIncidentFor(
  db: Db,
  monitorId: string,
  now: number,
  withinMs: number,
): Incident | undefined {
  return db
    .select({ incident })
    .from(incident)
    .innerJoin(incidentMonitor, eq(incidentMonitor.incidentId, incident.id))
    .where(
      and(
        eq(incidentMonitor.monitorId, monitorId),
        eq(incident.auto, true),
        eq(incident.kind, "incident"),
        gte(incident.resolvedAt, now - withinMs),
        lte(incident.resolvedAt, now),
      ),
    )
    .orderBy(desc(incident.resolvedAt))
    .get()?.incident;
}

/**
 * Opens an incident for a monitor that just went down, unless one is
 * already open for it. One that closed less than REOPEN_WITHIN_MS ago is
 * opened again instead, and then closes only once its monitors have
 * stayed up for SETTLE_AFTER_MS. Returns the incident and its newest
 * update, and whether it was opened again.
 */
export function openAutoIncident(
  db: Db,
  input: {
    pageId: string;
    monitorId: string;
    monitorName: string;
    error: string | null;
    /** The regions it is down from, by name, when not all of them. */
    regions?: string[] | null;
    now: number;
    /** When the failures began, if before now: the first failed check. */
    startedAt?: number;
    /** How soon after closing it opens again; 0 never. */
    reopenWithinMs?: number;
  },
): {
  incident: Incident;
  update: typeof incidentUpdate.$inferSelect;
  reopened: boolean;
} | null {
  if (openAutoIncidentFor(db, input.monitorId)) return null;
  const from = fromRegions(input.regions);
  const within = input.reopenWithinMs ?? REOPEN_WITHIN_MS;
  const recent =
    within > 0
      ? recentAutoIncidentFor(db, input.monitorId, input.now, within)
      : undefined;
  if (recent) {
    db.update(incident)
      .set({
        resolvedAt: null,
        reopenedAt: input.now,
        // Subscribers who heard it was over hear it is not; the wait
        // before they are told counts from now.
        notifiedAt: null,
        ...(recent.title.startsWith(`${input.monitorName} is down`)
          ? { title: `${input.monitorName} is down${from}` }
          : {}),
      })
      .where(eq(incident.id, recent.id))
      .run();
    const update = addUpdate(
      db,
      recent.id,
      "investigating",
      `${input.monitorName} is failing again${from}.`,
      input.now,
    );
    const reopened = db
      .select()
      .from(incident)
      .where(eq(incident.id, recent.id))
      .get();
    if (!reopened) throw new Error("incident vanished");
    return { incident: reopened, update, reopened: true };
  }
  const id = newId();
  const row: typeof incident.$inferInsert = {
    id,
    pageId: input.pageId,
    kind: "incident",
    title: `${input.monitorName} is down${from}`,
    status: "investigating",
    startedAt: Math.min(input.startedAt ?? input.now, input.now),
    auto: true,
    createdAt: new Date(input.now),
    updatedAt: new Date(input.now),
  };
  db.insert(incident).values(row).run();
  db.insert(incidentMonitor)
    .values({ incidentId: id, monitorId: input.monitorId })
    .run();
  const update = addUpdate(
    db,
    id,
    "investigating",
    // The public page and subscriber mail show this; a raw error could
    // name an internal host, so it gets the same label as the strip.
    `${input.monitorName} stopped responding to checks${from}${
      input.error ? ` (${describeError(input.error)})` : ""
    }.${from ? " Checks from the other regions get through." : ""} Opened automatically.`,
    input.now,
  );
  const created = db.select().from(incident).where(eq(incident.id, id)).get();
  if (!created) throw new Error("incident vanished");
  return { incident: created, update, reopened: false };
}

/** " from North America", " from Europe and Asia", or nothing for everywhere. */
function fromRegions(regions: string[] | null | undefined): string {
  if (!regions || regions.length === 0) return "";
  const list =
    regions.length === 1
      ? regions[0]
      : `${regions.slice(0, -1).join(", ")} and ${regions[regions.length - 1]}`;
  return ` from ${list}`;
}

/**
 * A monitor stays down, but from other regions: its automatic incident
 * says so in a line of its own, and takes the new title while it still
 * has the one it was opened with. Nothing when there is no such incident.
 */
export function noteRegionsChanged(
  db: Db,
  input: {
    monitorId: string;
    monitorName: string;
    /** The regions it is down from now, or null for every region. */
    regions: string[] | null;
    now: number;
  },
): void {
  const open = openAutoIncidentFor(db, input.monitorId);
  if (!open) return;
  const from = fromRegions(input.regions);
  if (open.title.startsWith(`${input.monitorName} is down`))
    db.update(incident)
      .set({ title: `${input.monitorName} is down${from}` })
      .where(eq(incident.id, open.id))
      .run();
  addUpdate(
    db,
    open.id,
    open.status,
    from
      ? `${input.monitorName} is failing${from} now. Checks from the other regions get through.`
      : `${input.monitorName} is failing from every region now.`,
    input.now,
  );
}

/**
 * A monitor whose reopened incident is still open went down again before
 * its recovery alert went: the incident says so, and the wait starts over
 * when it is back.
 */
export function noteFailingAgain(
  db: Db,
  open: Incident,
  input: {
    monitorName: string;
    /** The regions it is down from, by name, when not all of them. */
    regions?: string[] | null;
    now: number;
  },
): void {
  const from = fromRegions(input.regions);
  db.update(incident)
    .set({
      reopenedAt: input.now,
      watchSince: null,
      ...(open.title.startsWith(`${input.monitorName} is down`)
        ? { title: `${input.monitorName} is down${from}` }
        : {}),
    })
    .where(eq(incident.id, open.id))
    .run();
  addUpdate(
    db,
    open.id,
    "investigating",
    `${input.monitorName} is failing again${from}.`,
    input.now,
  );
}

/**
 * A reopened incident's monitor is back: it is watched, and its recovery
 * alert held, until it has stayed up.
 */
export function noteBackOnWatch(
  db: Db,
  open: Incident,
  monitorName: string,
  now: number,
): void {
  db.update(incident)
    .set({ watchSince: now })
    .where(eq(incident.id, open.id))
    .run();
  addUpdate(
    db,
    open.id,
    "monitoring",
    `${monitorName} is responding again.`,
    now,
  );
}

/** Incidents whose monitors' recovery alert is held. */
export function heldRecoveries(db: Db): Incident[] {
  return db
    .select()
    .from(incident)
    .where(sql`${incident.watchSince} IS NOT NULL`)
    .all();
}

/** The held recovery alert went, or is no longer owed. */
export function endWatch(db: Db, incidentId: string): void {
  db.update(incident)
    .set({ watchSince: null })
    .where(eq(incident.id, incidentId))
    .run();
}

/** Every held recovery on this monitor's incidents ends: an alert about it went. */
export function endHeldRecoveries(db: Db, monitorId: string): void {
  const ids = db
    .select({ id: incident.id })
    .from(incident)
    .innerJoin(incidentMonitor, eq(incidentMonitor.incidentId, incident.id))
    .where(
      and(
        eq(incidentMonitor.monitorId, monitorId),
        sql`${incident.watchSince} IS NOT NULL`,
      ),
    )
    .all()
    .map((r) => r.id);
  if (ids.length > 0)
    db.update(incident)
      .set({ watchSince: null })
      .where(inArray(incident.id, ids))
      .run();
}

/**
 * Closes the auto incident covering a monitor that just recovered, once
 * every monitor on it is up. Returns what was resolved.
 */
export function resolveAutoIncident(
  db: Db,
  sqlite: Database.Database,
  monitorId: string,
  now: number,
  /** When it came back, if before now: a reopened incident waits a while. */
  recoveredAt: number = now,
): { incident: Incident; update: typeof incidentUpdate.$inferSelect } | null {
  const open = openAutoIncidentFor(db, monitorId);
  if (!open) return null;
  const linked = db
    .select({ monitorId: incidentMonitor.monitorId })
    .from(incidentMonitor)
    .where(eq(incidentMonitor.incidentId, open.id))
    .all();
  const allUp = linked.every(
    (l) =>
      l.monitorId === monitorId ||
      getState(sqlite, l.monitorId)?.status !== "down",
  );
  if (!allUp) return null;
  const update = addUpdate(
    db,
    open.id,
    "resolved",
    open.reopenedAt === null
      ? `Recovered after ${describeSpan(now - open.startedAt)}. Resolved automatically.`
      : `Recovered after failing on and off for ${describeSpan(recoveredAt - open.startedAt)}, and up for ${describeSpan(now - recoveredAt)} since. Resolved automatically.`,
    now,
  );
  db.update(incident)
    .set({
      // A reopened one is over from when it came back, not from the wait's end.
      resolvedAt: recoveredAt,
      status: "resolved",
      updatedAt: new Date(now),
    })
    .where(eq(incident.id, open.id))
    .run();
  const resolved = db
    .select()
    .from(incident)
    .where(eq(incident.id, open.id))
    .get();
  if (!resolved) throw new Error("incident vanished");
  return { incident: resolved, update };
}

/**
 * A monitor is being deleted. An open auto incident that names only it
 * would otherwise lose its link and stay open for good, so it is resolved
 * here; one shared with other monitors carries on without it.
 */
export function resolveAutoIncidentsForDeletedMonitor(
  db: Db,
  monitorId: string,
  now: number,
  /** What became of the monitor, for the update: removed or archived. */
  became: "removed" | "archived" = "removed",
): number {
  let resolved = 0;
  for (const open of db
    .select({ incident })
    .from(incident)
    .innerJoin(incidentMonitor, eq(incidentMonitor.incidentId, incident.id))
    .where(
      and(
        eq(incidentMonitor.monitorId, monitorId),
        eq(incident.auto, true),
        isNull(incident.resolvedAt),
      ),
    )
    .all()
    .map((row) => row.incident)) {
    const others = db
      .select({ monitorId: incidentMonitor.monitorId })
      .from(incidentMonitor)
      .where(eq(incidentMonitor.incidentId, open.id))
      .all()
      .filter((l) => l.monitorId !== monitorId);
    if (others.length > 0) continue;
    addUpdate(
      db,
      open.id,
      "resolved",
      `The monitor was ${became}. Resolved automatically.`,
      now,
    );
    db.update(incident)
      .set({ resolvedAt: now, status: "resolved", updatedAt: new Date(now) })
      .where(eq(incident.id, open.id))
      .run();
    resolved++;
  }
  return resolved;
}

function describeSpan(ms: number): string {
  const mins = Math.round(ms / MINUTE_MS);
  if (mins < 1) return "less than a minute";
  if (mins < 60) return `${mins} min`;
  const hours = Math.floor(mins / 60);
  const rest = mins % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/**
 * Open auto incidents on a monitor that has been down for at least
 * `minutes` and whose subscribers have not been told yet.
 */
export function unnotifiedOutages(
  db: Db,
  monitorId: string,
  minutes: number,
  now: number,
): Incident[] {
  return db
    .select({ incident })
    .from(incident)
    .innerJoin(incidentMonitor, eq(incidentMonitor.incidentId, incident.id))
    .where(
      and(
        eq(incidentMonitor.monitorId, monitorId),
        eq(incident.auto, true),
        isNull(incident.resolvedAt),
        isNull(incident.notifiedAt),
        // A reopened one counts from when it went down again.
        lte(
          sql`coalesce(${incident.reopenedAt}, ${incident.startedAt})`,
          now - minutes * MINUTE_MS,
        ),
      ),
    )
    .all()
    .map((r) => r.incident);
}

/** The monitors an incident names. Empty means the whole page. */
export function incidentMonitorIds(db: Db, incidentId: string): string[] {
  return db
    .select({ monitorId: incidentMonitor.monitorId })
    .from(incidentMonitor)
    .where(eq(incidentMonitor.incidentId, incidentId))
    .all()
    .map((r) => r.monitorId);
}

/** Records that subscribers were told; null takes the mark back after a failed send. */
export function markNotified(
  db: Db,
  incidentId: string,
  at: number | null,
): void {
  db.update(incident)
    .set({ notifiedAt: at })
    .where(
      at === null
        ? eq(incident.id, incidentId)
        : and(eq(incident.id, incidentId), isNull(incident.notifiedAt)),
    )
    .run();
}

export function latestUpdate(
  db: Db,
  incidentId: string,
): typeof incidentUpdate.$inferSelect | undefined {
  return db
    .select()
    .from(incidentUpdate)
    .where(eq(incidentUpdate.incidentId, incidentId))
    .orderBy(desc(incidentUpdate.createdAt))
    .get();
}

// ---------------------------------------------------------------------------
// Reading, for the public page and the dashboard.

/**
 * What the public readers leave out: internal incidents, which change
 * nothing public. The dashboard asks for them with `withInternal`.
 */
function publicOnly(withInternal: boolean) {
  return withInternal ? undefined : eq(incident.internal, false);
}

export interface IncidentView {
  id: string;
  kind: "incident" | "maintenance";
  title: string;
  status: string;
  impact: IncidentImpact;
  startedAt: number;
  endsAt: number | null;
  resolvedAt: number | null;
  auto: boolean;
  postmortem: string | null;
  /** On-call: off the page and never mailed until published. Set only when so. */
  internal?: boolean;
  /** Maintenance: the reminders its subscribers get before it starts. */
  remind?: { day: boolean; hour: boolean };
  /** Maintenance planned from a repeating entry: the entry. */
  repeat?: {
    seriesId: string;
    cadence: Cadence;
    zone: string;
    firstStartsAt: number;
    /** When it stopped repeating, or null while it goes on. */
    stoppedAt: number | null;
    /** The start the entry gave this window, which names it in calendars. */
    at: number;
  };
  /**
   * The monitors it covers, each with the state it gives the monitor's row
   * while open. Empty means the whole page.
   */
  monitors: Array<{ id: string; name: string; impact: IncidentImpact }>;
  /** Newest first. */
  updates: Array<{
    id: string;
    status: string;
    body: string;
    createdAt: number;
  }>;
}

/** Ids per IN (...) list, well under SQLite's limit on bound values. */
const ID_CHUNK = 500;

function toViews(db: Db, rows: Incident[]): IncidentView[] {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const links = new Map<
    string,
    Array<{
      id: string;
      name: string;
      position: number;
      impact: IncidentImpact | null;
    }>
  >();
  const updates = new Map<string, IncidentView["updates"]>();
  const seriesIds = [
    ...new Set(
      rows.map((r) => r.seriesId).filter((id): id is string => id !== null),
    ),
  ];
  const series = new Map<
    string,
    Omit<NonNullable<IncidentView["repeat"]>, "at">
  >();
  for (let at = 0; at < seriesIds.length; at += ID_CHUNK)
    for (const s of db
      .select()
      .from(maintenanceSeries)
      .where(inArray(maintenanceSeries.id, seriesIds.slice(at, at + ID_CHUNK)))
      .all())
      series.set(s.id, {
        seriesId: s.id,
        cadence: s.cadence,
        zone: s.zone,
        firstStartsAt: s.firstStartsAt,
        stoppedAt: s.stoppedAt,
      });
  for (let at = 0; at < ids.length; at += ID_CHUNK) {
    const chunk = ids.slice(at, at + ID_CHUNK);
    for (const l of db
      .select({
        incidentId: incidentMonitor.incidentId,
        id: monitor.id,
        name: monitor.name,
        position: monitor.position,
        impact: incidentMonitor.impact,
      })
      .from(incidentMonitor)
      .innerJoin(monitor, eq(monitor.id, incidentMonitor.monitorId))
      .where(inArray(incidentMonitor.incidentId, chunk))
      .all()) {
      const list = links.get(l.incidentId) ?? [];
      list.push({
        id: l.id,
        name: l.name,
        position: l.position,
        impact: l.impact,
      });
      links.set(l.incidentId, list);
    }
    for (const u of db
      .select()
      .from(incidentUpdate)
      .where(inArray(incidentUpdate.incidentId, chunk))
      .orderBy(desc(incidentUpdate.createdAt))
      .all()) {
      const list = updates.get(u.incidentId) ?? [];
      list.push({
        id: u.id,
        status: u.status,
        body: u.body,
        createdAt: u.createdAt,
      });
      updates.set(u.incidentId, list);
    }
  }
  return rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    title: row.title,
    status: row.status,
    impact: row.impact,
    startedAt: row.startedAt,
    endsAt: row.endsAt,
    resolvedAt: row.resolvedAt,
    auto: row.auto,
    postmortem: row.postmortem,
    ...(row.internal ? { internal: true } : {}),
    ...(row.kind === "maintenance"
      ? { remind: { day: row.remindDay, hour: row.remindHour } }
      : {}),
    ...(row.seriesId !== null && series.has(row.seriesId)
      ? {
          repeat: {
            ...series.get(row.seriesId)!,
            at: row.seriesAt ?? row.startedAt,
          },
        }
      : {}),
    monitors: (links.get(row.id) ?? [])
      .sort((a, b) => a.position - b.position)
      // A link without a state (an automatic incident's, or from before
      // rows had one) leaves the row to its checks.
      .map((l) => ({ id: l.id, name: l.name, impact: l.impact ?? "none" })),
    updates: updates.get(row.id) ?? [],
  }));
}

/** An incident nobody has written on yet: opened by a check, with only its own line. */
export function autoOnly(view: IncidentView): boolean {
  return view.kind === "incident" && view.auto && view.updates.length <= 1;
}

/**
 * What the public page shows at the top: open incidents, maintenance in
 * progress, and maintenance planned within the next week. Incidents come
 * in the headline's order, worst first, and among equals the ones someone
 * has written on before the automatic ones, newest first.
 */
export function currentIncidents(
  db: Db,
  pageId: string,
  now: number,
  lookaheadMs = 7 * 24 * 60 * 60 * 1000,
  withInternal = false,
): IncidentView[] {
  const rank = (r: Incident) =>
    r.kind === "incident" ? 0 : r.startedAt <= now ? 1 : 2;
  const rows = db
    .select()
    .from(incident)
    .where(
      and(
        eq(incident.pageId, pageId),
        isNull(incident.resolvedAt),
        publicOnly(withInternal),
      ),
    )
    .orderBy(desc(incident.startedAt))
    .all()
    .filter(
      (r) =>
        r.kind === "incident" ||
        (r.endsAt !== null &&
          r.endsAt > now &&
          r.startedAt <= now + lookaheadMs),
    )
    // Open incidents first, then maintenance in progress, then what is
    // planned: the newest first, except that planned windows come soonest first.
    .sort(
      (a, b) =>
        rank(a) - rank(b) ||
        (rank(a) === 2 ? a.startedAt - b.startedAt : b.startedAt - a.startedAt),
    );
  // Rows are in date order already; the view order adds what only the
  // views know, how bad each incident is and whether anyone has written on it.
  const order = new Map(rows.map((r, i) => [r.id, { rank: rank(r), i }]));
  const at = (v: IncidentView) => order.get(v.id) ?? { rank: 0, i: 0 };
  return toViews(db, rows).sort(
    (a, b) =>
      at(a).rank - at(b).rank ||
      (a.kind === "incident" && b.kind === "incident"
        ? SEVERITY[b.impact] - SEVERITY[a.impact] ||
          Number(autoOnly(a)) - Number(autoOnly(b))
        : 0) ||
      at(a).i - at(b).i,
  );
}

/** In SQL: the incident is over, resolved or a maintenance window that has ended. */
function overBy(now: number) {
  return or(
    sql`${incident.resolvedAt} IS NOT NULL`,
    and(eq(incident.kind, "maintenance"), lte(incident.endsAt, now)),
  );
}

/**
 * Resolved incidents and finished maintenance that ended after `since`,
 * newest first: one that ran for weeks and ended yesterday is recent news.
 */
export function pastIncidents(
  db: Db,
  pageId: string,
  since: number,
  now: number,
  limit = 30,
): IncidentView[] {
  const rows = db
    .select()
    .from(incident)
    .where(
      and(
        eq(incident.pageId, pageId),
        publicOnly(false),
        overBy(now),
        sql`coalesce(${incident.resolvedAt}, ${incident.endsAt}, ${incident.startedAt}) > ${since}`,
      ),
    )
    .orderBy(desc(incident.startedAt))
    .limit(limit)
    .all();
  return toViews(db, rows);
}

/**
 * Past incidents that started in [from, to), newest first, at most
 * `limit`: a page of the history, bounded however many a flapping monitor
 * opened.
 */
export function pastIncidentsStarted(
  db: Db,
  pageId: string,
  from: number,
  to: number,
  now: number,
  limit: number,
): IncidentView[] {
  const rows = db
    .select()
    .from(incident)
    .where(
      and(
        eq(incident.pageId, pageId),
        publicOnly(false),
        overBy(now),
        gte(incident.startedAt, from),
        lt(incident.startedAt, to),
      ),
    )
    .orderBy(desc(incident.startedAt))
    .limit(limit)
    .all();
  return toViews(db, rows);
}

/**
 * The incidents (not maintenance) that were open at some point in [from,
 * to), newest first, at most `limit`, with the monitors each names: what a
 * strip names on its bars.
 */
export function incidentsBetween(
  db: Db,
  pageId: string,
  from: number,
  to: number,
  limit = 200,
): Array<{
  id: string;
  title: string;
  startedAt: number;
  resolvedAt: number | null;
  monitorIds: string[];
  /** The state each named monitor's row was given. */
  impacts: Record<string, IncidentImpact>;
}> {
  const rows = db
    .select({
      id: incident.id,
      title: incident.title,
      startedAt: incident.startedAt,
      resolvedAt: incident.resolvedAt,
      auto: incident.auto,
    })
    .from(incident)
    .where(
      and(
        eq(incident.pageId, pageId),
        eq(incident.kind, "incident"),
        publicOnly(false),
        lt(incident.startedAt, to),
        or(isNull(incident.resolvedAt), gt(incident.resolvedAt, from)),
      ),
    )
    .orderBy(desc(incident.startedAt))
    .limit(limit)
    .all();
  if (rows.length === 0) return [];
  const links = db
    .select({
      incidentId: incidentMonitor.incidentId,
      monitorId: incidentMonitor.monitorId,
      impact: incidentMonitor.impact,
    })
    .from(incidentMonitor)
    .where(
      inArray(
        incidentMonitor.incidentId,
        rows.map((r) => r.id),
      ),
    )
    .all();
  return rows.flatMap(({ auto, ...r }) => {
    const mine = links.filter((l) => l.incidentId === r.id);
    // An automatic incident whose monitor was deleted has lost its link;
    // it was about that monitor, never the whole page.
    if (auto && mine.length === 0) return [];
    return [
      {
        ...r,
        monitorIds: mine.map((l) => l.monitorId),
        impacts: Object.fromEntries(
          mine.map((l) => [l.monitorId, l.impact ?? "none"]),
        ),
      },
    ];
  });
}

/** Every incident on a page, newest first, for the dashboard. With `openOnly`, just what is unresolved. */
export function allIncidents(
  db: Db,
  pageId: string,
  limit = 100,
  openOnly = false,
  withInternal = true,
): IncidentView[] {
  const rows = db
    .select()
    .from(incident)
    .where(
      and(
        eq(incident.pageId, pageId),
        openOnly ? isNull(incident.resolvedAt) : undefined,
        publicOnly(withInternal),
      ),
    )
    .orderBy(desc(incident.startedAt))
    .limit(limit)
    .all();
  return toViews(db, rows);
}

/**
 * A page's maintenance windows that end after `since`, planned ones
 * included, soonest first, at most `limit`: what its calendar holds.
 */
export function maintenanceWindows(
  db: Db,
  pageId: string,
  since: number,
  limit = 500,
): IncidentView[] {
  const rows = db
    .select()
    .from(incident)
    .where(
      and(
        eq(incident.pageId, pageId),
        eq(incident.kind, "maintenance"),
        or(gte(incident.endsAt, since), gte(incident.resolvedAt, since)),
      ),
    )
    .orderBy(incident.startedAt)
    .limit(limit)
    .all();
  return toViews(db, rows);
}

/** One incident by id; with `pageId`, only if it is on that page. */
export function incidentView(
  db: Db,
  id: string,
  pageId?: string,
  /** For the public incident page: an internal one is not there. */
  publicView = false,
): IncidentView | undefined {
  const row = db
    .select()
    .from(incident)
    .where(
      and(
        eq(incident.id, id),
        pageId === undefined ? undefined : eq(incident.pageId, pageId),
        publicOnly(!publicView),
      ),
    )
    .get();
  return row ? toViews(db, [row])[0] : undefined;
}

/** Whether a maintenance window has ended, by clock or by hand. */
export function maintenanceOver(view: IncidentView, now: number): boolean {
  return (
    view.resolvedAt !== null || (view.endsAt !== null && view.endsAt <= now)
  );
}

/** "Scheduled", "In progress" or "Completed" for a maintenance window. */
export function maintenancePhase(
  view: IncidentView,
  now: number,
): "scheduled" | "in-progress" | "completed" {
  if (maintenanceOver(view, now)) return "completed";
  return view.startedAt <= now ? "in-progress" : "scheduled";
}
