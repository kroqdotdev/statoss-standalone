import { serverLimits } from "./server-limits";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  lt,
  lte,
  sql,
} from "drizzle-orm";
import type { Db } from "@/db";
import {
  app,
  appRelease,
  deploy,
  issue,
  statusPage,
  type App,
  type Project,
  type StatusPage,
} from "@/db/schema";
import { markOf, type AppMarkData } from "./app-mark";
import { clickhouse } from "./clickhouse";
import { shortId, teamLookups } from "./issues";
import { LOG_APPS_MAX, logVolume } from "./logs";
import { logsSettingsOf } from "./logs-settings";
import { teamProject } from "./projects";
import { DEPLOY_SPAN_MS, deployNamesRelease, releaseAt } from "./releases";
import { colorValue } from "./schema-colors";
import { projectPath } from "./scope";

/**
 * Around this time: what else happened in a product when one of its
 * incidents started or one of its alerts opened. The last deploy before
 * it, the events and error log lines of the project's apps in a window
 * around it, and the issues first seen then. The deploy and the issues are
 * in SQLite; the counts are in ClickHouse, and what it does not answer is
 * null, never an error. ClickHouse keeps events and log lines for the
 * team's retention only: a count from before that is left out, not said
 * as 0.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** How long before the moment the window starts. */
export const AROUND_LEAD_MS = 30 * MIN;
/** How long after an alert opened its window ends. */
export const AROUND_TAIL_MS = 30 * MIN;
/** The longest window: a long incident is read from its start. */
export const AROUND_LONGEST_MS = 6 * HOUR;
/** How far back a deploy still counts as the one before it. */
export const DEPLOY_REACH_MS = 6 * HOUR;
/** Issues listed at most. */
export const AROUND_ISSUES = 5;
/** Versions of one deploy named at most; the rest are counted. */
export const AROUND_VERSIONS = 3;
/** The search the log lines are counted by and their link opens with. */
export const AROUND_LOG_SEARCH = "level:>=error";

/** From and to in whole ms, to not included. */
export interface AroundWindow {
  from: number;
  to: number;
}

/**
 * An incident's window: from 30 minutes before it started until it was
 * resolved, or until now, and never longer than 6 hours. Null for one
 * that has not started.
 */
export function incidentWindow(
  i: { startedAt: number; resolvedAt: number | null },
  now: number,
): AroundWindow | null {
  if (!Number.isFinite(i.startedAt) || i.startedAt > now) return null;
  const from = Math.floor(i.startedAt - AROUND_LEAD_MS);
  const to = Math.floor(
    Math.min(i.resolvedAt ?? now, now, from + AROUND_LONGEST_MS),
  );
  return to > from ? { from, to } : null;
}

/**
 * An alert's window: from 30 minutes before it opened until 30 minutes
 * after, or until now. Null for one dated after now.
 */
export function alertWindow(
  createdAt: number,
  now: number,
): AroundWindow | null {
  if (!Number.isFinite(createdAt) || createdAt > now) return null;
  const from = Math.floor(createdAt - AROUND_LEAD_MS);
  const to = Math.floor(Math.min(createdAt + AROUND_TAIL_MS, now));
  return to > from ? { from, to } : null;
}

/** The span as long as a window just before it: what its events are held against. */
export function spanBefore(w: AroundWindow): AroundWindow {
  return { from: w.from - (w.to - w.from), to: w.from };
}

/** Whether rows kept `days` days are still there from `from` on. */
export function keptFrom(from: number, days: number, now: number): boolean {
  return from >= now - days * DAY;
}

/** A deploy marker or a release, as the choice of the last deploy reads it. */
export interface DeploySeen {
  at: number;
  version: string;
  /** A release's app; left out for a marker, which is the page's. */
  appId?: string;
}

export interface LastDeploy {
  /** When its newest part came. */
  at: number;
  /** What it brought, the newest first, each named once. */
  versions: string[];
}

/**
 * The last deploy at or before `moment`, within the 6 hours before it:
 * the newest marker or release, and with it the others up to 10 minutes
 * older, since one deploy of a project with several apps is several
 * releases. An app's second release in that time is an earlier deploy, and
 * ends it, as the Releases list groups them. A marker that names a release
 * ("2.3.1" and "api@2.3.1") is said once, by the longer name. Null when
 * there was none.
 */
export function lastDeploy(
  seen: readonly DeploySeen[],
  moment: number,
): LastDeploy | null {
  const within = seen
    .filter((s) => s.at <= moment && s.at >= moment - DEPLOY_REACH_MS)
    .sort((a, b) => b.at - a.at);
  if (within.length === 0) return null;
  const at = within[0].at;
  const versions: string[] = [];
  const apps = new Set<string>();
  for (const s of within) {
    if (at - s.at > DEPLOY_SPAN_MS) break;
    if (s.appId !== undefined) {
      if (apps.has(s.appId)) break;
      apps.add(s.appId);
    }
    const same = versions.findIndex(
      (v) =>
        v === s.version ||
        deployNamesRelease(v, s.version) ||
        deployNamesRelease(s.version, v),
    );
    if (same < 0) versions.push(s.version);
    else if (s.version.length > versions[same].length)
      versions[same] = s.version;
  }
  return { at, versions };
}

