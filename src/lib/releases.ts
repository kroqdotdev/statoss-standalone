import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  sql,
} from "drizzle-orm";
import type { Db } from "@/db";
import {
  app,
  appRelease,
  deploy,
  issue,
  issueActivity,
  type App,
  type AppRelease,
  type Deploy,
  type Issue,
} from "@/db/schema";
import type { ChClient } from "./clickhouse";
import { scopeDeploys, type PageDeploy } from "./deploys";
import { newId } from "./ids";

/**
 * Releases: read from the
 * events each pull, or made by sentry-cli. An issue remembers its first
 * and latest release, and "resolve in the next release" closes it once a
 * release first seen after the ask reports in.
 */

export const VERSION_MAX = 200;

/**
 * A version's semver numbers and the text before its last "@", or null
 * when it is not semver: "web@1.4.0" and "v1.4.0" read as 1.4.0. A
 * pre-release counts as before its release.
 */
export function semver(
  version: string,
): { prefix: string; parts: number[] } | null {
  const at = version.lastIndexOf("@");
  const prefix = at >= 0 ? version.slice(0, at) : "";
  const bare = (at >= 0 ? version.slice(at + 1) : version)
    .trim()
    .replace(/^v(?=\d)/i, "");
  const m = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(\+.*)?$/.exec(bare);
  if (!m) return null;
  return { prefix, parts: [+m[1], +m[2], +m[3], m[4] ? 0 : 1] };
}

/**
 * How two releases of one app compare: by semver when both read as one
 * with the same prefix, else by when each was first seen (null when one
 * was never seen). Negative when `a` is the older.
 */
export function compareReleases(
  a: { version: string; firstSeen: number | null },
  b: { version: string; firstSeen: number | null },
): number | null {
  const x = semver(a.version);
  const y = semver(b.version);
  if (x && y && x.prefix === y.prefix)
    for (let i = 0; i < 4; i++)
      if (x.parts[i] !== y.parts[i]) return x.parts[i] - y.parts[i];
  if (x && y && x.prefix === y.prefix) return 0;
  if (a.firstSeen === null || b.firstSeen === null) return null;
  return a.firstSeen - b.firstSeen;
}

/** When a release of an app was first seen, or null. */
export function firstSeenOf(
  db: Db,
  appId: string,
  version: string,
): number | null {
  return (
    db
      .select({ f: appRelease.firstSeen })
      .from(appRelease)
      .where(and(eq(appRelease.appId, appId), eq(appRelease.version, version)))
      .get()?.f ?? null
  );
}

/** One release's events in a pull, as ClickHouse counts them. */
export interface ReleaseRow {
  app_num: number;
  release: string;
  first: number;
  last: number;
  count: number;
}

/** The releases the events of a span name, with their arrivals and counts. */
export async function readReleases(
  ch: ChClient,
  from: number,
  to: number,
): Promise<ReleaseRow[]> {
  const rows = await ch.query<{
    app_num: number;
    release: string;
    f: string;
    l: string;
    n: string;
  }>(
    `SELECT app_num, release,
       toUnixTimestamp64Milli(min(received)) AS f,
       toUnixTimestamp64Milli(max(received)) AS l,
       count() AS n
     FROM errors.events
     WHERE inserted > fromUnixTimestamp64Milli({from:Int64})
       AND inserted <= fromUnixTimestamp64Milli({to:Int64})
       AND release != ''
     GROUP BY app_num, release`,
    { from, to },
  );
  return rows
    .filter((r) => typeof r.release === "string" && r.release !== "")
    .map((r) => ({
      app_num: Number(r.app_num),
      release: r.release,
      first: Number(r.f),
      last: Number(r.l),
      count: Number(r.n),
    }));
}

/** A release seen for the first time in a pull. */
export interface FreshRelease {
  appId: string;
  version: string;
  firstSeen: number;
}

/**
 * Adds a pull's releases to app_release: new ones made, known ones moved
 * on. Returns those an event named for the first time.
 */
