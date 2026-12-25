import { and, desc, eq, gte, lt } from "drizzle-orm";
import type { Db } from "@/db";
import { deploy, statusPage, type Deploy } from "@/db/schema";
import { newId } from "./ids";
import { pageMonitorIds } from "./incident-ops";
import { setting } from "./settings";

/**
 * Deploy markers: a version and a moment, drawn as a tick on the
 * response-time chart so a latency change that lines up with a release
 * reads as one. Posted from CI through the API, kept for the recordDays setting.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export interface DeployInput {
  version: string;
  url?: string | null;
  note?: string | null;
  /** When it happened. Defaults to now. */
  ts?: number | null;
  /** Monitors it touched; empty means the whole page. */
  monitorIds?: string[];
}

export function recordDeploy(
  db: Db,
  pageId: string,
  input: DeployInput,
  now: number,
): { deploy: Deploy } | { error: string } {
  const version = input.version.trim();
  if (version === "")
    return { error: "Say what was deployed: a version, a tag, a commit." };
  if (version.length > 80)
    return { error: "Keep the version to 80 characters." };
  const url = input.url?.trim() ? input.url.trim() : null;
  if (url !== null && (url.length > 500 || !/^https?:\/\//i.test(url)))
    return { error: "The URL has to start with http:// or https://." };
  const note = input.note?.trim() ? input.note.trim() : null;
  if (note !== null && note.length > 500)
    return { error: "Keep the note to 500 characters." };
  const ts = input.ts ?? now;
  if (
    !Number.isFinite(ts) ||
    ts > now + 5 * 60_000 ||
    ts < now - setting("recordDays") * DAY_MS
  )
    return {
      error: `The time has to be within the last ${setting("recordDays")} days and not in the future.`,
    };
  const requested = input.monitorIds ?? [];
  const monitorIds = pageMonitorIds(db, pageId, requested);
  if (requested.length > 0 && monitorIds.length === 0)
    return { error: "None of those monitors are on this page." };
  const id = newId();
  db.insert(deploy)
    .values({
      id,
      pageId,
      version,
      url,
      note,
      monitorIds: monitorIds.length > 0 ? JSON.stringify(monitorIds) : null,
      ts,
      createdAt: new Date(now),
    })
    .run();
  const row = db.select().from(deploy).where(eq(deploy.id, id)).get();
  if (!row) throw new Error("deploy vanished");
  return { deploy: row };
}

/** Deploys on a page between two moments, newest first. */
export function deploysBetween(
  db: Db,
  pageId: string,
  since: number,
  until: number,
): Deploy[] {
  return db
    .select()
    .from(deploy)
    .where(
      and(
        eq(deploy.pageId, pageId),
        gte(deploy.ts, since),
        lt(deploy.ts, until),
      ),
    )
    .orderBy(desc(deploy.ts))
    .all();
}

/** A deploy marker with the status page it is on and that page's project. */
export interface PageDeploy {
  id: string;
  pageId: string;
  pageName: string;
  /** Null for a page without a project: its markers stand alone. */
  projectId: string | null;
  version: string;
  url: string | null;
  note: string | null;
  ts: number;
}

/**
 * The deploy markers on a project's status pages, or on every page of the
 * team with no project named, newest first (an id breaks a tie): those in
 * a span of time when one is given, and `limit` of them at most.
 */
export function scopeDeploys(
  db: Db,
  teamId: string,
  projectId: string | null,
  span: { since?: number | null; until?: number | null; limit: number },
): PageDeploy[] {
  return db
    .select({
      id: deploy.id,
      pageId: deploy.pageId,
      pageName: statusPage.name,
      projectId: statusPage.projectId,
      version: deploy.version,
      url: deploy.url,
      note: deploy.note,
      ts: deploy.ts,
    })
    .from(deploy)
    .innerJoin(statusPage, eq(statusPage.id, deploy.pageId))
    .where(
      and(
        eq(statusPage.userId, teamId),
        projectId === null ? undefined : eq(statusPage.projectId, projectId),
        span.since == null ? undefined : gte(deploy.ts, span.since),
        span.until == null ? undefined : lt(deploy.ts, span.until),
      ),
    )
    .orderBy(desc(deploy.ts), desc(deploy.id))
    .limit(span.limit)
    .all();
}

export function listDeploys(db: Db, pageId: string, limit = 50): Deploy[] {
  return db
    .select()
    .from(deploy)
    .where(eq(deploy.pageId, pageId))
    .orderBy(desc(deploy.ts))
    .limit(limit)
    .all();
}

export function deleteDeploy(db: Db, pageId: string, id: string): boolean {
  return (
    db
      .delete(deploy)
      .where(and(eq(deploy.id, id), eq(deploy.pageId, pageId)))
      .run().changes > 0
  );
}

export function pruneDeploys(db: Db, now: number): number {
  return db
    .delete(deploy)
    .where(lt(deploy.ts, now - setting("recordDays") * DAY_MS))
    .run().changes;
}

/** The monitor ids a deploy names, or null for the whole page. */
export function deployMonitorIds(row: Deploy): string[] | null {
  if (!row.monitorIds) return null;
  try {
    const parsed: unknown = JSON.parse(row.monitorIds);
    return Array.isArray(parsed)
      ? parsed.filter((v): v is string => typeof v === "string")
      : null;
  } catch {
    return null;
  }
}

/** What a chart draws: the moment and a label. */
export interface DeployMarker {
  id: string;
  ts: number;
  version: string;
  url: string | null;
  note: string | null;
}

/** The markers that apply to one monitor in a window. */
export function markersFor(rows: Deploy[], monitorId: string): DeployMarker[] {
  return rows
    .filter((d) => {
      const ids = deployMonitorIds(d);
      return ids === null || ids.includes(monitorId);
    })
    .map((d) => ({
      id: d.id,
      ts: d.ts,
      version: d.version,
      url: d.url,
      note: d.note,
    }));
}
