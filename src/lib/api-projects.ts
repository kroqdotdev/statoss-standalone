import type { Db } from "@/db";
import type { App, Project } from "@/db/schema";
import { ApiError, callerPages, requireWrite, type Caller } from "./api";
import { reachesEveryPage } from "./api-pages";
import { auditKey } from "./audit";
import {
  createProject,
  removeProject,
  teamProjects,
  updateProject,
} from "./projects";
import { keyApps } from "./api-schema";
import { callerApps } from "./sentry-api";

/**
 * Projects in the REST API and the MCP tools: the products a team runs,
 * each holding status pages and apps. A key held to one page (or a token
 * held to one app) reads only the project its page or app is in, and does
 * not make, change or remove projects, as it makes no pages.
 */

const bad = (message: string) => new ApiError(400, message, "bad_request");

const noSuchProject = () =>
  new ApiError(404, "No such project for this key.", "not_found");

/** The page and app lists of a project: what the caller reaches. */
function reach(db: Db, caller: Caller) {
  return {
    pages: callerPages(caller),
    apps: callerApps(db, caller),
  };
}

export function projectResource(p: Project, held: ReturnType<typeof reach>) {
  return {
    id: p.id,
    name: p.name,
    slug: p.slug,
    hue: p.hue,
    createdAt: new Date(p.createdAt).toISOString(),
    pages: held.pages
      .filter((x) => x.projectId === p.id)
      .map((x) => ({ id: x.id, name: x.name, slug: x.slug })),
    apps: held.apps
      .filter((x) => x.projectId === p.id)
      .map((x) => ({ id: x.id, name: x.name, slug: x.slug })),
  };
}

/** The projects a caller reaches: all of the team's, or those holding what the key reaches. */
function visible(db: Db, caller: Caller) {
  const held = reach(db, caller);
  const all = teamProjects(db, caller.userId);
  const whole = reachesEveryPage(caller);
  const projects = whole
    ? all
    : all.filter(
        (p) =>
          held.pages.some((x) => x.projectId === p.id) ||
          held.apps.some((x) => x.projectId === p.id),
      );
  return { projects, held };
}

export function listProjects(db: Db, caller: Caller) {
  const { projects, held } = visible(db, caller);
  return { projects: projects.map((p) => projectResource(p, held)) };
}

function findProject(db: Db, caller: Caller, ref: string) {
  const { projects, held } = visible(db, caller);
  const found =
    projects.find((p) => p.id === ref) ?? projects.find((p) => p.slug === ref);
  if (!found) throw noSuchProject();
  return { project: found, held };
}

/** One project, by id or slug, with its pages and apps. */
export function getProject(db: Db, caller: Caller, ref: string) {
  const { project, held } = findProject(db, caller, ref);
  return { project: projectResource(project, held) };
}

/** A change to projects needs a key that writes and reaches every page. */
function writer(caller: Caller): void {
  requireWrite(caller);
  if (!reachesEveryPage(caller))
    throw new ApiError(
      403,
      "This key reaches one page, so it cannot change projects. Use a key for every page.",
      "out_of_reach",
    );
}

/** A body with only the fields a call takes, each a string. */
function fields<K extends string>(
  body: Record<string, unknown>,
  allowed: readonly K[],
): Partial<Record<K, string>> {
  const out: Partial<Record<K, string>> = {};
  for (const key of Object.keys(body))
    if (!(allowed as readonly string[]).includes(key))
      throw bad(`${key} is not a field here. Send ${allowed.join(", ")}.`);
  for (const key of allowed) {
    const value = body[key];
    if (value === undefined) continue;
    if (typeof value !== "string") throw bad(`${key} is a string.`);
    out[key] = value;
  }
  return out;
}

/** Makes a project: {"name"}. */
export function createProjectFor(
  db: Db,
  caller: Caller,
  body: Record<string, unknown>,
  now: number,
  request: Request | null = null,
) {
  writer(caller);
  const { name } = fields(body, ["name"]);
  const made = createProject(db, caller.userId, { name: name ?? "" }, now);
  if ("error" in made) throw bad(made.error);
  auditKey(caller, request, "project.created", projectTarget(made.project));
  return { project: projectResource(made.project, reach(db, caller)) };
}

/** Changes a project's name, slug or hue; what the body leaves out stays. */
export function updateProjectFor(
  db: Db,
  caller: Caller,
  ref: string,
  body: Record<string, unknown>,
  request: Request | null = null,
) {
  writer(caller);
  const change = fields(body, ["name", "slug", "hue"]);
  const { project } = findProject(db, caller, ref);
  if (Object.keys(change).length === 0)
    throw bad("Nothing to change. Send name, slug or hue.");
  const made = updateProject(db, caller.userId, project.id, change);
  if ("error" in made) throw bad(made.error);
  auditKey(caller, request, "project.changed", projectTarget(made.project));
  return { project: projectResource(made.project, reach(db, caller)) };
}

/** Removes a project with nothing in it; a project that holds a page or an app is a 409. */
export function removeProjectFor(
  db: Db,
  caller: Caller,
  ref: string,
  request: Request | null = null,
) {
  writer(caller);
  const { project } = findProject(db, caller, ref);
  const done = removeProject(db, caller.userId, project.id);
  if ("error" in done) throw new ApiError(409, done.error, "conflict");
  auditKey(caller, request, "project.removed", projectTarget(project));
}

function projectTarget(p: Project) {
  return { type: "project", id: p.id, label: p.name };
}

/**
 * The apps a key reaches, or with `project` (an id or slug) only that
 * project's. A project the key does not reach is a 404.
 */
export function appsInProject(db: Db, caller: Caller, ref: unknown): App[] {
  const apps = keyApps(db, caller);
  if (ref === undefined || ref === null || ref === "") return apps;
  if (typeof ref !== "string") throw bad("project is an id or slug.");
  const { project } = findProject(db, caller, ref);
  return apps.filter((a) => a.projectId === project.id);
}
