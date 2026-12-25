import {
  and,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  lt,
  sql,
} from "drizzle-orm";
import type { Db } from "@/db";
import {
  app as appTable,
  appRelease,
  artifactBundle,
  issue,
  type App,
  type AppRelease,
  type ArtifactBundle,
} from "@/db/schema";
import { scopeDeploys } from "./deploys";
import type { Range } from "./filters";
import {
  deployVersions,
  marksSince,
  mergeDeploys,
  releasesBetween,
  type DeployMark,
  type DeployRelease,
  type MergedDeploy,
} from "./releases";

/**
 * What an app's page reads from SQLite beside the events: its releases in the range, to mark on the
 * charts, its issue counts and how far its setup is.
 */

/** An address's search, as a page is handed it. */
export type Search = Record<string, string | string[] | undefined>;

/** A search as a query string, every key with each of its values. */
export function searchQuery(params: Search): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params))
    for (const value of Array.isArray(v) ? v : v === undefined ? [] : [v])
      q.append(k, value);
  const text = q.toString();
  return text ? `?${text}` : "";
}

/**
 * Where an app's figures are: its own page. The built-in dashboard's old
 * address leads there with its search, so a range, an environment or a
 * filter in an old link still holds.
 */
export function appHomePath(appId: string, params: Search = {}): string {
  return `/app/apps/${appId}${searchQuery(params)}`;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Each range's bars: how long one is and how many there are. */
const STEPS: Record<Range, { bucketMs: number; buckets: number }> = {
  "1h": { bucketMs: MINUTE_MS, buckets: 60 },
  "24h": { bucketMs: 30 * MINUTE_MS, buckets: 48 },
  "7d": { bucketMs: 3 * HOUR_MS, buckets: 56 },
  "14d": { bucketMs: 6 * HOUR_MS, buckets: 56 },
  "30d": { bucketMs: 12 * HOUR_MS, buckets: 60 },
  "90d": { bucketMs: 2 * DAY_MS, buckets: 45 },
};

/**
 * The window a range's charts and counts cover: the range up to now, as
 * Explore, Issues and team dashboards read it, in the range's number of
 * bars.
 */
export function chartWindow(
  range: Range,
  now: number,
): { from: number; to: number; buckets: number } {
  const { bucketMs, buckets } = STEPS[range];
  return { from: now - buckets * bucketMs, to: now, buckets };
}

/** Deploys marked on a chart at most. */
export const MARKERS_MAX = 20;

/** A deploy on a chart: when it shipped and its versions. */
export interface DeployMarker {
  at: number;
  label: string;
}

/**
 * Deploys as a chart marks them: one marker a deploy, named by its
 * versions, the newest `max` of them, drawn oldest first.
 */
export function markersOf(
  deploys: readonly MergedDeploy<DeployRelease, DeployMark>[],
  max = MARKERS_MAX,
): DeployMarker[] {
  return [...deploys]
    .sort((a, b) => b.at - a.at)
    .slice(0, max)
    .reverse()
    .map((d) => ({ at: d.at, label: deployVersions(d).join(", ") }));
}

/** Releases, and markers, read for a chart's deploys: twenty deploys of several apps. */
const MARKER_READS = 100;

/**
 * How far before a window its deploys are read from: a deploy counts from
 * its marker, which may be older than its release's first event, and a
 * later marker of the same version is a deploy of its own.
 */
const MARKER_LEAD_MS = 30 * DAY_MS;

/**
 * The deploys every chart marks, for a window: a project's (the releases
 * of its apps and the markers on its status pages, merged as the Releases
 * list merges them, so a chart marks a deploy when the list dates it), or
 * every project's with none named. One marker a deploy, the newest twenty
 * that shipped in the window, oldest first.
 */
export function deployMarkers(
  db: Db,
  teamId: string,
  projectId: string | null,
  from: number,
  to: number,
): DeployMarker[] {
  const back = from - MARKER_LEAD_MS;
  const rows = releasesBetween(db, teamId, projectId, {
    from: back,
    to,
    limit: MARKER_READS,
  });
  const marks = scopeDeploys(db, teamId, projectId, {
    since: Math.max(back, marksSince(rows, MARKER_READS) ?? back),
    until: to,
    limit: MARKER_READS,
  });
  return markersOf(
    mergeDeploys(rows, marks).filter((d) => d.at >= from && d.at < to),
  );
}

/** An app's release on a team dashboard's chart. */
export interface ReleaseMarker {
  version: string;
  /** When its first event arrived. */
  at: number;
}

/** The apps' newest releases first seen in the range, oldest first. */
export function releaseMarkers(
  db: Db,
  apps: Pick<App, "id">[],
  from: number,
  to: number,
): ReleaseMarker[] {
  if (apps.length === 0) return [];
  return (
    db
      .select({ version: appRelease.version, at: appRelease.firstSeen })
      .from(appRelease)
      .where(
        and(
          inArray(
            appRelease.appId,
            apps.map((a) => a.id),
          ),
          isNotNull(appRelease.firstSeen),
          gte(appRelease.firstSeen, from),
          lt(appRelease.firstSeen, to),
        ),
      )
      // The newest, which are the ones looked for, drawn oldest first.
      .orderBy(desc(appRelease.firstSeen))
      .limit(MARKERS_MAX)
      .all()
      .reverse()
      .map((r) => ({ version: r.version, at: r.at ?? from }))
  );
}

export interface IssueCounts {
  /** First seen in the range. */
  fresh: number;
  unresolved: number;
}

/** The apps' new issues in the range and their unresolved issues now. */
export function issueCounts(
  db: Db,
  apps: Pick<App, "id">[],
  from: number,
): IssueCounts {
  if (apps.length === 0) return { fresh: 0, unresolved: 0 };
  const ids = apps.map((a) => a.id);
  const row = db
    .select({
      fresh: sql<number>`sum(case when ${issue.firstSeen} >= ${from} then 1 else 0 end)`,
      unresolved: sql<number>`sum(case when ${issue.status} = 'unresolved' then 1 else 0 end)`,
    })
    .from(issue)
    .where(inArray(issue.appId, ids))
    .get();
  return { fresh: row?.fresh ?? 0, unresolved: row?.unresolved ?? 0 };
}

/** Bundles the setup lists, the newest first. */
const BUNDLES_SHOWN = 10;

export interface SetupProgress {
  /** The newest release the app named, if it named one. */
  release: AppRelease | undefined;
  /** Its newest source map bundles, and how many it has in all. */
  bundles: ArtifactBundle[];
  bundleCount: number;
  /** The first step still to do, as a sentence; null with every step done. */
  open: string | null;
}

/** How far an app's setup is: errors arriving, a release named, source maps. */
export function setupProgress(
  db: Db,
  app: Pick<App, "id" | "firstEventAt">,
): SetupProgress {
  const release = db
    .select()
    .from(appRelease)
    .where(eq(appRelease.appId, app.id))
    .orderBy(desc(appRelease.createdAt))
    .get();
  const bundles = db
    .select()
    .from(artifactBundle)
    .where(eq(artifactBundle.appId, app.id))
    .orderBy(desc(artifactBundle.createdAt))
    .limit(BUNDLES_SHOWN)
    .all();
  const bundleCount =
    db
      .select({ n: count() })
      .from(artifactBundle)
      .where(eq(artifactBundle.appId, app.id))
      .get()?.n ?? 0;
  return {
    release,
    bundles,
    bundleCount,
    open:
      app.firstEventAt === null
        ? "No error has arrived."
        : !release
          ? "No release is named."
          : bundleCount === 0
            ? "Source maps are not uploaded."
            : null,
  };
}

/** One app of the team's, for its figures. */
export function dashboardApp(
  db: Db,
  teamId: string,
  appId: string,
): App | undefined {
  return db
    .select()
    .from(appTable)
    .where(and(eq(appTable.id, appId), eq(appTable.teamId, teamId)))
    .get();
}