export function applyReleases(
  db: Db,
  rows: readonly ReleaseRow[],
  now: number,
): FreshRelease[] {
  if (rows.length === 0) return [];
  const apps = new Map(
    db
      .select({ id: app.id, num: app.num })
      .from(app)
      .where(inArray(app.num, [...new Set(rows.map((r) => r.app_num))]))
      .all()
      .map((a) => [a.num, a.id]),
  );
  const fresh: FreshRelease[] = [];
  db.transaction((tx) => {
    for (const r of rows) {
      const appId = apps.get(r.app_num);
      if (!appId) continue;
      const version = r.release.slice(0, VERSION_MAX);
      const known = tx
        .select({ id: appRelease.id, firstSeen: appRelease.firstSeen })
        .from(appRelease)
        .where(
          and(eq(appRelease.appId, appId), eq(appRelease.version, version)),
        )
        .get();
      if (!known) {
        tx.insert(appRelease)
          .values({
            id: newId(),
            appId,
            version,
            firstSeen: r.first,
            lastSeen: r.last,
            events: r.count,
            createdAt: now,
          })
          .run();
        fresh.push({ appId, version, firstSeen: r.first });
        continue;
      }
      tx.update(appRelease)
        .set({
          firstSeen: sql`coalesce(min(${appRelease.firstSeen}, ${r.first}), ${r.first})`,
          lastSeen: sql`max(coalesce(${appRelease.lastSeen}, 0), ${r.last})`,
          events: sql`${appRelease.events} + ${r.count}`,
        })
        .where(eq(appRelease.id, known.id))
        .run();
      if (known.firstSeen === null)
        fresh.push({ appId, version, firstSeen: r.first });
    }
  });
  return fresh;
}

/**
 * Resolves the issues waiting for a next release that has now reported in:
 * a release of their app first seen after the ask, later than the one
 * named then, that their own events in this pull did not name. Returns
 * them, with the release, for their alerts.
 */
export function resolveForReleases(
  db: Db,
  fresh: readonly FreshRelease[],
  now: number,
): Array<{ issueId: string; version: string }> {
  const out: Array<{ issueId: string; version: string }> = [];
  if (fresh.length === 0) return out;
  db.transaction((tx) => {
    for (const f of fresh) {
      const waiting = tx
        .select()
        .from(issue)
        .where(
          and(
            eq(issue.appId, f.appId),
            eq(issue.status, "unresolved"),
            isNotNull(issue.resolveAfter),
            isNull(issue.resolvedInRelease),
          ),
        )
        .all()
        .filter((it) => {
          const after = it.resolveAfter;
          if (
            after === null ||
            after === f.version ||
            it.resolveAfterAt === null
          )
            return false;
          // Its events in this pull named the new release: still broken there.
          if (it.lastRelease === f.version) return false;
          if (f.firstSeen <= it.resolveAfterAt) return false;
          // After the release named at the ask, by version when both read
          // as semver: a staging build or an old client is not the fix.
          if (after === "") return true;
          const order = compareReleases(
            { version: f.version, firstSeen: f.firstSeen },
            { version: after, firstSeen: firstSeenOf(tx, f.appId, after) },
          );
          return order === null || order > 0;
        });
      for (const it of waiting) {
        tx.update(issue)
          .set({
            status: "resolved",
            resolvedAt: now,
            archivedUntil: null,
            resolvedInRelease: f.version,
          })
          .where(eq(issue.id, it.id))
          .run();
        tx.insert(issueActivity)
          .values({
            id: newId(),
            issueId: it.id,
            kind: "resolved",
            body: `in release ${f.version}`,
            createdAt: now,
          })
          .run();
        out.push({ issueId: it.id, version: f.version });
      }
    }
  });
  return out;
}

