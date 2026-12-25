import { cookies } from "next/headers";
import { getDrizzle, type Db } from "@/db";
import type { App } from "@/db/schema";
import { ApiError } from "./api";
import { environmentsOf, starredApps, teamApps } from "./apps";
import { allScope, type Scope } from "./scope";
import { clickhouse } from "./clickhouse";
import { chosenApps, FILTER_COOKIE, readFilter, type AppPick } from "./filters";
import type { Marker } from "./projects";
import type { LogQuery } from "./log-query";
import {
  LOG_APPS_MAX,
  LOG_DEFAULT_RANGE,
  LOG_RANGE_MAX_MS,
  LOG_RANGES,
  readLogSearch,
  type LogApp,
  type LogRange,
} from "./logs";
import { getSession, sessionTeam } from "./session";
import type { Team } from "./teams";

/**
 * The Logs area's server side: which apps,
 * environment and time the page shows, the apps that have never sent a
 * line, and the checks its routes make. Apps and the environment follow
 * the filter bar's cookie as the other areas do; the range is the area's
 * own, from the address, since the others' ranges reach 90 days. Inside a
 * project the apps are the project's, picked in the address alone.
 */

type Params = Record<string, string | string[] | undefined>;

const one = (v: string | string[] | undefined) =>
  (Array.isArray(v) ? v[0] : v) ?? "";

export interface LogsContext {
  /** One project, or every project of the team. */
  scope: Scope;
  /** The apps the screen may show: the scope's. */
  apps: App[];
  starred: Set<string>;
  pick: AppPick;
  env: string | null;
  /** The range picked, or the default under a window of its own. */
  range: LogRange;
  /** A window dragged on the chart: from and to in ms; null for a range back from now. */
  window: { from: number; to: number } | null;
  /** The apps the filter picks. */
  chosen: App[];
  environments: string[];
  /** Marks for the team's projects and their apps. */
  marker: Marker;
}

export function logRangeOf(value: string): LogRange | null {
  return (LOG_RANGES as readonly string[]).includes(value)
    ? (value as LogRange)
    : null;
}

/** A window from the address: whole ms, from before to, at most 31 days. */
export function readWindow(
  from: string,
  to: string,
): { from: number; to: number } | null {
  if (!/^\d{1,15}$/.test(from) || !/^\d{1,15}$/.test(to)) return null;
  const f = Number(from);
  const t = Number(to);
  if (f >= t || t - f > LOG_RANGE_MAX_MS) return null;
  return { from: f, to: t };
}

export async function logsContext(
  teamId: string,
  userId: string,
  params: Params,
  scope: Scope = allScope(getDrizzle(), teamId),
): Promise<LogsContext> {
  const db = getDrizzle();
  const apps = scope.apps;
  const ids = apps.map((a) => a.id);
  const starred = starredApps(db, userId, ids);
  const saved = (await cookies()).get(FILTER_COOKIE)?.value;
  const filter = readFilter(params, saved, new Set(ids));
  const chosen = new Set(chosenApps(filter, ids, starred));
  return {
    scope,
    apps,
    starred,
    pick: filter.apps,
    env: filter.env,
    range: logRangeOf(one(params.range)) ?? LOG_DEFAULT_RANGE,
    window: readWindow(one(params.from), one(params.to)),
    chosen: apps.filter((a) => chosen.has(a.id)),
    environments: environmentsOf(db, ids),
    marker: scope.marker,
  };
}

/**
 * The apps among these that have ever sent a line, from the per-minute
 * sums (kept 400 days); null when ClickHouse cannot say.
 */
export async function appsWithLogs(
  apps: LogApp[],
): Promise<Set<number> | null> {
  const ch = clickhouse();
  if (!ch) return null;
  if (apps.length === 0) return new Set();
  try {
    const rows = await ch.query<{ app_num: number }>(
      `SELECT DISTINCT app_num
       FROM errors.logs_volume
       WHERE app_num IN {apps:Array(UInt32)}
       LIMIT 1000`,
      { apps: apps.map((a) => a.num) },
    );
    return new Set(rows.map((r) => Number(r.app_num)));
  } catch (err) {
    console.error("[logs] apps with logs not read", err);
    return null;
  }
}

/** What a refused or failed read says, as one line. */
export function problemOf(err: unknown): {
  status: number;
  code: string;
  message: string;
} {
  if (err instanceof ApiError)
    return { status: err.status, code: err.code, message: err.message };
  console.error("[logs] not read", err);
  return {
    status: 500,
    code: "failed",
    message: "Logs are not available right now. Try again shortly.",
  };
}

// The area's routes

const NOT_FOUND = () =>
  Response.json(
    { error: "Not found.", code: "not_found" },
    { status: 404, headers: { "cache-control": "private, no-store" } },
  );

export function routeJson(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { "cache-control": "private, no-store" },
  });
}

export function routeProblem(err: unknown): Response {
  const p = problemOf(err);
  return routeJson({ error: p.message, code: p.code }, p.status);
}

/** The signed-in person's team when it has logs; null for anyone else. */
async function logsTeam(): Promise<Team | null> {
  const session = await getSession();
  if (!session) return null;
  const team = sessionTeam(session);
  return team;
}

/**
 * Apps named by id, every one the team's, at most LOG_APPS_MAX; null when
 * any is not, so another team's id finds nothing.
 */
export function namedApps(db: Db, teamId: string, value: string): App[] | null {
  const refs = [
    ...new Set(
      value
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s !== ""),
    ),
  ];
  if (refs.length === 0 || refs.length > LOG_APPS_MAX) return null;
  const byId = new Map(teamApps(db, teamId).map((a) => [a.id, a]));
  const out: App[] = [];
  for (const ref of refs) {
    const a = byId.get(ref);
    if (!a) return null;
    out.push(a);
  }
  return out;
}

export interface RouteScope {
  db: Db;
  team: Team;
  apps: App[];
  environment: string;
  query: LogQuery;
  search: URLSearchParams;
}

/**
 * A route's caller and what it asks for: the team (with logs), its apps
 * by id, the environment and the search. A Response when it is refused.
 */
export async function routeScope(
  request: Request,
  { appsRequired = true } = {},
): Promise<RouteScope | Response> {
  const team = await logsTeam();
  if (!team) return NOT_FOUND();
  const db = getDrizzle();
  const search = new URL(request.url).searchParams;
  let apps: App[] = [];
  if (appsRequired) {
    const named = namedApps(db, team.id, search.get("apps") ?? "");
    if (!named) return NOT_FOUND();
    apps = named;
  }
  try {
    return {
      db,
      team,
      apps,
      environment: (search.get("env") ?? "").slice(0, 64),
      query: readLogSearch(search.get("q") ?? ""),
      search,
    };
  } catch (err) {
    return routeProblem(err);
  }
}

export { NOT_FOUND as notFoundResponse };