/** "api@2.3.1", "api@2.3.1, web@2.3.1 and 4 more". */
export function deployNames(versions: readonly string[]): string {
  const more = versions.length - AROUND_VERSIONS;
  // One more is named rather than counted.
  if (more <= 1) return versions.join(", ");
  return `${versions.slice(0, AROUND_VERSIONS).join(", ")} and ${more} more`;
}

export interface AroundIssue {
  id: string;
  shortId: string;
  title: string;
  firstSeen: number;
  /** Its level as its app's schema shows it; the colour is a CSS colour. */
  level: { like: string; color: string; label: string };
  app: { id: string; name: string; mark: AppMarkData };
}

/** What SQLite holds of it: read at once, with the page. */
export interface AroundFacts {
  project: Project;
  /** The project's apps, by name. Never empty. */
  apps: App[];
  /** When the incident started or the alert opened. */
  moment: number;
  window: AroundWindow;
  deploy: LastDeploy | null;
  /** The issues first seen in the window, the ones with most events first. */
  issues: AroundIssue[];
  /** How many were first seen in the window, listed or not. */
  issuesTotal: number;
  /** Whether the window's events are still kept: their line shows. */
  events: boolean;
  /** Whether the events of the span before it are kept too: it is said. */
  eventsBefore: boolean;
  /** Whether the team has logs and still keeps the window's: their line shows. */
  logs: boolean;
  /** Where each line opens: the project's own screens. */
  href: { releases: string; events: string; logs: string };
}

/** Markers on the project's pages and its apps' releases in the 6 hours up to `moment`. */
function deploysSeen(
  db: Db,
  pageIds: string[],
  appIds: string[],
  moment: number,
): DeploySeen[] {
  const since = moment - DEPLOY_REACH_MS;
  const markers =
    pageIds.length === 0
      ? []
      : db
          .select({ at: deploy.ts, version: deploy.version })
          .from(deploy)
          .where(
            and(
              inArray(deploy.pageId, pageIds),
              gte(deploy.ts, since),
              lte(deploy.ts, moment),
            ),
          )
          .orderBy(desc(deploy.ts))
          .limit(100)
          .all();
  // A release counts from when the Releases list and the charts date it
  // (releaseTime): its first event, else when it was made.
  const releases = db
    .select({
      at: releaseAt,
      version: appRelease.version,
      appId: appRelease.appId,
    })
    .from(appRelease)
    .where(
      and(
        inArray(appRelease.appId, appIds),
        sql`${releaseAt} >= ${since}`,
        sql`${releaseAt} <= ${moment}`,
      ),
    )
    .orderBy(sql`${releaseAt} DESC`)
    .limit(100)
    .all();
  return [...markers, ...releases.map((r) => ({ ...r, at: Number(r.at) }))];
}

/**
 * What is known at once of the time around a moment on one of the team's
 * status pages, for that page's project. The page is the one the screen
 * looked up under the session's team; the project is the page's own, never
 * one named in an address. Null when there is nothing to show: no window,
 * a team without errors, a page of another team or without a project, a
 * project with no app.
 */
export function aroundFacts(
  db: Db,
  teamId: string,
  page: Pick<StatusPage, "id" | "userId" | "projectId">,
  moment: number,
  window: AroundWindow | null,
  now: number,
  /** What the team has and how many days it keeps; read from the team unless given. */
  has: {
    errors?: boolean;
    logs?: boolean;
    eventDays?: number;
    logDays?: number;
  } = {},
): AroundFacts | null {
  if (!window || page.userId !== teamId || !page.projectId) return null;
  if (!(has.errors ?? true)) return null;
  const project = teamProject(db, teamId, page.projectId);
  if (!project) return null;
  const apps = db
    .select()
    .from(app)
    .where(and(eq(app.projectId, project.id), eq(app.teamId, teamId)))
    .orderBy(asc(app.name), asc(app.createdAt))
    .all();
  if (apps.length === 0) return null;
  const appIds = apps.map((a) => a.id);
  const pageIds = db
    .select({ id: statusPage.id })
    .from(statusPage)
    .where(
      and(eq(statusPage.projectId, project.id), eq(statusPage.userId, teamId)),
    )
    .all()
    .map((p) => p.id);

  const inWindow = and(
    inArray(issue.appId, appIds),
    gte(issue.firstSeen, window.from),
    lt(issue.firstSeen, window.to),
  );
  const rows = db
    .select({
      id: issue.id,
      appId: issue.appId,
      num: issue.num,
      title: issue.title,
      level: issue.level,
      firstSeen: issue.firstSeen,
    })
    .from(issue)
    .where(inWindow)
    .orderBy(desc(issue.timesSeen), asc(issue.firstSeen), asc(issue.id))
    .limit(AROUND_ISSUES)
    .all();
  const issuesTotal =
    rows.length < AROUND_ISSUES
      ? rows.length
      : (db.select({ n: count() }).from(issue).where(inWindow).get()?.n ?? 0);
  const byId = new Map(apps.map((a) => [a.id, a]));
  const lookups = teamLookups(db, teamId, [
    ...new Set(rows.map((r) => r.appId)),
  ]);
  const issues = rows.flatMap((r): AroundIssue[] => {
    const a = byId.get(r.appId);
    const l = lookups.get(r.appId)?.level(r.level);
    if (!a) return [];
    return [
      {
        id: r.id,
        shortId: shortId(a.slug, r.num),
        title: r.title,
        firstSeen: r.firstSeen,
        level: {
          like: l?.like ?? "error",
          color: l ? colorValue(l.color) : "var(--fail)",
          label: l?.label ?? r.level,
        },
        app: { id: a.id, name: a.name, mark: markOf(a.name, project.hue) },
      },
    ];
  });

  // Every environment, whatever the filter bar kept last: the counts are
  // of all of them.
  const span = `from=${window.from}&to=${window.to}&env=`;
  const eventDays = has.eventDays ?? serverLimits().errorRetentionDays;
  const logs = has.logs ?? true;
  return {
    project,
    apps,
    moment,
    window,
    deploy: lastDeploy(deploysSeen(db, pageIds, appIds, moment), moment),
    issues,
    issuesTotal,
    events: keptFrom(window.from, eventDays, now),
    eventsBefore: keptFrom(spanBefore(window).from, eventDays, now),
    logs:
      logs &&
      keptFrom(
        window.from,
        has.logDays ?? logsSettingsOf(db, teamId).retentionDays,
        now,
      ),
    href: {
      releases: projectPath(project.id, "releases"),
      events: `${projectPath(project.id, "explore")}?${span}`,
      logs: `${projectPath(project.id, "logs")}?${span}&q=${encodeURIComponent(AROUND_LOG_SEARCH)}`,
    },
  };
}

