import { and, count, desc, eq, gte, inArray, ne, or } from "drizzle-orm";
import type { FigureChange } from "@/components/app/charts/Figure";
import { getDrizzle, getSqlite } from "@/db";
import { issue, type App } from "@/db/schema";
import { chartWindow } from "./app-dashboard";
import type { AlertRow } from "./on-call-views";
import { onCallOn } from "./on-call";
import { clickhouse } from "./clickhouse";
import { formatCount, joinPlaces, uptimePercent } from "./format";
import { shortId } from "./issues";
import {
  aloneAlerts,
  dayTotals,
  eventsOnPages,
  openAlerts,
  type NowEvent,
  type NowProject,
} from "./now";
import { projectApps } from "./projects";
import { teamHourTotals } from "./queries";
import { newestReleases } from "./releases";
import type { Shell } from "./shell";
import { PAGE_CACHE_MS, widgetCache } from "./ttl-cache";
import { runAppLevels, type AppLevels } from "./widgets";

/**
 * A project's overview: how its monitors are in one sentence, the day's
 * figures, its apps with their two weeks of events, each page's checks and
 * the last day's events. The states come from the frame's own reading
 * (the shell), the checks from the minute's totals Now keeps; events and
 * log lines are in ClickHouse, and what cannot be read there is null, never
 * an error.
 */

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Lines the project's timeline tells at most. */
export const PROJECT_EVENTS = 30;

/** Names said one by one before the rest are counted. */
const NAMED = 3;

export interface MonitorWords {
  /** Names of the monitors down, slow, waiting for a first check, and in a window. */
  down: string[];
  slow: string[];
  waiting: string[];
  maintenance: string[];
  /** The monitors that are checked. */
  total: number;
  /** Monitors past the server's limit, which are not checked. */
  paused: number;
}

/** "Checkout is", "A and B are", "A, B, C and 4 more are". */
function subject(names: string[]): string {
  const said =
    names.length > NAMED + 1
      ? [...names.slice(0, NAMED), `${formatCount(names.length - NAMED)} more`]
      : names;
  return `${joinPlaces(said)} ${names.length === 1 ? "is" : "are"}`;
}

/**
 * What is wrong with a project's monitors, by name, and how many are not:
 * "Checkout is down. Dashboard is slow. The other 6 are up.", as a status
 * page's own overview says it. "All 5 monitors are up." with nothing wrong, and
 * null with no monitor.
 */
export function monitorSentence(m: MonitorWords): string | null {
  if (m.total === 0)
    return m.paused > 0 ? "Paused by the server's monitor limit." : null;
  const parts: string[] = [];
  if (m.down.length > 0) parts.push(`${subject(m.down)} down.`);
  if (m.slow.length > 0) parts.push(`${subject(m.slow)} slow.`);
  if (m.maintenance.length > 0)
    parts.push(`${subject(m.maintenance)} in maintenance.`);
  const rest =
    m.total -
    m.down.length -
    m.slow.length -
    m.maintenance.length -
    m.waiting.length;
  // A monitor with no result yet is named as waiting, never counted as up.
  if (m.waiting.length > 0)
    parts.push(
      rest === 0 && parts.length === 0
        ? "Waiting for a first check."
        : `${subject(m.waiting)} waiting for a first check.`,
    );
  if (parts.length === 0)
    parts.push(
      m.total === 1
        ? "The monitor is up."
        : `All ${formatCount(m.total)} monitors are up.`,
    );
  else if (rest > 0)
    parts.push(
      rest === 1
        ? "The other monitor is up."
        : `The other ${formatCount(rest)} are up.`,
    );
  if (m.paused > 0)
    parts.push(
      `${formatCount(m.paused)} ${m.paused === 1 ? "is" : "are"} paused by the server's monitor limit.`,
    );
  return parts.join(" ");
}

/**
 * Events in the last 24 hours and in the 24 before them, from the apps'
 * charts: the bars are whole parts of a day and end now, so the last
 * day's worth of bars is the last day.
 */
