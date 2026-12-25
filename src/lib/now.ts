import { and, desc, eq, gte, inArray, isNull, ne, or } from "drizzle-orm";
import { getDrizzle, getSqlite, type Db } from "@/db";
import {
  alert,
  app,
  deploy,
  incident,
  incidentMonitor,
  incidentUpdate,
  issue,
  project,
  statusPage,
  user,
} from "@/db/schema";
import { latestCheck, type TeamMonitorState } from "./checks";
import { formatDuration } from "./format";
import type { AppMarkData } from "./app-mark";
import { levelOf } from "./app-schema";
import { colorValue } from "./schema-colors";
import { shortId } from "./issues";
import { onCallOn } from "./on-call";
import { placeName } from "./on-call-place";
import { teamMarker } from "./projects";
import { alertRows, type AlertRow } from "./on-call-views";
import { failureRuns, teamWindowTotals } from "./queries";
import { scheduleShifts, teamSchedules } from "./schedules";
import { STRIP_TTL_MS, type Shell } from "./shell";

/**
 * The dashboard's home: what needs someone now across monitors, on-call
 * and issues, worst first; the last day's events in order; who is on
 * call; and each page's day.
 */

const DAY_MS = 24 * 3600 * 1000;
const HOUR_MS = 3600 * 1000;

/** Whose a need or a line of the day is: its page's project, or its app's. */
export interface NowProject {
  id: string;
  name: string;
  mark: AppMarkData;
}

export interface NeedMonitor {
  kind: "monitor";
  /** Its status page's project; null for a page not in one yet. */
  project: NowProject | null;
  status: "down" | "slow";
  monitorId: string;
  name: string;
  pageId: string;
  pageName: string;
  since: number;
  /** "HTTP 503", the error, or the response time when slow. */
  reading: string | null;
  /** The open alert for this outage, which the row's buttons act on. */
  alert: AlertRow | null;
  incident: { id: string; title: string; status: string } | null;
}

export interface NeedAlert {
  kind: "alert";
  /** Its status page's project. */
  project: NowProject | null;
  row: AlertRow;
  pageName: string;
}

export interface NeedIssue {
  kind: "issue";
  /** Its app's project. */
  project: NowProject | null;
  id: string;
  shortId: string;
  title: string;
  culprit: string;
  appName: string;
  appId: string;
  appMark: AppMarkData;
  level: { label: string; color: string; like: string };
  regressed: boolean;
  since: number;
  timesSeen: number;
  release: string;
}

export type Need = NeedMonitor | NeedAlert | NeedIssue;

export interface NowEvent {
  at: number;
  tone: "fail" | "slow" | "up" | "plum" | "none";
  text: string;
  detail?: string;
  href?: string;
  /** Whose it is; null for the team's own, such as a turn on call. */
  project: NowProject | null;
}

/** A line of the day before its project is looked up: the page it is about. */
type Line = Omit<NowEvent, "project"> & { pageId: string | null };

/** One project's needs on Now. */
export interface NeedBlock {
  project: NowProject | null;
  needs: Need[];
}

/**
 * How bad a need is, worst first: a monitor down, an alert nobody has
 * acknowledged, a monitor slow, an issue, an alert someone has taken.
 */
export function needRank(n: Need): number {
  if (n.kind === "monitor") return n.status === "down" ? 0 : 2;
  if (n.kind === "alert") return n.row.status === "triggered" ? 1 : 4;
  return 3;
}

/**
 * The needs in blocks, one per project: the block with the worst need
 * first, blocks that tie in the order their first need has in the list,
 * and inside a block the list's own order.
 */
export function groupNeeds(needs: Need[]): NeedBlock[] {
  const blocks = new Map<string, NeedBlock & { worst: number }>();
  for (const n of needs) {
    const key = n.project?.id ?? "";
    const block = blocks.get(key);
    if (block) {
      block.needs.push(n);
      block.worst = Math.min(block.worst, needRank(n));
    } else
      blocks.set(key, { project: n.project, needs: [n], worst: needRank(n) });
  }
  // The sort is stable: a tie keeps the order of first appearance.
  return [...blocks.values()]
    .sort((a, b) => a.worst - b.worst)
    .map(({ project, needs }) => ({ project, needs }));
}

