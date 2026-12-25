/*
 * Saved views as addresses: the address a view
 * opens, and whether a page shows one now. No server-only imports, so the
 * views menu can use it too.
 */

import type { ViewArea } from "@/db/schema";

/** What a view keeps beside its search, as src/lib/saved-views.ts stores it. */
export interface ViewFilterValues {
  /** The project it was saved in, by id; left out for every project. */
  project?: string;
  apps?: "all" | "my" | string[];
  environment?: string | null;
  range?: string;
  tab?: string;
  sort?: string;
  level?: string;
  category?: string;
  field?: string;
  value?: string;
}

export interface ViewShape {
  area: ViewArea;
  query: string;
  filters: ViewFilterValues;
}

/** Each area's own keys, as its page reads them from the address. */
const OWN: Readonly<Record<ViewArea, ReadonlyArray<keyof ViewFilterValues>>> = {
  logs: [],
  issues: ["tab", "sort"],
  explore: ["level", "category", "field", "value"],
};

/**
 * The address that opens a view: its area inside the project it was saved
 * in (as projectPath in src/lib/scope.ts writes it), else with every
 * project. Apps and the environment are written even when they are every
 * one, so the filter bar's cookie does not put back what the view left
 * out.
 */
export function viewHref(v: ViewShape): string {
  const q = new URLSearchParams();
  if (v.query) q.set("q", v.query);
  const apps = v.filters.apps ?? "all";
  q.set("apps", Array.isArray(apps) ? apps.join(",") : apps);
  q.set("env", v.filters.environment ?? "");
  if (v.filters.range) q.set("range", v.filters.range);
  for (const k of OWN[v.area]) {
    const value = v.filters[k];
    if (typeof value === "string" && value !== "") q.set(k, value);
  }
  const base = v.filters.project
    ? `/app/projects/${encodeURIComponent(v.filters.project)}`
    : "/app";
  return `${base}/${v.area}?${q}`;
}

/**
 * The views a screen lists: inside a project, the ones saved in it; with
 * every project, the ones saved in none, and those whose project is gone.
 * A team with one project never sees the lists of every project, so its
 * project lists those too: the views it saved before projects stay.
 */
export function viewsIn<T extends { filters: ViewFilterValues }>(
  views: T[],
  projectId: string | null,
  isProject: (id: string) => boolean,
  sole = false,
): T[] {
  const loose = (v: T) => !v.filters.project || !isProject(v.filters.project);
  if (projectId === null) return views.filter(loose);
  return views.flatMap((v) =>
    v.filters.project === projectId
      ? [v]
      : sole && loose(v)
        ? // As the project's own: it opens there and shows as the current one.
          [{ ...v, filters: { ...v.filters, project: projectId } }]
        : [],
  );
}

function same(a: ViewFilterValues, b: ViewFilterValues, area: ViewArea) {
  if ((a.project ?? "") !== (b.project ?? "")) return false;
  const apps = (x: ViewFilterValues) => {
    const v = x.apps ?? "all";
    return Array.isArray(v) ? [...v].sort().join(",") : v;
  };
  if (apps(a) !== apps(b)) return false;
  if ((a.environment ?? null) !== (b.environment ?? null)) return false;
  if ((a.range ?? "") !== (b.range ?? "")) return false;
  return OWN[area].every((k) => (a[k] ?? "") === (b[k] ?? ""));
}

/** Whether the page shows this view now: the same search and the same filters. */
export function isShown(v: ViewShape, now: ViewShape): boolean {
  return (
    v.area === now.area &&
    v.query.trim() === now.query.trim() &&
    same(v.filters, now.filters, v.area)
  );
}
