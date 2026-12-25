import {
  and,
  asc,
  between,
  desc,
  eq,
  inArray,
  isNull,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import type { Db } from "@/db";
import {
  appRelease,
  deploy,
  incident,
  issue,
  monitor,
  statusPage,
  type App,
  type IssueStatus,
} from "@/db/schema";
import { visiblePage } from "./page-visibility";
import type { AppMarkData } from "./app-mark";
import { teamApps } from "./apps";
import { shortId } from "./issues";
import { containing } from "./like";
import { markerOf, teamProjects, type Marker } from "./projects";
import { deployNamesRelease } from "./releases";
import { liveMonitor } from "./monitor-live";

/**
 * What the command palette finds for some typed text among a team's own
 * things: issues by short id and by the words of their title, monitors by
 * name, incidents by title, releases by version and deploy markers by
 * their label. Read from SQLite alone, and every scan is bounded: an
 * issue's short id is looked up by its app and its number, and text is
 * looked for only in the newest rows of each of the team's apps and pages,
 * walked in an index's order.
 */

/** Typed characters before anything is looked for. */
export const FIND_MIN = 2;
/** Rows of one kind at most. */
export const FIND_MAX = 5;
/** What is read of the text. */
export const FIND_TEXT_MAX = 200;
/** Words of a title read at most. */
const WORDS_MAX = 6;
/**
 * Rows text is looked for in, at most, per kind and state across the team:
 * shared out among its apps or its pages, the newest of each.
 */
export const FIND_SCAN = 3_000;
/** However many apps or pages share it, each has at least this many rows read. */
const SCAN_FLOOR = 50;
/** Issues read for a number that starts as typed ("WEB-1": 1, 10 to 19, ...), the newest. */
const NUMBERED_MAX = 200;
/** No issue number is read past nine digits. */
const NUM_MAX = 999_999_999;
/** Releases no event has named yet, read beside an app's newest. */
const UNSEEN_MAX = 100;

export type FoundKind = "issue" | "monitor" | "incident" | "release";

export interface Found {
  kind: FoundKind;
  /** The row's id, which with its kind and address names it in a list. */
  id: string;
  /** Its title, name or version. */
  label: string;
  /** What it is: an issue's short id, "Monitor", "Open incident", "Release". */
  what: string;
  href: string;
  /** Its project's mark, or its app's without one; null for a page without a project. */
  mark: AppMarkData | null;
  /** Its project's name. */
  project: string | null;
  /** The app or the status page it is on. */
  part: string;
}

export interface FoundGroup {
  kind: FoundKind;
  label: string;
  rows: Found[];
}

export interface FindOptions {
  /** The project the sidebar shows: its matches come first. */
  projectId?: string | null;
  /** FIND_SCAN, smaller in tests. */
  scan?: number;
}

interface Ctx {
  /** The project whose matches come first, one of the team's, or null. */
  here: string | null;
  marker: Marker;
  scan: number;
}

interface Page {
  id: string;
  name: string;
  projectId: string | null;
}

/** Text anywhere in a column, % and _ taken as themselves. */
function has(column: SQLWrapper, text: string): SQL {
  return sql`${column} LIKE ${containing(text)} ESCAPE '\\'`;
}

/** Rows read of each of `parts` apps or pages. */
function share(scan: number, parts: number): number {
  return Math.max(
    Math.min(SCAN_FLOOR, scan),
    Math.floor(scan / Math.max(parts, 1)),
  );
}

function ofApp(c: Ctx, a: App): Pick<Found, "mark" | "project" | "part"> {
  const p = c.marker.project(a.projectId);
  return p
    ? { mark: c.marker.ofProject(p), project: p.name, part: a.name }
    : { mark: c.marker.ofApp(a), project: null, part: a.name };
}

function ofPage(c: Ctx, page: Page): Pick<Found, "mark" | "project" | "part"> {
  const p = c.marker.project(page.projectId);
  return p
    ? { mark: c.marker.ofProject(p), project: p.name, part: page.name }
    : { mark: null, project: null, part: page.name };
}

/** The project's own before the rest, each part in the order given. */
function hereFirst<T extends { projectId: string | null }>(
  c: Ctx,
  parts: T[],
): T[][] {
  if (c.here === null) return [parts];
  return [
    parts.filter((p) => p.projectId === c.here),
    parts.filter((p) => p.projectId !== c.here),
  ].filter((group) => group.length > 0);
}

/**
 * What the text finds, a group for each kind that has any, in the order
 * Issues, Monitors, Incidents, Releases. Nothing for less than two
 * characters, or for an address (a DSN is the palette's own to read).
 */
export function findThings(
  db: Db,
  teamId: string,
  text: string,
  opts: FindOptions,
): FoundGroup[] {
  const q = String(text ?? "")
    .trim()
    .slice(0, FIND_TEXT_MAX);
  if (q.length < FIND_MIN || /^https?:\/\//i.test(q)) return [];
  const marker = markerOf(teamProjects(db, teamId));
  const c: Ctx = {
    here:
      opts.projectId && marker.project(opts.projectId) ? opts.projectId : null,
    marker,
    scan: Math.max(1, opts.scan ?? FIND_SCAN),
  };
  const apps = teamApps(db, teamId);
  const pages: Page[] = db
    .select({
      id: statusPage.id,
      name: statusPage.name,
      projectId: statusPage.projectId,
    })
    .from(statusPage)
    .where(and(eq(statusPage.userId, teamId), visiblePage))
    .orderBy(asc(statusPage.name))
    .all();
  const groups: FoundGroup[] = [
    { kind: "issue", label: "Issues", rows: findIssues(db, c, apps, q) },
    {
      kind: "monitor",
      label: "Monitors",
      rows: findMonitors(db, c, teamId, q),
    },
    {
      kind: "incident",
      label: "Incidents",
      rows: findIncidents(db, c, pages, q),
    },
    {
      kind: "release",
      label: "Releases",
      rows: findReleases(db, c, apps, pages, q),
    },
  ];
  return groups.filter((g) => g.rows.length > 0);
}

interface IssueRow {
  id: string;
  appId: string;
  num: number;
  title: string;
  status: IssueStatus;
  lastSeen: number;
}

const ISSUE_ROW = {
  id: issue.id,
  appId: issue.appId,
  num: issue.num,
  title: issue.title,
  status: issue.status,
  lastSeen: issue.lastSeen,
};

/** The states an issue is looked for in, in turn: unresolved ones come first. */
const ISSUE_TURNS: IssueStatus[][] = [["unresolved"], ["resolved", "archived"]];

/**
 * Issues. A short id typed whole ("billing-worker-1", any case) is its
 * app's issue of that number, and comes first. Typed in part, it is the
 * app's issues ("BILLING-WORKER", "bill") or those whose number starts so
 * ("WEB-1": 1, 10 to 19, 100 to 199). Anything else is words of the title,
 * every one of them in it. The project's own first, then unresolved ones,
 * then the newest last seen.
 */
function findIssues(db: Db, c: Ctx, apps: App[], q: string): Found[] {
  if (apps.length === 0) return [];
  const typed = q.toLowerCase();
  const words = q.split(/\s+/).slice(0, WORDS_MAX);
  /** Apps whose every issue's short id starts as typed. */
  const whole = new Set<string>();
  /** Apps named whole, with the digits typed after: the number starts so. */
  const digits = new Map<string, string>();
  if (words.length === 1)
    for (const a of apps) {
      const head = `${a.slug}-`;
      if (head.startsWith(typed)) whole.add(a.id);
      else if (
        typed.startsWith(head) &&
        /^[1-9]\d{0,8}$/.test(typed.slice(head.length))
      )
        digits.set(a.id, typed.slice(head.length));
    }

  const out: IssueRow[] = [];
  const taken = new Set<string>();
  const take = (rows: IssueRow[]) => {
    for (const r of rows) {
      if (out.length >= FIND_MAX) return;
      if (taken.has(r.id)) continue;
      taken.add(r.id);
      out.push(r);
    }
  };

  // The short id typed whole: one row through the app's own numbers.
  for (const [appId, d] of digits)
    take(
      db
        .select(ISSUE_ROW)
        .from(issue)
        .where(and(eq(issue.appId, appId), eq(issue.num, Number(d))))
        .all(),
    );

  /**
   * An app's issues whose number starts with the digits and goes on, the
   * highest numbers first (1000 to 1999 before 100 to 199 before 10 to
   * 19), each a short walk of the app's numbers. Read once.
   */
  const numbered = new Map<string, IssueRow[]>();
  const numberedOf = (a: App, d: string): IssueRow[] => {
    const held = numbered.get(a.id);
    if (held) return held;
    const n = Number(d);
    const spans: number[] = [];
    for (let times = 10; n * times <= NUM_MAX; times *= 10) spans.push(times);
    const rows: IssueRow[] = [];
    for (const times of spans.reverse()) {
      if (rows.length >= NUMBERED_MAX) break;
      rows.push(
        ...db
          .select(ISSUE_ROW)
          .from(issue)
          .where(
            and(
              eq(issue.appId, a.id),
              between(issue.num, n * times, n * times + times - 1),
            ),
          )
          .orderBy(desc(issue.num))
          .limit(NUMBERED_MAX - rows.length)
          .all(),
      );
    }
    numbered.set(a.id, rows);
    return rows;
  };

  const each = share(c.scan, apps.length);
  /** An app's newest issues in a state: all of them, or those with the words. */
  const newest = (a: App, status: IssueStatus, titled: boolean): IssueRow[] => {
    const recent = db
      .select(ISSUE_ROW)
      .from(issue)
      .where(and(eq(issue.appId, a.id), eq(issue.status, status)))
      .orderBy(desc(issue.lastSeen))
      .limit(titled ? each : FIND_MAX)
      .as("recent");
    return db
      .select()
      .from(recent)
      .where(
        titled ? and(...words.map((w) => has(recent.title, w))) : undefined,
      )
      .orderBy(desc(recent.lastSeen))
      .limit(FIND_MAX)
      .all();
  };

  for (const group of hereFirst(c, apps))
    for (const statuses of ISSUE_TURNS) {
      if (out.length >= FIND_MAX) break;
      const rows: IssueRow[] = [];
      for (const a of group) {
        const d = digits.get(a.id);
        if (d !== undefined)
          rows.push(
            ...numberedOf(a, d).filter((r) => statuses.includes(r.status)),
          );
        // Every issue of an app named in part matches: its titles add none.
        for (const status of statuses)
          rows.push(...newest(a, status, !whole.has(a.id)));
      }
      take(rows.sort((x, y) => y.lastSeen - x.lastSeen));
    }

  const byId = new Map(apps.map((a) => [a.id, a]));
  return out.map((r) => {
    const a = byId.get(r.appId)!;
    const id = shortId(a.slug, r.num);
    return {
      kind: "issue",
      id: r.id,
      label: r.title,
      what: r.status === "unresolved" ? id : `${id}, ${r.status}`,
      href: `/app/issues/${r.id}`,
      ...ofApp(c, a),
    };
  });
}

/** Monitors and components by name: the project's own first, then by name. */
function findMonitors(db: Db, c: Ctx, teamId: string, q: string): Found[] {
  // A team's monitors are as many as the server allows: all are read through.
  return db
    .select({
      id: monitor.id,
      name: monitor.name,
      type: monitor.type,
      pageId: statusPage.id,
      pageName: statusPage.name,
      projectId: statusPage.projectId,
    })
    .from(monitor)
    .innerJoin(statusPage, eq(statusPage.id, monitor.pageId))
    .where(
      and(eq(statusPage.userId, teamId), has(monitor.name, q), liveMonitor),
    )
    .orderBy(
      ...(c.here === null
        ? []
        : [
            sql`CASE WHEN ${statusPage.projectId} = ${c.here} THEN 0 ELSE 1 END`,
          ]),
      asc(monitor.name),
      asc(monitor.id),
    )
    .limit(FIND_MAX)
    .all()
    .map((m) => ({
      kind: "monitor" as const,
      id: m.id,
      label: m.name,
      what: m.type === "component" ? "Component" : "Monitor",
      // Its own card on the Monitors tab, scrolled into view.
      href: `/app/${m.pageId}/monitors#monitor-${m.id}`,
      ...ofPage(c, { id: m.pageId, name: m.pageName, projectId: m.projectId }),
    }));
}

/**
 * Incidents and maintenance windows by title, among each page's newest:
 * the project's own first, then open ones, then the newest.
 */
function findIncidents(db: Db, c: Ctx, pages: Page[], q: string): Found[] {
  const each = share(c.scan, pages.length);
  const out: Found[] = [];
  for (const group of hereFirst(c, pages)) {
    if (out.length >= FIND_MAX) break;
    const rows = group.flatMap((page) => {
      const recent = db
        .select({
          id: incident.id,
          kind: incident.kind,
          title: incident.title,
          startedAt: incident.startedAt,
          resolvedAt: incident.resolvedAt,
        })
        .from(incident)
        .where(eq(incident.pageId, page.id))
        .orderBy(desc(incident.startedAt))
        .limit(each)
        .as("recent");
      return db
        .select()
        .from(recent)
        .where(has(recent.title, q))
        .orderBy(sql`${recent.resolvedAt} IS NULL DESC`, desc(recent.startedAt))
        .limit(FIND_MAX)
        .all()
        .map((r) => ({ ...r, page }));
    });
    rows.sort(
      (x, y) =>
        Number(y.resolvedAt === null) - Number(x.resolvedAt === null) ||
        y.startedAt - x.startedAt,
    );
    for (const r of rows.slice(0, FIND_MAX - out.length))
      out.push({
        kind: "incident",
        id: r.id,
        label: r.title,
        what:
          r.kind === "maintenance"
            ? "Maintenance"
            : r.resolvedAt === null
              ? "Open incident"
              : "Resolved incident",
        href: `/app/${r.page.id}/incidents/${r.id}`,
        ...ofPage(c, r.page),
      });
  }
  return out;
}

interface ReleaseRow {
  id: string;
  appId: string;
  version: string;
  firstSeen: number | null;
  createdAt: number;
}

const RELEASE_ROW = {
  id: appRelease.id,
  appId: appRelease.appId,
  version: appRelease.version,
  firstSeen: appRelease.firstSeen,
  createdAt: appRelease.createdAt,
};

interface Versioned {
  found: Found;
  /** A release, or a deploy marker. */
  release: boolean;
  version: string;
  projectId: string | null;
  /** The version is the text as typed. */
  exact: boolean;
  here: boolean;
  at: number;
}

/**
 * Releases by version among each app's newest, and deploy markers by
 * their label among each page's newest. "v1.4.0" also reads as "1.4.0",
 * as a marker names a release. A version typed whole comes first, then
 * the project's own, then the newest. A marker that names a release found
 * for its project is left to the release; one label marked again on a
 * page shows once.
 */
function findReleases(
  db: Db,
  c: Ctx,
  apps: App[],
  pages: Page[],
  q: string,
): Found[] {
  const typed = q.toLowerCase();
  const bare = /^v\d/i.test(q) ? q.slice(1) : null;
  const said = (version: SQLWrapper): SQL | undefined =>
    bare === null ? has(version, q) : or(has(version, q), has(version, bare));
  const rows: Versioned[] = [];

  const releases = new Map<string, ReleaseRow>();
  const keep = (list: ReleaseRow[]) => {
    for (const r of list) releases.set(r.id, r);
  };
  if (apps.length > 0) {
    // The version as typed, through each app's own versions.
    keep(
      db
        .select(RELEASE_ROW)
        .from(appRelease)
        .where(
          and(
            inArray(
              appRelease.appId,
              apps.map((a) => a.id),
            ),
            inArray(appRelease.version, bare === null ? [q] : [q, bare]),
          ),
        )
        .all(),
    );
    const each = share(c.scan, apps.length);
    for (const a of apps) {
      // The newest by when an event first named them, then those none has yet.
      const recent = db
        .select(RELEASE_ROW)
        .from(appRelease)
        .where(eq(appRelease.appId, a.id))
        .orderBy(desc(appRelease.firstSeen))
        .limit(each)
        .as("recent");
      keep(db.select().from(recent).where(said(recent.version)).all());
      const unseen = db
        .select(RELEASE_ROW)
        .from(appRelease)
        .where(and(eq(appRelease.appId, a.id), isNull(appRelease.firstSeen)))
        .limit(UNSEEN_MAX)
        .as("unseen");
      keep(db.select().from(unseen).where(said(unseen.version)).all());
    }
  }
  const byId = new Map(apps.map((a) => [a.id, a]));
  for (const r of releases.values()) {
    const a = byId.get(r.appId)!;
    const version = r.version.toLowerCase();
    rows.push({
      found: {
        kind: "release",
        id: r.id,
        label: r.version,
        what: "Release",
        href: `/app/releases/${r.id}`,
        ...ofApp(c, a),
      },
      release: true,
      version: r.version,
      projectId: a.projectId,
      exact: version === typed || version === bare?.toLowerCase(),
      here: c.here !== null && a.projectId === c.here,
      at: r.firstSeen ?? r.createdAt,
    });
  }

  const each = share(c.scan, pages.length);
  for (const page of pages) {
    const recent = db
      .select({ id: deploy.id, version: deploy.version, ts: deploy.ts })
      .from(deploy)
      .where(eq(deploy.pageId, page.id))
      .orderBy(desc(deploy.ts))
      .limit(each)
      .as("recent");
    const labels = new Set<string>();
    for (const m of db
      .select()
      .from(recent)
      .where(has(recent.version, q))
      .orderBy(desc(recent.ts))
      .all()) {
      // Marked again, a redeploy or a rollback: the newest stands for it.
      if (labels.has(m.version)) continue;
      labels.add(m.version);
      rows.push({
        found: {
          kind: "release",
          id: m.id,
          label: m.version,
          what: "Deploy marker",
          href: `/app/${page.id}`,
          ...ofPage(c, page),
        },
        release: false,
        version: m.version,
        projectId: page.projectId,
        exact: m.version.toLowerCase() === typed,
        here: c.here !== null && page.projectId === c.here,
        at: m.ts,
      });
    }
  }

  rows.sort(
    (x, y) =>
      Number(y.exact) - Number(x.exact) ||
      Number(y.here) - Number(x.here) ||
      y.at - x.at,
  );
  /** A marker and a release of one project that say the same version. */
  const same = (marker: Versioned, release: Versioned) =>
    marker.projectId !== null &&
    marker.projectId === release.projectId &&
    deployNamesRelease(marker.version, release.version);
  let out: Versioned[] = [];
  for (const r of rows) {
    if (out.length >= FIND_MAX) break;
    if (r.release) out = out.filter((o) => o.release || !same(o, r));
    else if (out.some((o) => o.release && same(r, o))) continue;
    out.push(r);
  }
  return out.map((r) => r.found);
}