/** Each page's and each app's project, from the frame's own reading. */
function projectsOf(shell: Shell): {
  ofPage: Map<string, NowProject>;
  ofApp: Map<string, NowProject>;
} {
  const ofPage = new Map<string, NowProject>();
  const ofApp = new Map<string, NowProject>();
  for (const p of shell.projects) {
    const own = { id: p.id, name: p.name, mark: p.mark };
    for (const page of p.pages) ofPage.set(page.id, own);
    if (p.onCallPageId) ofPage.set(p.onCallPageId, own);
    for (const id of p.apps) ofApp.set(id, own);
  }
  return { ofPage, ofApp };
}

export interface OnCallLine {
  schedule: string;
  scheduleId: string;
  now: { name: string; until: number } | null;
  next: { name: string; at: number } | null;
}

export interface NowPage {
  id: string;
  name: string;
  state: Shell["pages"][number]["state"];
  up: number;
  total: number;
}

export interface NowData {
  needs: Need[];
  events: NowEvent[];
  onCall: OnCallLine[] | null;
  pages: NowPage[];
}

/** What a monitor's latest check says, briefly. */
function readingOf(monitorId: string, status: "down" | "slow"): string | null {
  const c = latestCheck(getSqlite(), monitorId);
  if (!c) return null;
  if (status === "slow")
    return c.latencyMs !== null
      ? `${Math.round(c.latencyMs).toLocaleString("en-US")} ms`
      : null;
  if (c.statusCode !== null && c.statusCode > 0) return `HTTP ${c.statusCode}`;
  return c.error ? c.error.slice(0, 80) : null;
}

function names(ids: string[]): Map<string, string> {
  if (ids.length === 0) return new Map();
  return new Map(
    getDrizzle()
      .select({ id: user.id, name: user.name, email: user.email })
      .from(user)
      .where(inArray(user.id, [...new Set(ids)]))
      .all()
      .map((u) => [u.id, u.name || u.email]),
  );
}

/** The newest outages read per monitor, and the events a timeline keeps of all of them. */
const RUNS_PER_MONITOR = 3;
const OUTAGE_EVENTS = 10;
/** The lines a timeline shows. */
export const DAY_EVENTS = 14;

/**
 * The last day's outages that are over, as events: went down and came
 * back, from the failure runs of each checked monitor, as its page lists
 * them. A monitor that is down now has its row from its state instead, and
 * one failed check does not make a monitor down.
 */
function outageEvents(
  counted: TeamMonitorState[],
  since: number,
  now: number,
): Line[] {
  const sqlite = getSqlite();
  const out: Line[] = [];
  for (const m of counted) {
    // Read from an hour before the day, so that an outage cut by its start
    // is seen to have begun before it and is not told as going down then.
    const runs = failureRuns(sqlite, m.id, since - HOUR_MS, now + 1)
      .filter((run) => run.checks >= 2 && !run.ongoing)
      .slice(0, RUNS_PER_MONITOR);
    for (const run of runs) {
      if (run.startTs >= since)
        out.push({
          at: run.startTs,
          tone: "fail",
          text: `${m.name} went down`,
          href: `/app/${m.pageId}`,
          pageId: m.pageId,
        });
      if (run.recoveredTs !== null && run.recoveredTs >= since)
        out.push({
          at: run.recoveredTs,
          tone: "up",
          text: `${m.name} came back`,
          detail: `after ${formatDuration(run.recoveredTs - run.startTs)}`,
          href: `/app/${m.pageId}`,
          pageId: m.pageId,
        });
    }
  }
  // Every one is kept, newest first: a timeline takes the newest of its own.
  return out.sort((a, b) => b.at - a.at);
}

