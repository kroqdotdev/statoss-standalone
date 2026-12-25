import { and, asc, eq, isNull } from "drizzle-orm";
import type { Db } from "@/db";
import {
  alert,
  app,
  project,
  statusPage,
  type App,
  type Project,
  type StatusPage,
  alertSource,
} from "@/db/schema";
import { MARK_HUES, hueAt, markOf, type AppMarkData } from "./app-mark";
import { newId } from "./ids";
import { projectOnCallPage } from "./on-call-page";
import { visiblePage } from "./page-visibility";

/**
 * Projects: one product a team runs, holding its status pages and its
 * apps. Every page and every app is in exactly one. A page made on its own
 * gets a project of its name, as an app does; either can be moved to
 * another project, and a project is removed once nothing is left in it.
 *
 * A project may also hold an on-call page (src/lib/on-call-page.ts): a
 * status_page row marked internal that carries on-call when the project
 * has no status page. It is not one of the project's pages: it never
 * makes a project, is never moved, and does not keep its project from
 * being removed, except that a project is not removed while it would take
 * on-call's alerts with it.
 */

export const PROJECT_NAME_MAX = 80;
export const PROJECT_SLUG_MAX = 40;
export const MAX_PROJECTS = 150;

/** A transaction or the database: what a write inside createApp or createPage is given. */
type Tx = Pick<Db, "select" | "insert" | "update" | "delete">;

export function teamProjects(db: Tx, teamId: string): Project[] {
  return db
    .select()
    .from(project)
    .where(eq(project.teamId, teamId))
    .orderBy(asc(project.name), asc(project.createdAt))
    .all();
}

export function teamProject(
  db: Tx,
  teamId: string,
  id: string,
): Project | undefined {
  return db
    .select()
    .from(project)
    .where(and(eq(project.id, id), eq(project.teamId, teamId)))
    .get();
}

export function projectBySlug(
  db: Tx,
  teamId: string,
  slug: string,
): Project | undefined {
  return db
    .select()
    .from(project)
    .where(and(eq(project.slug, slug), eq(project.teamId, teamId)))
    .get();
}

/** "Checkout API" as "checkout-api". */
function slugify(name: string): string {
  const s = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, PROJECT_SLUG_MAX)
    .replace(/-+$/, "");
  return s || "project";
}

function freeSlug(db: Tx, teamId: string, name: string): string {
  const base = slugify(name);
  const taken = new Set(teamProjects(db, teamId).map((p) => p.slug));
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) {
    const suffix = `-${i}`;
    const slug = `${base.slice(0, PROJECT_SLUG_MAX - suffix.length)}${suffix}`;
    if (!taken.has(slug)) return slug;
  }
}

/** The hue the team's projects use least, the first of the list on a tie. */
function nextHue(db: Tx, teamId: string): Project["hue"] {
  const used = new Map<string, number>();
  for (const p of teamProjects(db, teamId))
    used.set(p.hue, (used.get(p.hue) ?? 0) + 1);
  let best: Project["hue"] = MARK_HUES[0];
  for (const hue of MARK_HUES)
    if ((used.get(hue) ?? 0) < (used.get(best) ?? 0)) best = hue;
  return best;
}

function nameProblem(name: string): string | null {
  if (name === "") return "Give it a name.";
  if (name.length > PROJECT_NAME_MAX)
    return `Keep the name to ${PROJECT_NAME_MAX} characters.`;
  return null;
}

/** Inserts a project and gives its row. The caller has checked the name. */
function insertProject(
  db: Tx,
  teamId: string,
  name: string,
  now: number,
): Project {
  const row: Project = {
    id: newId(),
    teamId,
    name,
    slug: freeSlug(db, teamId, name),
    hue: nextHue(db, teamId),
    createdAt: now,
  };
  db.insert(project).values(row).run();
  return row;
}

export function createProject(
  db: Db,
  teamId: string,
  input: { name: string },
  now: number,
): { project: Project } | { error: string } {
  const name = input.name.trim();
  const problem = nameProblem(name);
  if (problem) return { error: problem };
  if (teamProjects(db, teamId).length >= MAX_PROJECTS)
    return { error: `Keep at most ${MAX_PROJECTS} projects.` };
  return {
    project: db.transaction((tx) => insertProject(tx, teamId, name, now)),
  };
}

