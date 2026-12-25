import { and, asc, eq, sql } from "drizzle-orm";
import type { Db } from "@/db";
import {
  savedView,
  VIEW_AREAS,
  type SavedView,
  type ViewArea,
} from "@/db/schema";
import { teamApps } from "./apps";
import { env } from "./env";
import { RANGES } from "./filters";
import { newId } from "./ids";
import {
  ISSUE_SORTS,
  ISSUE_TABS,
  parseIssueSearch,
  type IssueSort,
  type IssueTab,
} from "./issues";
import { parseLogQuery, QUERY_MAX } from "./log-query";
import { LOG_RANGES } from "./logs";
import { teamProject } from "./projects";
import { EVENT_DIALECT, parseSearch } from "./search-query";
import { viewHref } from "./view-links";

/**
 * Saved views: a search and the filter bar
 * kept under a name for the team, opened by link, in Logs, Issues and
 * Explore. Everything is looked up by the team's id, so no view of another
 * team's is reached by its id. Anyone on the team may make and change them.
 * A view saved inside a project keeps the project: it opens there and is
 * listed there; the others are listed with every project.
 */

export const VIEWS_MAX = 100;
export const VIEW_NAME_MAX = 80;
/** The longest search each area reads (Issues and Explore cut theirs). */
export const VIEW_QUERY_MAX: Readonly<Record<ViewArea, number>> = {
  logs: QUERY_MAX,
  issues: 500,
  explore: 200,
};
const APPS_MAX = 50;
const TEXT_MAX = 200;

/** What a view keeps beside its search; each area keeps its own. */
export interface ViewFilters {
  /** The project it was saved in, by id; left out for every project. */
  project?: string;
  /** "all", "my" (the starred ones), or app ids. */
  apps?: "all" | "my" | string[];
  /** An environment's name; null for every one. */
  environment?: string | null;
  range?: string;
  /** Issues. */
  tab?: IssueTab;
  sort?: IssueSort;
  /** Explore, as its page reads them. */
  level?: string;
  category?: string;
  field?: string;
  value?: string;
}

export const VIEW_FILTER_KEYS: Readonly<Record<ViewArea, readonly string[]>> = {
  logs: ["apps", "environment", "range", "project"],
  issues: ["apps", "environment", "range", "tab", "sort", "project"],
  explore: [
    "apps",
    "environment",
    "range",
    "level",
    "category",
    "field",
    "value",
    "project",
  ],
};

export interface ViewOut {
  id: string;
  area: ViewArea;
  name: string;
  query: string;
  filters: ViewFilters;
  createdBy: string | null;
  createdAt: number;
  updatedAt: number;
}

function filtersOf(stored: string): ViewFilters {
  try {
    const parsed = JSON.parse(stored) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
      return parsed as ViewFilters;
  } catch {
    // Read as none below.
  }
  return {};
}

function viewOut(v: SavedView): ViewOut {
  return {
    id: v.id,
    area: v.area,
    name: v.name,
    query: v.query,
    filters: filtersOf(v.filters),
    createdBy: v.createdBy,
    createdAt: v.createdAt,
    updatedAt: v.updatedAt,
  };
}

/** A view as the API sends it, with the link that opens it. */
export function viewResource(v: ViewOut) {
  return {
    id: v.id,
    area: v.area,
    name: v.name,
    query: v.query,
    filters: v.filters,
    createdBy: v.createdBy,
    createdAt: new Date(v.createdAt).toISOString(),
    updatedAt: new Date(v.updatedAt).toISOString(),
    url: `${env.appUrl}/app/${v.area}?view=${v.id}`,
  };
}

export function isViewArea(value: unknown): value is ViewArea {
  return (VIEW_AREAS as readonly string[]).includes(String(value));
}

/** The team's views in an area, by name. */
export function listViews(db: Db, teamId: string, area: ViewArea): ViewOut[] {
  return db
    .select()
    .from(savedView)
    .where(and(eq(savedView.teamId, teamId), eq(savedView.area, area)))
    .orderBy(sql`${savedView.name} collate nocase`, asc(savedView.createdAt))
    .all()
    .map(viewOut);
}

/** One of the team's views; undefined for another team's or none. */
export function getView(
  db: Db,
  teamId: string,
  id: string,
): ViewOut | undefined {
  if (!id) return undefined;
  const row = db
    .select()
    .from(savedView)
    .where(and(eq(savedView.id, id), eq(savedView.teamId, teamId)))
    .get();
  return row ? viewOut(row) : undefined;
}