interface Day {
  /** Checks and passes of each checked monitor over the last day. */
  totals: Map<string, { up: number; total: number }>;
  outages: Line[];
}

// The day's totals and outages read every check of the day, so they are
// kept a minute per team beside the strip; the states are read fresh.
const g = globalThis as typeof globalThis & {
  __statossDays?: Map<string, { at: number; key: string; day: Day }>;
};
const days = (g.__statossDays ??= new Map());

function cachedDay(teamId: string, shell: Shell, now: number): Day {
  // The monitors, those checked, those down now and those with no
  // state yet: an outage that ends, or a first check, is read again at once,
  // not a minute later.
  const ids = (list: Array<{ id: string }>) => list.map((m) => m.id).join(",");
  const key = [
    ids(shell.states.filter((m) => m.type !== "component")),
    ids(shell.counted),
    ids(shell.counted.filter((m) => m.status === "down")),
    ids(shell.counted.filter((m) => m.status === null)),
  ].join("|");
  const hit = days.get(teamId);
  if (hit && hit.key === key && now - hit.at < STRIP_TTL_MS) return hit.day;
  const day: Day = {
    totals: teamWindowTotals(getSqlite(), teamId, now - DAY_MS, now + 1),
    outages: outageEvents(shell.counted, now - DAY_MS, now),
  };
  // A box with many teams keeps the ones seen lately.
  if (days.size >= 2000) days.clear();
  days.set(teamId, { at: now, key, day });
  return day;
}

/**
 * The open alerts on `pageIds`, and by monitor the one an outage has, so
 * that a monitor's outage and its alert make one row. One held by
 * maintenance waits for its window and needs nobody yet.
 */
export function openAlerts(
  db: Db,
  pageIds: string[],
): { open: AlertRow[]; byMonitor: Map<string, AlertRow> } {
  const open = (
    pageIds.length > 0 ? alertRows(db, pageIds, "open") : []
  ).filter((a) => !a.held);
  const byMonitor = new Map<string, AlertRow>();
  if (open.length > 0) {
    const withMonitor = db
      .select({ id: alert.id, monitorId: alert.monitorId })
      .from(alert)
      .where(
        inArray(
          alert.id,
          open.map((a) => a.id),
        ),
      )
      .all();
    const byId = new Map(open.map((a) => [a.id, a]));
    for (const w of withMonitor)
      if (w.monitorId && byId.has(w.id))
        byMonitor.set(w.monitorId, byId.get(w.id)!);
  }
  return { open, byMonitor };
}

/** The open alerts no outage row tells, the ones nobody has taken first. */
export function aloneAlerts(open: AlertRow[], taken: Set<string>): AlertRow[] {
  return open
    .filter((a) => !taken.has(a.id))
    .sort(
      (a, b) =>
        Number(a.status !== "triggered") - Number(b.status !== "triggered") ||
        b.createdAt - a.createdAt,
    );
}