/** What ClickHouse holds of it. */
export interface AroundCounts {
  /**
   * Events in the window and in the span as long just before it (null
   * where that is no longer kept); null when not read, undefined for a
   * window whose events are no longer kept.
   */
  events: { window: number; before: number | null } | null | undefined;
  /**
   * Log lines at error or above in the window; null when not read,
   * undefined for a team without logs or a window they are no longer
   * kept for.
   */
  errorLines: number | null | undefined;
}

/** How long the page waits for the events' count: shorter than a read may run. */
const COUNT_TIMEOUT_MS = 5_000;

/**
 * The apps' events in the window and, with `before`, in the span as long
 * before it; null when not read.
 */
async function eventCounts(
  apps: App[],
  w: AroundWindow,
  before: boolean,
): Promise<AroundCounts["events"]> {
  // Apps that never had an event are not asked about.
  const sent = apps.filter((a) => a.firstEventAt !== null);
  if (sent.length === 0) return { window: 0, before: before ? 0 : null };
  const ch = clickhouse();
  if (!ch) return null;
  try {
    const rows = await ch.query<{ n: string; b: string }>(
      `SELECT countIf(ts >= fromUnixTimestamp64Milli({from:Int64})) AS n,
         countIf(ts < fromUnixTimestamp64Milli({from:Int64})) AS b
       FROM errors.events
       WHERE app_num IN {apps:Array(UInt32)}
         AND ts >= fromUnixTimestamp64Milli({back:Int64})
         AND ts < fromUnixTimestamp64Milli({to:Int64})`,
      {
        apps: sent.map((a) => a.num),
        back: before ? spanBefore(w).from : w.from,
        from: w.from,
        to: w.to,
      },
      { timeoutMs: COUNT_TIMEOUT_MS },
    );
    return {
      window: Number(rows[0]?.n ?? 0),
      before: before ? Number(rows[0]?.b ?? 0) : null,
    };
  } catch (err) {
    console.error("[around] events not read", err);
    return null;
  }
}

/** The apps' log lines at error or above in the window; null when not read. */
async function errorLines(
  apps: App[],
  w: AroundWindow,
  now: number,
): Promise<number | null> {
  // A read names so many apps at most: a larger project is read in parts.
  const parts: App[][] = [];
  for (let i = 0; i < apps.length; i += LOG_APPS_MAX)
    parts.push(apps.slice(i, i + LOG_APPS_MAX));
  try {
    const read = await Promise.all(
      parts.map((part) =>
        logVolume({ apps: part, from: w.from, to: w.to, now }),
      ),
    );
    return read.reduce((n, v) => n + v.levels.error + v.levels.fatal, 0);
  } catch {
    // Absent, or not answering: the read has said so in the log itself.
    return null;
  }
}

/**
 * The counts for facts already read; each null where ClickHouse did not
 * answer, and undefined where the facts say its line does not show.
 */
export async function aroundCounts(
  facts: Pick<
    AroundFacts,
    "apps" | "window" | "events" | "eventsBefore" | "logs"
  >,
  now: number,
): Promise<AroundCounts> {
  const [events, lines] = await Promise.all([
    facts.events
      ? eventCounts(facts.apps, facts.window, facts.eventsBefore)
      : undefined,
    facts.logs ? errorLines(facts.apps, facts.window, now) : undefined,
  ]);
  return { events, errorLines: lines };
}