/**
 * The address a view of an area opens at; null when the team has no such
 * view there. A view whose project is gone opens with every project.
 */
export function viewAddress(
  db: Db,
  teamId: string,
  area: ViewArea,
  id: string,
): string | null {
  const v = getView(db, teamId, id);
  if (!v || v.area !== area) return null;
  const { project, ...rest } = v.filters;
  return viewHref(
    project && teamProject(db, teamId, project) ? v : { ...v, filters: rest },
  );
}

type Problem = { error: string };

function cleanName(name: unknown): string | Problem {
  if (typeof name !== "string") return { error: "Give the view a name." };
  const n = name.trim();
  if (n === "") return { error: "Give the view a name." };
  if (n.length > VIEW_NAME_MAX)
    return { error: `Keep the name to ${VIEW_NAME_MAX} characters.` };
  return n;
}

function cleanQuery(area: ViewArea, query: unknown): string | Problem {
  if (query === undefined || query === null) return "";
  if (typeof query !== "string") return { error: "query is text." };
  const most = VIEW_QUERY_MAX[area];
  if (query.length > most)
    return { error: `A search here is at most ${most} characters.` };
  const error = searchProblem(area, query);
  if (error) return { error };
  return query.trim();
}

/**
 * Why an area's search does not read, or null. Fields
 * are read through the apps' schemas when the view opens.
 */
function searchProblem(area: ViewArea, query: string): string | null {
  if (area === "issues") return parseIssueSearch(query).error;
  const parsed =
    area === "logs" ? parseLogQuery(query) : parseSearch(query, EVENT_DIALECT);
  return parsed.ok ? null : parsed.error;
}

function text(
  value: unknown,
  name: string,
  most: number,
): string | null | Problem {
  if (value === null) return null;
  if (typeof value !== "string") return { error: `filters.${name} is text.` };
  const v = value.trim();
  if (v.length > most)
    return { error: `filters.${name} is at most ${most} characters.` };
  return v;
}

/**
 * Filters as an area keeps them, checked: a project of the team's, apps
 * by id or slug among the team's (kept as ids; the project's own when it
 * names one), an environment, a range the area offers, and Issues' tab
 * and sort or Explore's level, category and field.
 */
export function readViewFilters(
  db: Db,
  teamId: string,
  area: ViewArea,
  raw: unknown,
): { filters: ViewFilters } | Problem {
  let value = raw;
  if (value === undefined || value === null) return { filters: {} };
  if (typeof value === "string") {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return { error: "filters is a JSON object." };
    }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return { error: "filters is a JSON object." };
  const given = value as Record<string, unknown>;
  const keys = VIEW_FILTER_KEYS[area];
  const stray = Object.keys(given).find((k) => !keys.includes(k));
  if (stray !== undefined)
    return {
      error: `filters in ${area} takes ${keys.join(", ")}; not ${stray.slice(0, 40)}.`,
    };
  const out: ViewFilters = {};
  for (const [k, v] of Object.entries(given)) {
    if (v === undefined) continue;
    if (k === "project") {
      if (v === null || v === "") continue;
      const found =
        typeof v === "string" ? teamProject(db, teamId, v) : undefined;
      if (!found) return { error: "No such project in this team." };
      out.project = found.id;
    } else if (k === "apps") {
      const apps = readApps(db, teamId, v);
      if (typeof apps === "object" && !Array.isArray(apps)) return apps;
      out.apps = apps;
    } else if (k === "environment") {
      const e = text(v, k, 64);
      if (e !== null && typeof e === "object") return e;
      out.environment = e === "" ? null : e;
    } else if (k === "range") {
      const ranges: readonly string[] = area === "logs" ? LOG_RANGES : RANGES;
      if (typeof v !== "string" || !ranges.includes(v))
        return { error: `filters.range is one of ${ranges.join(", ")}.` };
      out.range = v;
    } else if (k === "tab") {
      if (!(ISSUE_TABS as readonly unknown[]).includes(v))
        return { error: `filters.tab is one of ${ISSUE_TABS.join(", ")}.` };
      out.tab = v as IssueTab;
    } else if (k === "sort") {
      if (!(ISSUE_SORTS as readonly unknown[]).includes(v))
        return { error: `filters.sort is one of ${ISSUE_SORTS.join(", ")}.` };
      out.sort = v as IssueSort;
    } else {
      const t = text(v, k, TEXT_MAX);
      if (t !== null && typeof t === "object") return t;
      if (t) out[k as "level" | "category" | "field" | "value"] = t;
    }
  }
  if (out.project && Array.isArray(out.apps)) {
    const apps = teamApps(db, teamId);
    const stray = out.apps
      .map((id) => apps.find((a) => a.id === id))
      .find((a) => a?.projectId !== out.project);
    if (stray)
      return { error: `No app ${stray.name.slice(0, 80)} in that project.` };
  }
  return { filters: out };
}