export function errorDays(read: Iterable<Pick<AppLevels, "levels">>): {
  day: number;
  before: number;
} {
  let day = 0;
  let before = 0;
  for (const { levels } of read) {
    const per = Math.max(1, Math.round(DAY_MS / levels.bucketMs));
    for (const s of levels.series) {
      const n = s.points.length;
      for (let i = Math.max(0, n - 2 * per); i < n; i++)
        if (i >= n - per) day += s.points[i];
        else before += s.points[i];
    }
  }
  return { day, before };
}

/**
 * The apps' events bar by bar over the charts' time, oldest first: every
 * level of every app added up, for the line under the events figure. The
 * charts are read together, so they are bar for bar; a shorter one counts
 * toward the newest bars.
 */
export function eventBars(read: Iterable<Pick<AppLevels, "levels">>): number[] {
  const all = [...read].flatMap(({ levels }) => levels.series);
  const bars = new Array<number>(
    Math.max(0, ...all.map((s) => s.points.length)),
  ).fill(0);
  for (const s of all) {
    const start = bars.length - s.points.length;
    s.points.forEach((n, i) => {
      bars[start + i] += n;
    });
  }
  return bars;
}

/** The share passed as the figure shows it: "100" only when nothing failed. */
function shownShare(c: Checks): number {
  return c.up === c.total ? 100 : (uptimePercent(c.up, c.total) ?? 0);
}

/**
 * The change between two shares of checks passed, in percentage points
 * as the figures read: "0.4 points lower than the day before". Null when
 * either has no checks, so there is nothing to compare.
 */
export function shareChange(
  now: Checks,
  before: Checks,
  than: string,
): FigureChange | null {
  if (now.total === 0 || before.total === 0) return null;
  const points = Math.round((shownShare(now) - shownShare(before)) * 100) / 100;
  if (points === 0) return { dir: "same", text: `The same as ${than}` };
  const size = Math.abs(points);
  return {
    dir: points > 0 ? "up" : "down",
    text: `${size} ${size === 1 ? "point" : "points"} ${points > 0 ? "higher" : "lower"} than ${than}`,
  };
}

/**
 * A project's checks hour by hour from the rollups, as the checks figure
 * needs them: the 24 whole hours before the hour its day starts in, added
 * up, and the share passed in each of the last 24 hours, oldest first. An
 * hour with no check keeps the share of the one before; the hours before
 * the first with a check are left out.
 */
export function checkHours(
  rows: Array<{ ts: number; up: number; total: number }>,
  now: number,
): { before: Checks; spark: number[] } {
  const hour = Math.floor(now / HOUR_MS) * HOUR_MS;
  const before: Checks = { up: 0, total: 0 };
  const byHour = new Map<number, Checks>();
  for (const r of rows) {
    if (r.ts >= hour - 2 * DAY_MS && r.ts < hour - DAY_MS) {
      before.up += r.up;
      before.total += r.total;
    } else if (r.ts > hour - DAY_MS && r.ts <= hour) byHour.set(r.ts, r);
  }
  const spark: number[] = [];
  for (let ts = hour - DAY_MS + HOUR_MS; ts <= hour; ts += HOUR_MS) {
    const c = byHour.get(ts);
    if (c && c.total > 0) spark.push((c.up / c.total) * 100);
    else if (spark.length > 0) spark.push(spark[spark.length - 1]);
  }
  return { before, spark };
}

/** Log lines in the last day and the day before, and hour by hour. */
export interface LogDays {
  day: number;
  before: number;
  /** The last 24 hours' lines, oldest first. */
  hours: number[];
}

/**
 * Lines counted by hour back from now, hour 0 the oldest of 48, as one
 * figure: the newest 24 are the day, the 24 before them the day before.
 */
export function logDays(
  rows: Array<{ h: string | number; n: string | number }>,
): LogDays {
  const hours = new Array<number>(48).fill(0);
  for (const r of rows) {
    const h = Number(r.h);
    if (Number.isInteger(h) && h >= 0 && h < 48) hours[h] += Number(r.n);
  }
  const add = (list: number[]) => list.reduce((a, b) => a + b, 0);
  return {
    day: add(hours.slice(24)),
    before: add(hours.slice(0, 24)),
    hours: hours.slice(24),
  };
}

