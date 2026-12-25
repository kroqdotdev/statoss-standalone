import { cookies } from "next/headers";
import { getDrizzle } from "@/db";
import type { App } from "@/db/schema";
import { environmentsOf, starredApps } from "./apps";
import { chosenApps, FILTER_COOKIE, readFilter, type Filter } from "./filters";
import type { Marker } from "./projects";
import { allScope, type Scope } from "./scope";

export interface AreaContext {
  /** One project, or every project of the team. */
  scope: Scope;
  filter: Filter;
  /** The apps the screen may show: the scope's. */
  apps: App[];
  starred: Set<string>;
  /** The apps the filter picks, by id. */
  chosen: string[];
  environments: string[];
  /** Marks for the team's projects and their apps. */
  marker: Marker;
}

/**
 * What Issues, Events, Releases and Dashboards show, by the filter in
 * force. The apps are the scope's (a project's, or the team's) and the
 * pick among them is the address's alone; the environment and the range
 * are the address's or the cookie's.
 */
export async function areaContext(
  teamId: string,
  userId: string,
  params: Record<string, string | string[] | undefined>,
  scope: Scope = allScope(getDrizzle(), teamId),
): Promise<AreaContext> {
  const db = getDrizzle();
  const apps = scope.apps;
  const ids = apps.map((a) => a.id);
  const starred = starredApps(db, userId, ids);
  // cookies() hands the value back already decoded.
  const saved = (await cookies()).get(FILTER_COOKIE)?.value;
  const filter = readFilter(params, saved, new Set(ids));
  return {
    scope,
    filter,
    apps,
    starred,
    chosen: chosenApps(filter, ids, starred),
    environments: environmentsOf(db, ids),
    marker: scope.marker,
  };
}