/**
 * An app's newest release by first event; a release made (by sentry-cli,
 * say) that no event has named yet only counts when none has been seen,
 * and then the newest made. Null with none. A "resolve in the next
 * release" must not name a release that has not arrived: its own arrival
 * would be skipped as the one named at the ask.
 */
export function newestRelease(db: Db, appId: string): string | null {
  const seen = db
    .select({ version: appRelease.version })
    .from(appRelease)
    .where(and(eq(appRelease.appId, appId), isNotNull(appRelease.firstSeen)))
    .orderBy(desc(appRelease.firstSeen), desc(appRelease.createdAt))
    .get();
  if (seen) return seen.version;
  const made = db
    .select({ version: appRelease.version })
    .from(appRelease)
    .where(eq(appRelease.appId, appId))
    .orderBy(desc(appRelease.createdAt))
    .get();
  return made?.version ?? null;
}

/**
 * The newest release of each of `appIds` in one statement, by the rule
 * `newestRelease` has: the newest by first event, else the newest made.
 * An app with no release is not in the map. An app's newest seen release
 * is read off the end of its index, not picked from all its releases: an
 * app that deploys many times a day has thousands. One never seen falls
 * back to the newest made, sorted as `newestRelease` sorts it.
 */
export function newestReleases(db: Db, appIds: string[]): Map<string, string> {
  const out = new Map<string, string>();
  if (appIds.length === 0) return out;
  const rows = db.all<{ id: string; version: string | null }>(sql`
    SELECT ${app.id} AS id, COALESCE(
      (SELECT r.version FROM app_release r
        WHERE r.app_id = ${app.id} AND r.first_seen IS NOT NULL
        ORDER BY r.first_seen DESC, r.created_at DESC LIMIT 1),
      (SELECT r.version FROM app_release r
        WHERE r.app_id = ${app.id}
        ORDER BY r.created_at DESC LIMIT 1)
    ) AS version
    FROM ${app}
    WHERE ${inArray(app.id, appIds)}`);
  for (const r of rows) if (r.version !== null) out.set(r.id, r.version);
  return out;
}

/** The ids of an app's releases by version, for the versions that have a page. */
export function releaseIds(
  db: Db,
  appId: string,
  versions: Array<string | null | undefined>,
): Map<string, string> {
  const wanted = [...new Set(versions.filter((v): v is string => !!v))];
  if (wanted.length === 0) return new Map();
  const rows = db
    .select({ id: appRelease.id, version: appRelease.version })
    .from(appRelease)
    .where(
      and(eq(appRelease.appId, appId), inArray(appRelease.version, wanted)),
    )
    .all();
  return new Map(rows.map((r) => [r.version, r.id]));
}

/** Makes a release if the app has none of that version (sentry-cli releases new). */
export function ensureRelease(
  db: Db,
  appId: string,
  version: string,
  now: number,
): AppRelease {
  const v = version.slice(0, VERSION_MAX);
  db.insert(appRelease)
    .values({ id: newId(), appId, version: v, createdAt: now })
    .onConflictDoNothing()
    .run();
  const row = db
    .select()
    .from(appRelease)
    .where(and(eq(appRelease.appId, appId), eq(appRelease.version, v)))
    .get();
  if (!row) throw new Error("release vanished");
  return row;
}

export interface ReleaseListRow {
  release: AppRelease;
  app: Pick<App, "id" | "name" | "slug" | "pageId" | "projectId">;
  newIssues: number;
  regressions: number;
  resolved: number;
}

/** When a release counts from in lists: its first event, else when it was made. */
export const releaseAt = sql<number>`coalesce(${appRelease.firstSeen}, ${appRelease.createdAt})`;

/**
 * Some apps' releases, newest first (an id breaks a tie), each with what
 * it brought; for the API's pages, only those listed after `before`.
 */