/** An issue as the day's timeline needs it. */
export interface IssueLine {
  id: string;
  shortId: string;
  title: string;
  firstSeen: number;
  /** "regressed" for one that came back, at `substatusAt`. */
  substatus: string;
  substatusAt: number;
  /** High priority: told in the failing colour. */
  high: boolean;
}

/**
 * A project's last day: of `events`, the ones that are this project's
 * (another project's, and the team's own such as a turn on call, are left
 * out), and its issues that are new or came back since `since`. Newest
 * first, at most `limit`.
 */
export function projectEvents(
  events: NowEvent[],
  issues: IssueLine[],
  project: NowProject,
  since: number,
  limit = PROJECT_EVENTS,
): NowEvent[] {
  const out = events.filter((e) => e.project?.id === project.id);
  for (const i of issues) {
    const line = {
      tone: i.high ? ("fail" as const) : ("none" as const),
      detail: i.title,
      href: `/app/issues/${i.id}`,
      project,
    };
    if (i.firstSeen >= since)
      out.push({ ...line, at: i.firstSeen, text: `Issue ${i.shortId} is new` });
    if (i.substatus === "regressed" && i.substatusAt >= since)
      out.push({
        ...line,
        at: i.substatusAt,
        text: `Issue ${i.shortId} came back`,
      });
  }
  return out.sort((a, b) => b.at - a.at).slice(0, limit);
}

export interface Checks {
  up: number;
  total: number;
}

export interface ProjectApp {
  app: App;
  /** Its events by level and its users over the chart's time; null when not read. */
  read: AppLevels | null;
  /** Unresolved issues. */
  open: number;
  /** Its newest release's version. */
  release: string | null;
}

export interface ProjectOverview {
  /** How its monitors are; null with none. */
  sentence: string | null;
  /** The last day's checks across its pages, and page by page. */
  checks: Checks;
  /** The 24 hours before, from the hourly rollups; none without the day's. */
  checksBefore: Checks;
  /** The share passed in each of the last 24 hours, oldest first; empty without checks. */
  checkSpark: number[];
  pageChecks: Map<string, Checks>;
  /** Whether the team has errors: the apps and their figures show. */
  hasErrors: boolean;
  /** Its apps, by name; none where the team has no errors. */
  apps: ProjectApp[];
  /** The time the apps' charts cover: the last 14 days. */
  chart: { from: number; to: number };
  /**
   * Events in the last day and the day before; null when they could not
   * be read, undefined where the figure does not apply.
   */
  errors: { day: number; before: number } | null | undefined;
  /**
   * Events bar by bar over the charts' time, oldest first; empty where no
   * app has sent one, null when they could not be read.
   */
  eventBars: number[] | null;
  /**
   * Log lines in the last day, the day before and hour by hour; null as
   * `errors`, undefined for a project with no app.
   */
  logLines: LogDays | null | undefined;
  /** The last day's events, newest first. */
  events: NowEvent[];
  /** Whether older lines were left out of `events`. */
  eventsCut: boolean;
  /**
   * Open alerts no down or slow monitor's row already tells, in the order
   * Now has them; empty where the team has no on-call.
   */
  alerts: AlertRow[];
}

