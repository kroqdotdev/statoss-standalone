import { serverLimits } from "./server-limits";
import { asc, eq, inArray } from "drizzle-orm";
import { cache } from "react";
import { getDrizzle, getSqlite } from "@/db";
import { app, statusPage, user } from "@/db/schema";
import { isVisiblePage } from "./page-visibility";
import { unacknowledgedCount } from "./alert-records";
import type { AppMarkData } from "./app-mark";
import { teamMonitorStates, type TeamMonitorState } from "./checks";
import { formatCount, pluralize } from "./format";
import { FRESH_MS } from "./errors-sync";
import { activeMaintenance, maintenanceUntil } from "./incidents";
import { activeMonitorsByUser } from "./limits";
import { onCallOn } from "./on-call";
import { markerOf, teamProjects } from "./projects";
import { bucketSeries, type Bucket } from "./queries";
import { RANGES } from "./ranges";
import { scheduleShifts, teamSchedules } from "./schedules";

/**
 * What the dashboard's frame shows on every page: each project in the
 * sidebar with its state and its issues to review, and the pulse band
 * across the top (the last day of every monitor, what is wrong now, who is
 * on call).
 */

/**
 * A page in the sidebar, by its worst monitor: of those checked,
 * and not counting the ones in a maintenance window, which the page says
 * only when no other is left.
 */
export type PageState =
  "down" | "slow" | "up" | "none" | "paused" | "maintenance";

export interface ShellPage {
  id: string;
  name: string;
  state: PageState;
}

/**
 * A project in the sidebar: its mark, the worst of its pages' states, and
 * what it holds, so an address of a page or an app says whose it is.
 */
export interface ShellProject {
  id: string;
  name: string;
  mark: AppMarkData;
  /** The worst of its pages' states; "none" with no page. */
  state: PageState;
  /** Its apps' issues waiting for review; 0 where the team has no errors. */
  review: number;
  /** Its status pages, by name. */
  pages: ShellPage[];
  /**
   * Its on-call page (src/lib/on-call-page.ts) when it has one: on-call's
   * alerts are on it, but it is not a status page and is not in `pages`.
   */
  onCallPageId: string | null;
  /** Its apps' ids. */
  apps: string[];
}

/** One ten-minute slot of the band: failed, timed out, slow, up, or no checks. */
export type Slot = "f" | "t" | "s" | "u" | "n";

export interface Trouble {
  monitorId: string;
  name: string;
  pageId: string;
  since: number;
}

/** A monitor inside a maintenance window, whose stored state is held. */
export interface Held {
  monitorId: string;
  name: string;
  pageId: string;
  /** When the window ends. */
  until: number;
}

export interface OnCallNow {
  name: string;
  /** When their turn ends, if it ends in the next two weeks. */
  until: number | null;
  schedule: string;
}

export interface Pulse {
  /** 144 slots, oldest first, ten minutes each. */
  slots: Slot[];
  /** Monitors counted: checked ones on the pages the limit keeps active. */
  monitors: number;
  /** Counted monitors with no result yet, not in a window. */
  waiting: number;
  /** Counted monitors inside a maintenance window now, soonest end first. */
  maintenance: Held[];
  /** Down and slow ones leave out those in a window, whose state is held. */
  down: Trouble[];
  slow: Trouble[];
  /** Open alerts nobody has acknowledged, as the Alerts tab counts them; null without on-call. */
  unacknowledged: number | null;
  /** Who is on call now, one per schedule; null without on-call. */
  onCall: OnCallNow[] | null;
}

export interface Shell {
  /** Every project of the team, by name. */
  projects: ShellProject[];
  pages: ShellPage[];
  pulse: Pulse;
  /** When it was read, and every monitor's state: for the home page, on the server only. */
  now: number;
  states: TeamMonitorState[];
  /** The checked monitors on active pages that are checked. */
  counted: TeamMonitorState[];
}