export function listReleases(
  db: Db,
  appIds: string[],
  limit = 100,
  before?: { at: number; id: string },
): ReleaseListRow[] {
  if (appIds.length === 0) return [];
  const rows = db
    .select({
      release: appRelease,
      appId: app.id,
      appName: app.name,
      appSlug: app.slug,
      appPage: app.pageId,
      appProject: app.projectId,
      newIssues: sql<number>`(SELECT count(*) FROM ${issue} i WHERE i.app_id = ${appRelease.appId} AND i.first_release = ${appRelease.version})`,
      regressions: sql<number>`(SELECT count(*) FROM ${issueActivity} a JOIN ${issue} i ON i.id = a.issue_id WHERE i.app_id = ${appRelease.appId} AND a.kind = 'regressed' AND a.body = ${appRelease.version})`,
      resolved: sql<number>`(SELECT count(*) FROM ${issue} i WHERE i.app_id = ${appRelease.appId} AND i.resolved_in_release = ${appRelease.version})`,
    })
    .from(appRelease)
    .innerJoin(app, eq(app.id, appRelease.appId))
    .where(
      and(
        inArray(appRelease.appId, appIds),
        before
          ? sql`(${releaseAt} < ${before.at} OR (${releaseAt} = ${before.at} AND ${appRelease.id} < ${before.id}))`
          : undefined,
      ),
    )
    .orderBy(sql`${releaseAt} DESC`, desc(appRelease.id))
    .limit(limit)
    .all();
  return rows.map((r) => ({
    release: r.release,
    app: {
      id: r.appId,
      name: r.appName,
      slug: r.appSlug,
      pageId: r.appPage,
      projectId: r.appProject,
    },
    newIssues: Number(r.newIssues),
    regressions: Number(r.regressions),
    resolved: Number(r.resolved),
  }));
}

/** When a release counts from, as listReleases sorts them. */
export function releaseTime(r: Pick<AppRelease, "firstSeen" | "createdAt">) {
  return r.firstSeen ?? r.createdAt;
}

/** How long after a deploy's newest release its other apps' releases still belong to it. */
export const DEPLOY_SPAN_MS = 10 * 60_000;

/** What grouping reads of a release row: when it counts from, its app and the app's project. */
export interface DeployPart {
  at: number;
  appId: string;
  /** Null for an app without a project: its releases stand alone. */
  projectId: string | null;
}

/**
 * Release rows as deploys: one deploy of a project with four apps is one
 * group, not four rows. The rows come newest first, as listReleases gives
 * them. A row joins its project's group above it (rows of other projects
 * may lie between) when its app is not in that group yet and it is within
 * 10 minutes of the group's newest row; else it starts a group. Groups
 * stay in the order of their newest rows, and rows keep theirs inside.
 */
export function groupDeploys<T>(
  rows: readonly T[],
  part: (row: T) => DeployPart,
): T[][] {
  const groups: T[][] = [];
  /** Each project's latest group: its newest row's time and its apps. */
  const open = new Map<
    string,
    { rows: T[]; newest: number; apps: Set<string> }
  >();
  for (const row of rows) {
    const p = part(row);
    const held = p.projectId === null ? undefined : open.get(p.projectId);
    if (
      held &&
      !held.apps.has(p.appId) &&
      held.newest - p.at <= DEPLOY_SPAN_MS
    ) {
      held.rows.push(row);
      held.apps.add(p.appId);
      continue;
    }
    const made = [row];
    groups.push(made);
    if (p.projectId !== null)
      open.set(p.projectId, {
        rows: made,
        newest: p.at,
        apps: new Set([p.appId]),
      });
  }
  return groups;
}

/** What merging reads of a release row: its version, its time, its app and the app's project. */
export interface DeployRelease {
  release: Pick<AppRelease, "version" | "firstSeen" | "createdAt">;
  app: Pick<App, "id" | "projectId">;
}

/** What merging reads of a deploy marker: its page and that page's project. */
export interface DeployMark {
  ts: number;
  version: string;
  pageId: string;
  /** Null for a page without a project: its markers stand alone. */
  projectId: string | null;
}