/** The project's issues that are new or came back since `since`, the latest change first. */
function issueLines(apps: App[], since: number): IssueLine[] {
  if (apps.length === 0) return [];
  const slug = new Map(apps.map((a) => [a.id, a.slug]));
  return getDrizzle()
    .select({
      id: issue.id,
      appId: issue.appId,
      num: issue.num,
      title: issue.title,
      firstSeen: issue.firstSeen,
      substatus: issue.substatus,
      substatusAt: issue.substatusAt,
      priority: issue.priority,
    })
    .from(issue)
    .where(
      and(
        inArray(
          issue.appId,
          apps.map((a) => a.id),
        ),
        ne(issue.priority, "low"),
        or(
          gte(issue.firstSeen, since),
          and(eq(issue.substatus, "regressed"), gte(issue.substatusAt, since)),
        ),
      ),
    )
    .orderBy(desc(issue.substatusAt), desc(issue.firstSeen))
    .limit(PROJECT_EVENTS)
    .all()
    .map((i) => ({
      id: i.id,
      shortId: shortId(slug.get(i.appId) ?? "", i.num),
      title: i.title,
      firstSeen: i.firstSeen,
      substatus: i.substatus,
      substatusAt: i.substatusAt,
      high: i.priority === "high",
    }));
}

/** Unresolved issues per app, in one statement. */
function openIssues(apps: App[]): Map<string, number> {
  if (apps.length === 0) return new Map();
  return new Map(
    getDrizzle()
      .select({ appId: issue.appId, n: count() })
      .from(issue)
      .where(
        and(
          inArray(
            issue.appId,
            apps.map((a) => a.id),
          ),
          eq(issue.status, "unresolved"),
        ),
      )
      .groupBy(issue.appId)
      .all()
      .map((r) => [r.appId, r.n]),
  );
}

/**
 * The apps' events by level and users over the chart's time, read for all
 * of them together; null when ClickHouse is absent or does not answer.
 * Apps that never had an event are not asked about.
 */
async function appLevels(
  apps: App[],
  chart: { from: number; to: number; buckets: number },
): Promise<Map<string, AppLevels> | null> {
  const sent = apps.filter((a) => a.firstEventAt !== null);
  if (sent.length === 0) return new Map();
  const ch = clickhouse();
  if (!ch) return null;
  try {
    // Kept a minute, as the app pages keep theirs: Now and the overview
    // ask for the same apps on every visit.
    return await widgetCache.get(
      [
        "project-levels",
        Math.floor(chart.to / PAGE_CACHE_MS),
        ...sent.map((a) => a.id).sort(),
      ].join("|"),
      PAGE_CACHE_MS,
      () =>
        runAppLevels(
          ch,
          getDrizzle(),
          { apps: sent, env: null, from: chart.from, to: chart.to },
          chart.buckets,
        ),
      chart.to,
    );
  } catch (err) {
    console.error("[project] events not read", err);
    return null;
  }
}

/**
 * The apps' log lines over the last two days by hour back from now, in one
 * query; null when they cannot be read, undefined with no app.
 */
async function logLines(
  apps: App[],
  now: number,
): Promise<LogDays | null | undefined> {
  if (apps.length === 0) return undefined;
  const ch = clickhouse();
  if (!ch) return null;
  // Whole minutes, the current one included, as the per-minute sums hold them.
  const to = Math.floor(now / 60_000) * 60_000 + 60_000;
  const from = to - 2 * DAY_MS;
  try {
    const rows = await ch.query<{ h: string; n: string }>(
      `SELECT intDiv(toInt64(toUnixTimestamp(minute)) * 1000 - {from:Int64}, {hour:Int64}) AS h,
         sum(lines) AS n
       FROM errors.logs_volume
       WHERE app_num IN {apps:Array(UInt32)}
         AND minute >= toDateTime(intDiv({from:Int64}, 1000), 'UTC')
         AND minute < toDateTime(intDiv({to:Int64}, 1000), 'UTC')
       GROUP BY h`,
      { apps: apps.map((a) => a.num), from, to, hour: HOUR_MS },
    );
    return logDays(rows);
  } catch (err) {
    console.error("[project] log lines not read", err);
    return null;
  }
}