export const SLOTS = 144;
const SLOT_MS = 10 * 60 * 1000;
const RANK: Record<Slot, number> = { n: 0, u: 1, s: 2, t: 3, f: 4 };
export const STRIP_TTL_MS = 60 * 1000;

/** A five-minute bucket as a slot. */
export function slotOf(b: Bucket): Slot {
  if (b.total === 0) return "n";
  const failed = b.total - b.up;
  if (failed > 0) return failed === b.timeouts ? "t" : "f";
  return b.slow > 0 ? "s" : "u";
}

/** The worse of two slots. */
export function worse(a: Slot, b: Slot): Slot {
  return RANK[b] > RANK[a] ? b : a;
}

/**
 * The band's strip: every monitor's last day in ten-minute slots, each
 * the worst any monitor had then. Slots are aligned to the clock, so the
 * buckets of different monitors fall in the same ones.
 */
export function stripOf(series: Bucket[][], now: number): Slot[] {
  const end = Math.floor(now / SLOT_MS) * SLOT_MS + SLOT_MS;
  const start = end - SLOTS * SLOT_MS;
  const slots: Slot[] = Array.from({ length: SLOTS }, () => "n");
  for (const buckets of series)
    for (const b of buckets) {
      const i = Math.floor((b.ts - start) / SLOT_MS);
      if (i < 0 || i >= SLOTS) continue;
      slots[i] = worse(slots[i], slotOf(b));
    }
  return slots;
}

// The strip reads a day of checks for every monitor, so it is kept a
// minute per team; the states beside it are read fresh on every page.
const g = globalThis as typeof globalThis & {
  __statossStrips?: Map<string, { at: number; key: string; slots: Slot[] }>;
};
const strips = (g.__statossStrips ??= new Map());

function cachedStrip(teamId: string, ids: string[], now: number): Slot[] {
  const key = ids.join(",");
  const hit = strips.get(teamId);
  if (hit && hit.key === key && now - hit.at < STRIP_TTL_MS) return hit.slots;
  const sqlite = getSqlite();
  const slots = stripOf(
    ids.map((id) => bucketSeries(sqlite, id, RANGES["24h"], now)),
    now,
  );
  // A box with many teams keeps the ones seen lately.
  if (strips.size >= 2000) strips.clear();
  strips.set(teamId, { at: now, key, slots });
  return slots;
}

export function pageState(
  counted: TeamMonitorState[],
  held: Set<string>,
  paused: boolean,
  /** Monitors past the server's limit, not checked. */
  pausedMonitors: number,
): PageState {
  if (paused) return "paused";
  if (counted.length === 0) return pausedMonitors > 0 ? "paused" : "none";
  const live = counted.filter((m) => !held.has(m.id));
  if (live.length === 0) return "maintenance";
  if (live.some((m) => m.status === "down")) return "down";
  if (live.some((m) => m.status === "slow")) return "slow";
  if (live.every((m) => m.status === null)) return "none";
  return "up";
}

/** A project's state from its pages': the first of these that any page has. */
const WORST: PageState[] = [
  "down",
  "slow",
  "maintenance",
  "up",
  "paused",
  "none",
];

export function worstState(states: PageState[]): PageState {
  return WORST.find((s) => states.includes(s)) ?? "none";
}

/**
 * Issues waiting for review, per project, in one statement: unresolved,
 * new or come back, and not marked reviewed, as the issues list's For
 * review tab counts them. Read from the team's own apps by the index that
 * starts with the app, so a page view never walks other teams' issues
 * (the planner, left to itself, starts from every team's fresh ones).
 */