/**
 * One deploy of a project: the releases its apps reported together and
 * the markers its status pages got for it. Either may be empty, not both.
 */
export interface MergedDeploy<R, M> {
  /** When it shipped: its latest marker's time, else its newest release's. */
  at: number;
  projectId: string | null;
  /** Newest first, as listReleases gives them. */
  releases: R[];
  /** Newest first. */
  markers: M[];
}

/**
 * Releases and deploy markers as one list of deploys, newest first.
 * The release rows come newest first and are grouped as `groupDeploys`
 * has it. A marker belongs to a group of its own project when it is its
 * page's earliest to name one of the group's releases
 * (`deployNamesRelease`), else when it is within 10 minutes of the
 * group's newest release, before or after; with several such groups, the
 * nearest in time. A later marker that names the release again is a
 * redeploy or a rollback: it does not move the deploy it names. A marker
 * that belongs to none is a deploy of its own, together with the markers
 * of its project's other pages within 10 minutes of it.
 */
export function mergeDeploys<R extends DeployRelease, M extends DeployMark>(
  rows: readonly R[],
  marks: readonly M[],
): MergedDeploy<R, M>[] {
  const groups = groupDeploys(rows, (r) => ({
    at: releaseTime(r.release),
    appId: r.app.id,
    projectId: r.app.projectId,
  })).map((releases) => ({
    newest: releaseTime(releases[0].release),
    projectId: releases[0].app.projectId,
    releases,
    markers: [] as M[],
  }));
  type Group = (typeof groups)[number];
  const byProject = new Map<string, Group[]>();
  for (const g of groups) {
    if (g.projectId === null) continue;
    const list = byProject.get(g.projectId);
    if (list) list.push(g);
    else byProject.set(g.projectId, [g]);
  }
  const nearest = (of: Group[], ts: number) =>
    of.reduce<Group | undefined>(
      (best, g) =>
        !best || Math.abs(g.newest - ts) < Math.abs(best.newest - ts)
          ? g
          : best,
      undefined,
    );
  const sorted = [...marks]
    .sort((a, b) => b.ts - a.ts)
    .map((m) => {
      const own =
        m.projectId === null ? [] : (byProject.get(m.projectId) ?? []);
      const names = nearest(
        own.filter((g) =>
          g.releases.some((r) =>
            deployNamesRelease(m.version, r.release.version),
          ),
        ),
        m.ts,
      );
      return { m, own, names };
    });
  // Each group's first marker by page among those that name it: read
  // newest first, the last one written is the earliest.
  const first = new Map<Group, Map<string, M>>();
  for (const { m, names } of sorted) {
    if (!names) continue;
    const pages = first.get(names);
    if (pages) pages.set(m.pageId, m);
    else first.set(names, new Map([[m.pageId, m]]));
  }
  const alone: M[] = [];
  for (const { m, own, names } of sorted) {
    const held =
      names && first.get(names)?.get(m.pageId) === m
        ? names
        : nearest(
            own.filter((g) => Math.abs(g.newest - m.ts) <= DEPLOY_SPAN_MS),
            m.ts,
          );
    if (held) held.markers.push(m);
    else alone.push(m);
  }
  const out: MergedDeploy<R, M>[] = [
    ...groups.map((g) => ({
      at: g.markers[0]?.ts ?? g.newest,
      projectId: g.projectId,
      releases: g.releases,
      markers: g.markers,
    })),
    // Markers with no release: a page takes the place an app has above.
    ...groupDeploys(alone, (m) => ({
      at: m.ts,
      appId: m.pageId,
      projectId: m.projectId,
    })).map((markers) => ({
      at: markers[0].ts,
      projectId: markers[0].projectId,
      releases: [] as R[],
      markers,
    })),
  ];
  // Sorting keeps the order given at the same moment: releases first.
  return out.sort((a, b) => b.at - a.at);
}

/**
 * A deploy's versions, to name it by: its releases', then those of its
 * markers that name none of them and are not said already.
 */