export function nowOf(teamId: string, shell: Shell, now: number): NowData {
  const db = getDrizzle();
  // Status pages and on-call pages: an on-call page's alerts are named by
  // its project (src/lib/on-call-place.ts).
  const pageRows = db
    .select({
      id: statusPage.id,
      name: statusPage.name,
      internal: statusPage.internal,
      projectId: statusPage.projectId,
      projectName: project.name,
    })
    .from(statusPage)
    .leftJoin(project, eq(project.id, statusPage.projectId))
    .where(eq(statusPage.userId, teamId))
    .all();
  const pageName = new Map(pageRows.map((p) => [p.id, placeName(p)]));
  const pageIds = pageRows.map((p) => p.id);
  const oncall = onCallOn();
  const day = cachedDay(teamId, shell, now);
  const whose = projectsOf(shell);

  const { open, byMonitor: openByMonitor } = openAlerts(
    db,
    oncall ? pageIds : [],
  );

  const monitorIds = [...shell.pulse.down, ...shell.pulse.slow].map(
    (t) => t.monitorId,
  );
  const incidents =
    monitorIds.length === 0
      ? []
      : db
          .select({
            monitorId: incidentMonitor.monitorId,
            id: incident.id,
            title: incident.title,
            status: incident.status,
          })
          .from(incidentMonitor)
          .innerJoin(incident, eq(incident.id, incidentMonitor.incidentId))
          .where(
            and(
              inArray(incidentMonitor.monitorId, monitorIds),
              isNull(incident.resolvedAt),
              eq(incident.kind, "incident"),
            ),
          )
          .all();
  const incidentOf = new Map(incidents.map((i) => [i.monitorId, i]));

  const monitorNeed = (
    t: Shell["pulse"]["down"][number],
    status: "down" | "slow",
  ): NeedMonitor => {
    const inc = incidentOf.get(t.monitorId);
    return {
      kind: "monitor",
      project: whose.ofPage.get(t.pageId) ?? null,
      status,
      monitorId: t.monitorId,
      name: t.name,
      pageId: t.pageId,
      pageName: pageName.get(t.pageId) ?? "A page",
      since: t.since,
      reading: readingOf(t.monitorId, status),
      alert: openByMonitor.get(t.monitorId) ?? null,
      incident: inc
        ? { id: inc.id, title: inc.title, status: inc.status }
        : null,
    };
  };
  const down = shell.pulse.down.map((t) => monitorNeed(t, "down"));
  const slow = shell.pulse.slow.map((t) => monitorNeed(t, "slow"));
  const taken = new Set(
    [...down, ...slow].flatMap((m) => (m.alert ? [m.alert.id] : [])),
  );
  const alerts: NeedAlert[] = aloneAlerts(open, taken).map((row) => ({
    kind: "alert",
    project: whose.ofPage.get(row.pageId) ?? null,
    row,
    pageName: pageName.get(row.pageId) ?? "A page",
  }));

  const marks = teamMarker(db, teamId);
  // Issues that are new or came back in the last day.
  const issues: NeedIssue[] = db
    .select({
      id: issue.id,
      num: issue.num,
      title: issue.title,
      culprit: issue.culprit,
      level: issue.level,
      substatus: issue.substatus,
      substatusAt: issue.substatusAt,
      firstSeen: issue.firstSeen,
      timesSeen: issue.timesSeen,
      release: issue.lastRelease,
      appName: app.name,
      appId: app.id,
      appNum: app.num,
      projectId: app.projectId,
      slug: app.slug,
    })
    .from(issue)
    .innerJoin(app, eq(app.id, issue.appId))
    .where(
      and(
        eq(app.teamId, teamId),
        eq(issue.status, "unresolved"),
        ne(issue.priority, "low"),
        or(
          gte(issue.firstSeen, now - DAY_MS),
          and(
            eq(issue.substatus, "regressed"),
            gte(issue.substatusAt, now - DAY_MS),
          ),
        ),
      ),
    )
    .orderBy(desc(issue.timesSeen))
    .limit(3)
    .all()
    .map((i) => ({
      kind: "issue",
      project: whose.ofApp.get(i.appId) ?? null,
      id: i.id,
      shortId: shortId(i.slug, i.num),
      title: i.title,
      culprit: i.culprit,
      appName: i.appName,
      appId: i.appId,
      appMark: marks.ofApp({
        name: i.appName,
        num: i.appNum,
        projectId: i.projectId,
      }),
      level: (() => {
        const l = levelOf(db, i.appId, i.level);
        return { label: l.label, color: colorValue(l.color), like: l.like };
      })(),
      regressed: i.substatus === "regressed",
      since: i.substatus === "regressed" ? i.substatusAt : i.firstSeen,
      timesSeen: i.timesSeen,
      release: i.release,
    }));

  return {
    needs: [
      ...down,
      ...alerts.filter((a) => a.row.status === "triggered"),
      ...slow,
      ...issues,
      ...alerts.filter((a) => a.row.status !== "triggered"),
    ],
    events: eventsOf(
      teamId,
      shell,
      day.outages.slice(0, OUTAGE_EVENTS),
      pageIds,
      now,
      oncall,
      true,
    ).slice(0, DAY_EVENTS),
    onCall: oncall ? onCallLines(teamId, now) : null,
    pages: shell.pages.map((p) => {
      let up = 0;
      let total = 0;
      for (const m of shell.states)
        if (m.pageId === p.id) {
          up += day.totals.get(m.id)?.up ?? 0;
          total += day.totals.get(m.id)?.total ?? 0;
        }
      return { ...p, up, total };
    }),
  };
}