function reviewByProject(
  apps: Array<{ id: string; projectId: string | null }>,
  now: number,
): Map<string, number> {
  const out = new Map<string, number>();
  if (apps.length === 0) return out;
  const rows = getSqlite()
    .prepare(
      `SELECT app_id AS appId, count(*) AS n
       FROM issue INDEXED BY issue_app_status_idx
       WHERE app_id IN (${apps.map(() => "?").join(",")})
         AND status = 'unresolved'
         AND reviewed_at IS NULL
         AND substatus IN ('new', 'regressed')
         AND substatus_at >= ?
       GROUP BY app_id`,
    )
    .all(...apps.map((a) => a.id), now - FRESH_MS) as Array<{
    appId: string;
    n: number;
  }>;
  const project = new Map(apps.map((a) => [a.id, a.projectId ?? ""]));
  for (const r of rows) {
    const id = project.get(r.appId) ?? "";
    out.set(id, (out.get(id) ?? 0) + r.n);
  }
  return out;
}

/**
 * Of the counted monitors, how many are up, how many have not had a first
 * check and how many sit in a maintenance window: what the band and Now
 * say about the ones that need nothing.
 */
export function calmOf(
  p: Pick<Pulse, "monitors" | "waiting" | "maintenance" | "down" | "slow">,
): {
  up: number;
  waiting: number;
  maintenance: number;
  /** Whether at least one has a state and none is down or slow. */
  calm: boolean;
} {
  const trouble = p.down.length + p.slow.length;
  return {
    up: p.monitors - p.waiting - p.maintenance.length - trouble,
    waiting: p.waiting,
    maintenance: p.maintenance.length,
    calm: trouble === 0 && p.monitors > p.waiting,
  };
}

/**
 * What the counted monitors that need nothing are doing, as the sentence
 * after "Nothing needs you." on Now; empty when there are none.
 */
export function restWords(pulse: Pulse): string {
  const { up, waiting, maintenance } = calmOf(pulse);
  const all = pulse.monitors;
  if (all === 0) return "";
  if (up === all)
    return all === 1
      ? " The monitor is up."
      : ` All ${formatCount(all)} monitors are up.`;
  const parts: string[] = [];
  if (up > 0)
    parts.push(`${formatCount(up)} of ${formatCount(all)} monitors up`);
  // The first part names what is counted: "2 monitors in maintenance".
  const many = (n: number) =>
    parts.length === 0 ? pluralize(n, "monitor") : formatCount(n);
  if (maintenance > 0) parts.push(`${many(maintenance)} in maintenance`);
  if (waiting > 0) parts.push(`${many(waiting)} waiting for a first check`);
  return ` ${parts.join(", ")}.`;
}

function onCallNow(teamId: string, now: number): OnCallNow[] {
  const db = getDrizzle();
  const out: Array<{ userId: string; until: number | null; schedule: string }> =
    [];
  for (const s of teamSchedules(db, teamId)) {
    const shifts = scheduleShifts(db, s, now, now + 14 * 24 * 3600 * 1000);
    const current = shifts.find((x) => x.start <= now && x.end > now);
    if (!current) continue;
    // A turn that carries on into the next shift for the same person ends
    // at the end of both.
    let until = current.end;
    for (const x of shifts)
      if (x.start === until && x.userId === current.userId) until = x.end;
    out.push({ userId: current.userId, until, schedule: s.name });
  }
  if (out.length === 0) return [];
  const names = new Map(
    db
      .select({ id: user.id, name: user.name, email: user.email })
      .from(user)
      .where(
        inArray(
          user.id,
          out.map((o) => o.userId),
        ),
      )
      .all()
      .map((u) => [u.id, u.name || u.email]),
  );
  return out.map((o) => ({
    name: names.get(o.userId) ?? "Someone",
    until: o.until,
    schedule: o.schedule,
  }));
}