export async function projectOverview(
  teamId: string,
  /** The project as the frame holds it: one of `shell.projects`. */
  project: Shell["projects"][number],
  shell: Shell,
  /**
   * Only what the figures need (Now's column): no log lines, open issues,
   * releases, alerts or events, which come back empty.
   */
  only: "all" | "figures" = "all",
): Promise<ProjectOverview> {
  const full = only === "all";
  const db = getDrizzle();
  const now = shell.now;
  const pageIds = new Set(project.pages.map((p) => p.id));
  const own = <T extends { pageId: string }>(list: T[]) =>
    list.filter((m) => pageIds.has(m.pageId));

  const counted = own(shell.counted);
  const held = own(shell.pulse.maintenance);
  const heldIds = new Set(held.map((m) => m.monitorId));
  const checked = own(shell.states).filter((m) => m.type !== "component");
  const sentence = monitorSentence({
    down: own(shell.pulse.down).map((m) => m.name),
    slow: own(shell.pulse.slow).map((m) => m.name),
    waiting: counted
      .filter((m) => m.status === null && !heldIds.has(m.id))
      .map((m) => m.name),
    maintenance: held.map((m) => m.name),
    total: counted.length,
    paused: checked.length - counted.length,
  });

  const checks: Checks = { up: 0, total: 0 };
  const pageChecks = new Map<string, Checks>();
  let hours: ReturnType<typeof checkHours> = {
    before: { up: 0, total: 0 },
    spark: [],
  };
  if (checked.length > 0) {
    const totals = dayTotals(teamId, shell, now);
    for (const m of checked) {
      const t = totals.get(m.id);
      if (!t) continue;
      const page = pageChecks.get(m.pageId) ?? { up: 0, total: 0 };
      page.up += t.up;
      page.total += t.total;
      pageChecks.set(m.pageId, page);
      checks.up += t.up;
      checks.total += t.total;
    }
    // The same monitors hour by hour, for the figure's change and line.
    if (checks.total > 0) {
      const hour = Math.floor(now / HOUR_MS) * HOUR_MS;
      hours = checkHours(
        teamHourTotals(
          getSqlite(),
          teamId,
          checked.map((m) => m.id),
          hour - 2 * DAY_MS,
          hour + HOUR_MS,
        ),
        now,
      );
    }
  }

  const hasErrors = true;
  const apps = hasErrors ? projectApps(db, project.id) : [];
  const chart = chartWindow("14d", now);
  const [levels, lines] = await Promise.all([
    appLevels(apps, chart),
    full && true ? logLines(apps, now) : undefined,
  ]);
  const open = full ? openIssues(apps) : new Map<string, number>();
  const releases = full
    ? newestReleases(
        db,
        apps.map((a) => a.id),
      )
    : new Map<string, string>();

  const trouble = [...own(shell.pulse.down), ...own(shell.pulse.slow)];
  // Its on-call page holds on-call's alerts too, though it is no status
  // page (src/lib/on-call-page.ts): its alerts and their lines count here.
  const alertPages = project.onCallPageId
    ? [...pageIds, project.onCallPageId]
    : [...pageIds];
  const alerts = full && onCallOn() ? openAlerts(db, alertPages) : null;
  const taken = new Set(
    trouble.flatMap((t) => {
      const a = alerts?.byMonitor.get(t.monitorId);
      return a ? [a.id] : [];
    }),
  );
  const all = full
    ? projectEvents(
        eventsOnPages(teamId, shell, alertPages, now),
        issueLines(apps, now - DAY_MS),
        { id: project.id, name: project.name, mark: project.mark },
        now - DAY_MS,
        PROJECT_EVENTS + 1,
      )
    : [];

  return {
    sentence,
    checks,
    checksBefore: hours.before,
    checkSpark: hours.spark,
    pageChecks,
    hasErrors,
    apps: apps.map((a) => ({
      app: a,
      read: levels?.get(a.id) ?? null,
      open: open.get(a.id) ?? 0,
      release: releases.get(a.id) ?? null,
    })),
    chart: { from: chart.from, to: chart.to },
    errors:
      apps.length === 0
        ? undefined
        : levels === null
          ? null
          : errorDays(levels.values()),
    eventBars: levels === null ? null : eventBars(levels.values()),
    logLines: lines,
    events: all.slice(0, PROJECT_EVENTS),
    eventsCut: all.length > PROJECT_EVENTS,
    alerts: alerts ? aloneAlerts(alerts.open, taken) : [],
  };
}