/** Why the team cannot have another project, or null. */
export function projectRoomProblem(db: Tx, teamId: string): string | null {
  return teamProjects(db, teamId).length >= MAX_PROJECTS
    ? `Keep at most ${MAX_PROJECTS} projects.`
    : null;
}

/** Whether a project's on-call holds sources or alerts that removing it would take. */
export function projectOnCallHolds(db: Tx, projectId: string): boolean {
  const onCall = projectOnCallPage(db, projectId);
  return onCall !== undefined && holdsOnCall(db, onCall.id);
}

/** Said when a project stays because removing it would take its on-call. */
export const ON_CALL_ALERTS_KEEP =
  "The project stays: its on-call has sources or alerts.";

/**
 * Whether removing the page would take anything someone set up or was
 * paged about: a source (its key is in senders' settings, and the app's
 * rules hang on it) or an alert.
 */
function holdsOnCall(db: Tx, pageId: string): boolean {
  return (
    db
      .select({ id: alertSource.id })
      .from(alertSource)
      .where(eq(alertSource.pageId, pageId))
      .get() !== undefined ||
    db
      .select({ id: alert.id })
      .from(alert)
      .where(eq(alert.pageId, pageId))
      .get() !== undefined
  );
}

/**
 * Removes a project that a removal left with nothing in it: the last page
 * or app taken out of a project takes the project with it, so making and
 * removing pages and apps does not leave empty projects behind. A project
 * made empty on purpose is never touched: nothing was removed from it.
 *
 * Its on-call page does not count as something in it while it is empty:
 * the page goes with the project. When it holds sources or alerts, which
 * would go too, the project stays instead and the reason is returned;
 * null otherwise. Removing such a project is a choice made on purpose
 * (removeProject, confirmed).
 */
export function dropIfEmpty(
  db: Tx,
  projectId: string | null | undefined,
): string | null {
  if (!projectId) return null;
  if (projectPages(db, projectId).length > 0) return null;
  if (projectApps(db, projectId).length > 0) return null;
  const onCall = projectOnCallPage(db, projectId);
  if (onCall) {
    if (holdsOnCall(db, onCall.id)) return ON_CALL_ALERTS_KEEP;
    db.delete(statusPage).where(eq(statusPage.id, onCall.id)).run();
  }
  db.delete(project).where(eq(project.id, projectId)).run();
  return null;
}

/**
 * The project a new page or app goes in: the one asked for, when it is the
 * team's; else, for an app that shows on a page, that page's; else a new
 * one of its name. Null when the one asked for is not the team's. Called
 * inside the transaction that makes the page or the app.
 */
export function projectFor(
  tx: Tx,
  teamId: string,
  want: { projectId?: string | null; pageId?: string | null; name: string },
  now: number,
): string | null {
  if (want.projectId)
    return teamProject(tx, teamId, want.projectId)?.id ?? null;
  if (want.pageId) {
    // An on-call page never places anything: it is not a status page.
    const page = tx
      .select({
        id: statusPage.id,
        name: statusPage.name,
        projectId: statusPage.projectId,
      })
      .from(statusPage)
      .where(
        and(
          eq(statusPage.id, want.pageId),
          eq(statusPage.userId, teamId),
          visiblePage,
        ),
      )
      .get();
    if (page?.projectId) return page.projectId;
    if (page) {
      // A page from before projects that no start has reached yet.
      const made = insertProject(tx, teamId, clip(page.name), now);
      tx.update(statusPage)
        .set({ projectId: made.id })
        .where(eq(statusPage.id, page.id))
        .run();
      return made.id;
    }
  }
  return insertProject(tx, teamId, clip(want.name), now).id;
}

function clip(name: string): string {
  return name.trim().slice(0, PROJECT_NAME_MAX) || "Project";
}

