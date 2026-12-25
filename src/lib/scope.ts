import type { Db } from "@/db";
import type { App, Project } from "@/db/schema";
import { teamApps } from "./apps";
import { markerOf, teamProjects, type Marker } from "./projects";

/**
 * What a screen of issues, events, releases or logs is about: one project,
 * or every project of the team. The project is in the address
 * (/app/projects/<id>/issues), never in a cookie; the same screens without
 * one (/app/issues) are "All projects".
 */
export interface Scope {
  /** Null for all projects. */
  project: Project | null;
  /** "/app/projects/<id>" or "/app": an area's address hangs off it. */
  base: string;
  /** The apps in it: the project's, or the team's. By name. */
  apps: App[];
  /** Every project of the team, by name. */
  projects: Project[];
  marker: Marker;
}

export type ScopeArea =
  "issues" | "explore" | "releases" | "alerts" | "logs" | "settings";

/** A project's own address, with nothing after it for its overview. */
export function projectPath(projectId: string, area?: string): string {
  return `/app/projects/${projectId}${area ? `/${area}` : ""}`;
}

/** An area's address in a scope: "/app/projects/<id>/issues", or "/app/issues". */
export function areaPath(scope: Pick<Scope, "base">, area: ScopeArea): string {
  return `${scope.base}/${area}`;
}

/** Every project: the team's apps. */
export function allScope(db: Db, teamId: string): Scope {
  const projects = teamProjects(db, teamId);
  return {
    project: null,
    base: "/app",
    apps: teamApps(db, teamId),
    projects,
    marker: markerOf(projects),
  };
}

/** One project of the team's, or null when the id names none of them. */
export function projectScope(
  db: Db,
  teamId: string,
  projectId: string,
): Scope | null {
  const projects = teamProjects(db, teamId);
  const found = projects.find((p) => p.id === projectId);
  if (!found) return null;
  return {
    project: found,
    base: projectPath(found.id),
    apps: teamApps(db, teamId).filter((a) => a.projectId === found.id),
    projects,
    marker: markerOf(projects),
  };
}

/** The scope a screen opens in: the project its address names, else every one. */
export function scopeOf(
  db: Db,
  teamId: string,
  projectId: string | undefined,
): Scope | null {
  return projectId === undefined
    ? allScope(db, teamId)
    : projectScope(db, teamId, projectId);
}

type Search = Record<string, string | string[] | undefined>;

/**
 * A team with one project has no "all projects": its lists are that
 * project's, so an address without a project (an older link, an email's)
 * opens inside it, search kept, empty values too (an empty `env` says
 * every environment, over the one kept from last time). Null with no
 * project or several, and inside a project already.
 */
export function soleProjectPath(
  scope: Scope,
  area: ScopeArea | undefined,
  params: Search = {},
): string | null {
  if (scope.project || scope.projects.length !== 1) return null;
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    const value = Array.isArray(v) ? v[0] : v;
    if (value !== undefined) q.set(k, value);
  }
  const search = q.toString();
  return `${projectPath(scope.projects[0].id, area)}${search ? `?${search}` : ""}`;
}