export function shellOf(teamId: string, now: number): Shell {
  const db = getDrizzle();
  const rows = db
    .select({
      id: statusPage.id,
      name: statusPage.name,
      projectId: statusPage.projectId,
      internal: statusPage.internal,
    })
    .from(statusPage)
    .where(eq(statusPage.userId, teamId))
    .orderBy(asc(statusPage.name))
    .all();
  // A project's on-call page is no status page: the sidebar, the band and
  // the states leave it out; its alerts still count as unacknowledged.
  const pages = rows.filter(isVisiblePage);
  const onCallPages = rows.filter((p) => !isVisiblePage(p));
  const active = activeMonitorsByUser(db, teamId, serverLimits());
  const states = teamMonitorStates(getSqlite(), teamId);
  const counted = states.filter(
    (m) => m.type !== "component" && active.get(m.pageId)?.has(m.id),
  );
  // A check inside a window is stored but leaves the monitor's state as it
  // was, so a monitor that was down when the window opened still reads
  // down. It reads as in maintenance instead, as its row on the page does.
  const windows = activeMaintenance(db, now);
  const held = new Map<string, number>();
  for (const m of counted) {
    const until = maintenanceUntil(windows, m.pageId, m.id);
    if (until !== null) held.set(m.id, until);
  }
  const heldIds = new Set(held.keys());
  const byPage = new Map<string, TeamMonitorState[]>();
  for (const m of counted)
    byPage.set(m.pageId, [...(byPage.get(m.pageId) ?? []), m]);
  const trouble = (status: "down" | "slow"): Trouble[] =>
    counted
      .filter((m) => m.status === status && !held.has(m.id))
      .map((m) => ({
        monitorId: m.id,
        name: m.name,
        pageId: m.pageId,
        since: m.since ?? now,
      }))
      .sort((a, b) => a.since - b.since);
  const oncall = onCallOn();
  const unacknowledged =
    oncall && rows.length > 0
      ? unacknowledgedCount(
          db,
          rows.map((p) => p.id),
        )
      : null;
  const shellPages = pages.map((p) => ({
    id: p.id,
    name: p.name,
    projectId: p.projectId,
    state: pageState(
      byPage.get(p.id) ?? [],
      heldIds,
      !active.has(p.id),
      states.filter(
        (m) =>
          m.pageId === p.id &&
          m.type !== "component" &&
          !active.get(p.id)?.has(m.id),
      ).length,
    ),
  }));
  const projects = teamProjects(db, teamId);
  const marks = markerOf(projects);
  const apps = db
    .select({ id: app.id, projectId: app.projectId })
    .from(app)
    .where(eq(app.teamId, teamId))
    .orderBy(asc(app.name), asc(app.createdAt))
    .all();
  const review =
    projects.length > 0 && true
      ? reviewByProject(apps, now)
      : new Map<string, number>();
  return {
    now,
    states,
    counted,
    projects: projects.map((p) => {
      const own = shellPages
        .filter((page) => page.projectId === p.id)
        .map(({ id, name, state }) => ({ id, name, state }));
      return {
        id: p.id,
        name: p.name,
        mark: marks.ofProject(p),
        state: worstState(own.map((page) => page.state)),
        review: review.get(p.id) ?? 0,
        pages: own,
        onCallPageId:
          onCallPages.find((page) => page.projectId === p.id)?.id ?? null,
        apps: apps.filter((a) => a.projectId === p.id).map((a) => a.id),
      };
    }),
    pages: shellPages.map(({ id, name, state }) => ({ id, name, state })),
    pulse: {
      slots:
        counted.length > 0
          ? cachedStrip(
              teamId,
              counted.map((m) => m.id),
              now,
            )
          : [],
      monitors: counted.length,
      waiting: counted.filter((m) => m.status === null && !held.has(m.id))
        .length,
      maintenance: counted
        .filter((m) => held.has(m.id))
        .map((m) => ({
          monitorId: m.id,
          name: m.name,
          pageId: m.pageId,
          until: held.get(m.id)!,
        }))
        .sort((a, b) => a.until - b.until),
      down: trouble("down"),
      slow: trouble("slow"),
      unacknowledged,
      onCall: oncall ? onCallNow(teamId, now) : null,
    },
  };
}

/**
 * The frame read once per request: the layout and the home page under it
 * share it.
 */
export const shellFor = cache((teamId: string): Shell =>
  shellOf(teamId, Date.now()),
);