export function deployVersions(d: {
  releases: readonly DeployRelease[];
  markers: readonly Pick<DeployMark, "version">[];
}): string[] {
  const out = d.releases.map((r) => r.release.version);
  for (const m of d.markers)
    if (!out.some((v) => v === m.version || deployNamesRelease(m.version, v)))
      out.push(m.version);
  return out;
}

/**
 * How far back markers are read beside releases read newest first, up to
 * `limit` of them: with the list full, from 10 minutes before its oldest
 * release, since older releases are not in it; null (as far as there are
 * any) with every release read.
 */
export function marksSince(
  rows: readonly DeployRelease[],
  limit: number,
): number | null {
  if (rows.length === 0 || rows.length < limit) return null;
  return releaseTime(rows[rows.length - 1].release) - DEPLOY_SPAN_MS;
}

/** Releases a list of deploys shows at most. */
export const DEPLOY_LIST_RELEASES = 100;
/** Markers read beside them at most, the newest. */
export const DEPLOY_LIST_MARKS = 200;

/**
 * A scope's deploys, newest first: the newest 100 releases of `appIds`
 * with the markers on the project's status pages (every page of the team
 * with no project named) over the time those releases span. With `alone`
 * false, a deploy that is markers only is left out: for a list narrowed
 * to some apps.
 */
export function deployList(
  db: Db,
  teamId: string,
  projectId: string | null,
  appIds: string[],
  alone = true,
): MergedDeploy<ReleaseListRow, PageDeploy>[] {
  const rows = listReleases(db, appIds, DEPLOY_LIST_RELEASES);
  const marks = scopeDeploys(db, teamId, projectId, {
    since: marksSince(rows, DEPLOY_LIST_RELEASES),
    limit: DEPLOY_LIST_MARKS,
  });
  const deploys = mergeDeploys(rows, marks);
  return alone ? deploys : deploys.filter((d) => d.releases.length > 0);
}

/** A release with its app, as a deploy holds it. */
export type ReleaseOfApp = Pick<ReleaseListRow, "release" | "app">;

/**
 * The releases of a project's apps, or of every app of the team with no
 * project named, that count from a span of time, newest first (oldest
 * first when asked), `limit` at most.
 */
export function releasesBetween(
  db: Db,
  teamId: string,
  projectId: string | null,
  span: {
    from?: number | null;
    to?: number | null;
    limit: number;
    oldestFirst?: boolean;
  },
): ReleaseOfApp[] {
  const way = span.oldestFirst ? asc : desc;
  return db
    .select({
      release: appRelease,
      app: {
        id: app.id,
        name: app.name,
        slug: app.slug,
        pageId: app.pageId,
        projectId: app.projectId,
      },
    })
    .from(appRelease)
    .innerJoin(app, eq(app.id, appRelease.appId))
    .where(
      and(
        eq(app.teamId, teamId),
        projectId === null ? undefined : eq(app.projectId, projectId),
        span.from == null ? undefined : gte(releaseAt, span.from),
        span.to == null ? undefined : lt(releaseAt, span.to),
      ),
    )
    .orderBy(way(releaseAt), way(appRelease.id))
    .limit(span.limit)
    .all();
}

/** Releases read around one to find its deploy, and markers either side of it. */
const AROUND_RELEASES = 200;
const AROUND_MARKS = 500;
const AROUND_MARKS_MS = 30 * 24 * 60 * 60_000;

/**
 * The deploy a release was part of, as the list of its project's deploys
 * has it: the releases its project's other apps reported with it and the
 * markers on the project's pages that belong to it. The project's
 * releases are grouped from the nearest gap of more than 10 minutes above
 * it, where a group always starts, so a busy project is not read whole.
 * Markers are read from 30 days either side. An app without a project
 * has a deploy of its release alone.
 */