function readApps(
  db: Db,
  teamId: string,
  value: unknown,
): "all" | "my" | string[] | Problem {
  if (value === null || value === "all" || value === "") return "all";
  if (value === "my") return "my";
  const list =
    typeof value === "string"
      ? value.split(",")
      : Array.isArray(value) && value.every((x) => typeof x === "string")
        ? (value as string[])
        : null;
  if (list === null)
    return {
      error: 'filters.apps is "all", "my" or a list of app ids or slugs.',
    };
  const refs = [...new Set(list.map((x) => x.trim()).filter((x) => x !== ""))];
  if (refs.length === 0) return "all";
  if (refs.length > APPS_MAX)
    return { error: `filters.apps names at most ${APPS_MAX} apps.` };
  const apps = teamApps(db, teamId);
  const ids: string[] = [];
  for (const ref of refs) {
    const a =
      apps.find((x) => x.id === ref) ?? apps.find((x) => x.slug === ref);
    if (!a) return { error: `No app ${ref.slice(0, 80)} in this team.` };
    if (!ids.includes(a.id)) ids.push(a.id);
  }
  return ids;
}

export interface ViewInput {
  area: unknown;
  name: unknown;
  query?: unknown;
  filters?: unknown;
}

/** A new view for the team; at most VIEWS_MAX in an area. */
export function createView(
  db: Db,
  teamId: string,
  createdBy: string | null,
  input: ViewInput,
  now: number,
): { view: ViewOut } | Problem {
  if (!isViewArea(input.area))
    return { error: `area is one of ${VIEW_AREAS.join(", ")}.` };
  const area = input.area;
  const name = cleanName(input.name);
  if (typeof name !== "string") return name;
  const query = cleanQuery(area, input.query);
  if (typeof query !== "string") return query;
  const filters = readViewFilters(db, teamId, area, input.filters);
  if ("error" in filters) return filters;
  const held =
    db
      .select({ n: sql<number>`count(*)` })
      .from(savedView)
      .where(and(eq(savedView.teamId, teamId), eq(savedView.area, area)))
      .get()?.n ?? 0;
  if (held >= VIEWS_MAX)
    return { error: `A team keeps at most ${VIEWS_MAX} views in ${area}.` };
  const row: SavedView = {
    id: newId(),
    teamId,
    area,
    name,
    query,
    filters: JSON.stringify(filters.filters),
    createdBy,
    createdAt: now,
    updatedAt: now,
  };
  db.insert(savedView).values(row).run();
  return { view: viewOut(row) };
}

/**
 * Changes a view's name, search or filters (filters are replaced whole).
 * Null when the team has no such view.
 */
export function updateView(
  db: Db,
  teamId: string,
  id: string,
  patch: { name?: unknown; query?: unknown; filters?: unknown },
  now: number,
): { view: ViewOut } | Problem | null {
  const found = getView(db, teamId, id);
  if (!found) return null;
  const set: Partial<SavedView> = { updatedAt: now };
  if (patch.name !== undefined) {
    const name = cleanName(patch.name);
    if (typeof name !== "string") return name;
    set.name = name;
  }
  if (patch.query !== undefined) {
    const query = cleanQuery(found.area, patch.query);
    if (typeof query !== "string") return query;
    set.query = query;
  }
  if (patch.filters !== undefined) {
    const filters = readViewFilters(db, teamId, found.area, patch.filters);
    if ("error" in filters) return filters;
    set.filters = JSON.stringify(filters.filters);
  }
  db.update(savedView)
    .set(set)
    .where(and(eq(savedView.id, id), eq(savedView.teamId, teamId)))
    .run();
  return { view: getView(db, teamId, id)! };
}

/** Removes one of the team's views; false when it has no such view. */
export function removeView(db: Db, teamId: string, id: string): boolean {
  if (!id) return false;
  return (
    db
      .delete(savedView)
      .where(and(eq(savedView.id, id), eq(savedView.teamId, teamId)))
      .run().changes > 0
  );
}