/**
 * The day's totals: checks and passes of each checked monitor of the team
 * over the last day, kept a minute as Now keeps them.
 */
export function dayTotals(
  teamId: string,
  shell: Shell,
  now: number,
): Map<string, { up: number; total: number }> {
  return cachedDay(teamId, shell, now).totals;
}

/**
 * The last day on some of the team's pages, newest first, as Now's
 * timeline tells it: outages, deploys, incident updates and alerts. The
 * turns on call are the team's and are left out.
 */
export function eventsOnPages(
  teamId: string,
  shell: Shell,
  pageIds: string[],
  now: number,
): NowEvent[] {
  const own = new Set(pageIds);
  return eventsOf(
    teamId,
    shell,
    cachedDay(teamId, shell, now)
      .outages.filter((o) => o.pageId !== null && own.has(o.pageId))
      .slice(0, OUTAGE_EVENTS),
    pageIds,
    now,
    onCallOn(),
    false,
  );
}

/** The day's lines on `pageIds`, newest first, each with its project. */
function eventsOf(
  teamId: string,
  shell: Shell,
  outages: Line[],
  pageIds: string[],
  now: number,
  oncall: boolean,
  /** Whether the team's turns on call are told too. */
  turns: boolean,
): NowEvent[] {
  const db = getDrizzle();
  const since = now - DAY_MS;
  const out: Line[] = [];
  if (pageIds.length === 0) return [];
  const own = new Set(pageIds);
  const pageName = new Map(shell.pages.map((p) => [p.id, p.name]));

  out.push(...outages);

  // The monitors checked that are down or slow now; one the limit
  // has paused keeps the state it had and says nothing.
  for (const m of shell.counted) {
    if (!own.has(m.pageId)) continue;
    if (m.since === null || m.since < since) continue;
    if (m.status === "down")
      out.push({
        at: m.since,
        tone: "fail",
        text: `${m.name} went down`,
        href: `/app/${m.pageId}`,
        pageId: m.pageId,
      });
    else if (m.status === "slow")
      out.push({
        at: m.since,
        tone: "slow",
        text: `${m.name} turned slow`,
        href: `/app/${m.pageId}`,
        pageId: m.pageId,
      });
  }

  if (oncall) {
    const rows = db
      .select()
      .from(alert)
      .where(
        and(
          inArray(alert.pageId, pageIds),
          or(
            gte(alert.createdAt, since),
            gte(alert.acknowledgedAt, since),
            gte(alert.resolvedAt, since),
          ),
          isNull(alert.groupedInto),
        ),
      )
      .orderBy(desc(alert.createdAt))
      .limit(30)
      .all();
    for (const a of rows) {
      const href = `/app/${a.pageId}/alerts/${a.id}`;
      if (a.createdAt >= since)
        out.push({
          at: a.createdAt,
          tone: "fail",
          text: `Alert #${a.number} opened`,
          detail: a.summary,
          href,
          pageId: a.pageId,
        });
      if (a.acknowledgedAt !== null && a.acknowledgedAt >= since && !a.snoozed)
        out.push({
          at: a.acknowledgedAt,
          tone: "none",
          text: `Alert #${a.number} acknowledged`,
          detail: a.acknowledgedBy ?? undefined,
          href,
          pageId: a.pageId,
        });
      if (a.resolvedAt !== null && a.resolvedAt >= since)
        out.push({
          at: a.resolvedAt,
          tone: "up",
          text: `Alert #${a.number} resolved`,
          detail: a.resolvedBy ?? undefined,
          href,
          pageId: a.pageId,
        });
    }
  }

  for (const d of db
    .select()
    .from(deploy)
    .where(and(inArray(deploy.pageId, pageIds), gte(deploy.ts, since)))
    .orderBy(desc(deploy.ts))
    .limit(10)
    .all())
    out.push({
      at: d.ts,
      tone: "plum",
      text: `${d.version} deployed`,
      detail: pageName.get(d.pageId),
      href: `/app/${d.pageId}`,
      pageId: d.pageId,
    });

  for (const u of db
    .select({
      at: incidentUpdate.createdAt,
      status: incidentUpdate.status,
      title: incident.title,
      kind: incident.kind,
      id: incident.id,
      pageId: incident.pageId,
    })
    .from(incidentUpdate)
    .innerJoin(incident, eq(incident.id, incidentUpdate.incidentId))
    .where(
      and(
        inArray(incident.pageId, pageIds),
        gte(incidentUpdate.createdAt, since),
      ),
    )
    .orderBy(desc(incidentUpdate.createdAt))
    .limit(10)
    .all())
    out.push({
      at: u.at,
      tone: u.status === "resolved" || u.status === "completed" ? "up" : "none",
      text: `${u.kind === "maintenance" ? "Maintenance" : "Update"} on ${u.title}`,
      detail: u.status.charAt(0).toUpperCase() + u.status.slice(1),
      href: `/app/${u.pageId}/incidents/${u.id}`,
      pageId: u.pageId,
    });

  if (oncall && turns)
    for (const s of teamSchedules(db, teamId)) {
      const shifts = scheduleShifts(db, s, since, now);
      const who = names(shifts.map((x) => x.userId));
      for (const x of shifts)
        if (x.start >= since && x.start <= now)
          out.push({
            at: x.start,
            tone: "up",
            text: `${who.get(x.userId) ?? "Someone"} went on call`,
            detail: s.name,
            href: `/app/on-call/schedules/${s.id}`,
            pageId: null,
          });
    }

  const whose = projectsOf(shell);
  return out
    .sort((a, b) => b.at - a.at)
    .map(({ pageId, ...line }) => ({
      ...line,
      project: (pageId && whose.ofPage.get(pageId)) || null,
    }));
}