/** Why a slug the owner typed will not do, or null. */
function slugProblem(db: Tx, p: Project, slug: string): string | null {
  if (
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) ||
    slug.length > PROJECT_SLUG_MAX
  )
    return `Use lowercase letters, digits and dashes, up to ${PROJECT_SLUG_MAX}.`;
  const taken = projectBySlug(db, p.teamId, slug);
  return taken && taken.id !== p.id ? "Another project has that slug." : null;
}

export function updateProject(
  db: Db,
  teamId: string,
  id: string,
  change: { name?: string; slug?: string; hue?: string },
): { project: Project } | { error: string } {
  const p = teamProject(db, teamId, id);
  if (!p) return { error: "No such project." };
  const set: Partial<Pick<Project, "name" | "slug" | "hue">> = {};
  if (change.name !== undefined) {
    const name = change.name.trim();
    const problem = nameProblem(name);
    if (problem) return { error: problem };
    set.name = name;
  }
  if (change.slug !== undefined) {
    const slug = change.slug.trim();
    const problem = slugProblem(db, p, slug);
    if (problem) return { error: problem };
    set.slug = slug;
  }
  if (change.hue !== undefined) {
    if (!(MARK_HUES as readonly string[]).includes(change.hue))
      return { error: "Pick one of the colours." };
    set.hue = change.hue as Project["hue"];
  }
  if (Object.keys(set).length > 0)
    db.update(project).set(set).where(eq(project.id, p.id)).run();
  return { project: teamProject(db, teamId, id)! };
}

/** A project's status pages, by name; never its on-call page. */
export function projectPages(db: Tx, projectId: string): StatusPage[] {
  return db
    .select()
    .from(statusPage)
    .where(and(eq(statusPage.projectId, projectId), visiblePage))
    .orderBy(asc(statusPage.name))
    .all();
}

/** A project's apps, by name. */
export function projectApps(db: Tx, projectId: string): App[] {
  return db
    .select()
    .from(app)
    .where(eq(app.projectId, projectId))
    .orderBy(asc(app.name), asc(app.createdAt))
    .all();
}

/**
 * Moves an app to another of the team's projects. The page it shows on
 * stays only if that page is in the project too; else it shows on none:
 * a page is not picked for it, since showing on a page puts the app in
 * reach of that page's keys and under its maintenance windows. The
 * project it leaves goes with it when nothing is left there.
 */
export function moveApp(
  db: Db,
  teamId: string,
  appId: string,
  projectId: string,
): { ok: true; kept?: string } | { error: string } {
  const a = db
    .select()
    .from(app)
    .where(and(eq(app.id, appId), eq(app.teamId, teamId)))
    .get();
  const to = teamProject(db, teamId, projectId);
  if (!a || !to) return { error: "No such app or project." };
  if (a.projectId === to.id) return { ok: true };
  const pageId = projectPages(db, to.id).some((p) => p.id === a.pageId)
    ? a.pageId
    : null;
  // Why the project it left stays, when only its on-call's sources or alerts keep it.
  const kept = db.transaction((tx) => {
    tx.update(app)
      .set({ projectId: to.id, pageId })
      .where(eq(app.id, a.id))
      .run();
    return dropIfEmpty(tx, a.projectId);
  });
  return kept ? { ok: true, kept } : { ok: true };
}

/**
 * Moves a status page to another of the team's projects, and with it the
 * apps that show on it: they are the page's. The project it leaves goes
 * with it when nothing is left there. A project's on-call page stays in
 * its project, its alerts with it.
 */
export function movePage(
  db: Db,
  teamId: string,
  pageId: string,
  projectId: string,
): { ok: true; kept?: string } | { error: string } {
  const page = db
    .select({
      id: statusPage.id,
      projectId: statusPage.projectId,
      internal: statusPage.internal,
    })
    .from(statusPage)
    .where(and(eq(statusPage.id, pageId), eq(statusPage.userId, teamId)))
    .get();
  const to = teamProject(db, teamId, projectId);
  if (!page || !to) return { error: "No such page or project." };
  if (page.internal)
    return { error: "A project's on-call stays in its project." };
  if (page.projectId === to.id) return { ok: true };
  const kept = db.transaction((tx) => {
    tx.update(statusPage)
      .set({ projectId: to.id })
      .where(eq(statusPage.id, page.id))
      .run();
    tx.update(app)
      .set({ projectId: to.id })
      .where(and(eq(app.pageId, page.id), eq(app.teamId, teamId)))
      .run();
    return dropIfEmpty(tx, page.projectId);
  });
  return kept ? { ok: true, kept } : { ok: true };
}