export function deployOf(
  db: Db,
  teamId: string,
  r: AppRelease,
  a: Pick<App, "id" | "name" | "slug" | "pageId" | "projectId">,
): MergedDeploy<ReleaseOfApp, PageDeploy> {
  const own: ReleaseOfApp = {
    release: r,
    app: {
      id: a.id,
      name: a.name,
      slug: a.slug,
      pageId: a.pageId,
      projectId: a.projectId,
    },
  };
  const at = releaseTime(r);
  const single = { at, projectId: a.projectId, releases: [own], markers: [] };
  if (a.projectId === null) return single;
  // Oldest first, from the oldest that can be in its group.
  const near = releasesBetween(db, teamId, a.projectId, {
    from: at - DEPLOY_SPAN_MS,
    limit: AROUND_RELEASES,
    oldestFirst: true,
  });
  let top = near.findIndex((x) => x.release.id === r.id);
  if (top < 0) return single;
  while (
    top + 1 < near.length &&
    releaseTime(near[top + 1].release) - releaseTime(near[top].release) <=
      DEPLOY_SPAN_MS
  )
    top++;
  const marks = scopeDeploys(db, teamId, a.projectId, {
    since: at - AROUND_MARKS_MS,
    until: at + AROUND_MARKS_MS,
    limit: AROUND_MARKS,
  });
  return (
    mergeDeploys(near.slice(0, top + 1).reverse(), marks).find((d) =>
      d.releases.some((x) => x.release.id === r.id),
    ) ?? single
  );
}

/** A release of one of a team's apps, by its id. */
export function teamRelease(
  db: Db,
  teamId: string,
  id: string,
): { release: AppRelease; app: App } | undefined {
  return (
    db
      .select({ release: appRelease, app })
      .from(appRelease)
      .innerJoin(app, eq(app.id, appRelease.appId))
      .where(and(eq(appRelease.id, id), eq(app.teamId, teamId)))
      .get() ?? undefined
  );
}

/** The issues a release brought, brought back and closed. */
export function releaseIssues(
  db: Db,
  r: AppRelease,
): { made: Issue[]; regressed: Issue[]; resolved: Issue[] } {
  const made = db
    .select()
    .from(issue)
    .where(and(eq(issue.appId, r.appId), eq(issue.firstRelease, r.version)))
    .orderBy(desc(issue.lastSeen))
    .limit(200)
    .all();
  const regressed = db
    .selectDistinct({ it: issue })
    .from(issueActivity)
    .innerJoin(issue, eq(issue.id, issueActivity.issueId))
    .where(
      and(
        eq(issue.appId, r.appId),
        eq(issueActivity.kind, "regressed"),
        eq(issueActivity.body, r.version),
      ),
    )
    .limit(200)
    .all()
    .map((x) => x.it);
  const resolved = db
    .select()
    .from(issue)
    .where(
      and(eq(issue.appId, r.appId), eq(issue.resolvedInRelease, r.version)),
    )
    .limit(200)
    .all();
  return { made, regressed, resolved };
}

/**
 * Whether a deploy marker names a release: the same version, or the part
 * after the release's last "@" ("web@1.4.0" and "1.4.0"), a leading "v"
 * either way.
 */
export function deployNamesRelease(
  deployVersion: string,
  release: string,
): boolean {
  const bare = (v: string) => v.trim().replace(/^v(?=\d)/i, "");
  const d = bare(deployVersion);
  const at = release.lastIndexOf("@");
  return d === bare(release) || (at >= 0 && d === bare(release.slice(at + 1)));
}

/** The deploy marker on the app's page for a release, the latest if several. */
export function releaseDeploy(
  db: Db,
  a: Pick<App, "pageId">,
  version: string,
): Deploy | undefined {
  if (!a.pageId) return undefined;
  return db
    .select()
    .from(deploy)
    .where(eq(deploy.pageId, a.pageId))
    .orderBy(desc(deploy.ts))
    .limit(500)
    .all()
    .find((d) => deployNamesRelease(d.version, version));
}