function onCallLines(teamId: string, now: number): OnCallLine[] {
  const db = getDrizzle();
  const lines: Array<{
    schedule: string;
    scheduleId: string;
    now: { userId: string; until: number } | null;
    next: { userId: string; at: number } | null;
  }> = [];
  for (const s of teamSchedules(db, teamId)) {
    const shifts = scheduleShifts(db, s, now, now + 14 * DAY_MS);
    const current = shifts.find((x) => x.start <= now && x.end > now) ?? null;
    let until = current?.end ?? 0;
    if (current)
      for (const x of shifts)
        if (x.start === until && x.userId === current.userId) until = x.end;
    const next =
      shifts.find(
        (x) =>
          x.start >= (current ? until : now) && x.userId !== current?.userId,
      ) ?? null;
    lines.push({
      schedule: s.name,
      scheduleId: s.id,
      now: current ? { userId: current.userId, until } : null,
      next: next ? { userId: next.userId, at: next.start } : null,
    });
  }
  const who = names(
    lines.flatMap((l) => [
      ...(l.now ? [l.now.userId] : []),
      ...(l.next ? [l.next.userId] : []),
    ]),
  );
  return lines.map((l) => ({
    schedule: l.schedule,
    scheduleId: l.scheduleId,
    now: l.now
      ? { name: who.get(l.now.userId) ?? "Someone", until: l.now.until }
      : null,
    next: l.next
      ? { name: who.get(l.next.userId) ?? "Someone", at: l.next.at }
      : null,
  }));
}