/**
 * Removes a project with nothing in it. Its on-call page goes with it, and
 * that page's sources; while the page holds sources or alerts, removal
 * waits for the person's word (`withOnCall`).
 */
export function removeProject(
  db: Db,
  teamId: string,
  id: string,
  /** The person confirmed that its on-call sources and alerts go too. */
  withOnCall = false,
): { ok: true } | { error: string } {
  const p = teamProject(db, teamId, id);
  if (!p) return { error: "No such project." };
  if (projectPages(db, p.id).length > 0 || projectApps(db, p.id).length > 0)
    return {
      error: "Move or remove its status pages and apps first.",
    };
  const onCall = projectOnCallPage(db, p.id);
  if (onCall && !withOnCall && holdsOnCall(db, onCall.id))
    return {
      error: "Its on-call sources and alerts would be removed with it.",
    };
  db.transaction((tx) => {
    if (onCall) tx.delete(statusPage).where(eq(statusPage.id, onCall.id)).run();
    tx.delete(project).where(eq(project.id, p.id)).run();
  });
  return { ok: true };
}

/**
 * Gives every page and app without a project one: a page a project of its
 * name; an app its page's, or one of its own name. Run when the database
 * opens for writing, so rows from before projects, and any a path made
 * without one since, are in one from the next start. Returns how many rows
 * it placed.
 */
export function ensureProjects(db: Db, now: number): number {
  // Read and written in one transaction that takes the write lock first:
  // two processes opening the same file at once (build workers, tests)
  // place each row once, the second finding nothing left.
  return db.transaction(
    (tx) => {
      // An on-call page is always made in its project and never makes one.
      const pages = tx
        .select({
          id: statusPage.id,
          teamId: statusPage.userId,
          name: statusPage.name,
        })
        .from(statusPage)
        .where(and(isNull(statusPage.projectId), visiblePage))
        .orderBy(asc(statusPage.createdAt), asc(statusPage.id))
        .all();
      const apps = tx
        .select({
          id: app.id,
          teamId: app.teamId,
          name: app.name,
          pageId: app.pageId,
        })
        .from(app)
        .where(isNull(app.projectId))
        .orderBy(asc(app.createdAt), asc(app.id))
        .all();
      for (const p of pages) {
        const made = insertProject(tx, p.teamId, clip(p.name), now);
        tx.update(statusPage)
          .set({ projectId: made.id })
          .where(eq(statusPage.id, p.id))
          .run();
      }
      for (const a of apps) {
        const projectId = projectFor(
          tx,
          a.teamId,
          { pageId: a.pageId, name: a.name },
          now,
        );
        tx.update(app).set({ projectId }).where(eq(app.id, a.id)).run();
      }
      return pages.length + apps.length;
    },
    { behavior: "immediate" },
  );
}

/** Marks for a team's projects and apps, from the projects read once. */
export interface Marker {
  project(id: string | null | undefined): Project | undefined;
  /** A project's own mark. */
  ofProject(p: Pick<Project, "name" | "hue">): AppMarkData;
  /** An app's letters on its project's hue. */
  ofApp(a: Pick<App, "name" | "num" | "projectId">): AppMarkData;
}

export function markerOf(projects: Project[]): Marker {
  const byId = new Map(projects.map((p) => [p.id, p]));
  return {
    project: (id) => (id ? byId.get(id) : undefined),
    ofProject: (p) => markOf(p.name, p.hue),
    // An app without a project (until the next start) keeps a steady hue.
    ofApp: (a) =>
      markOf(a.name, byId.get(a.projectId ?? "")?.hue ?? hueAt(a.num)),
  };
}

export function teamMarker(db: Tx, teamId: string): Marker {
  return markerOf(teamProjects(db, teamId));
}
