/**
 * The filter bar on Issues, Events, Releases and Dashboards: which apps,
 * which environment, and how far back. All of it lives in the address; the
 * environment and the range are also kept in a cookie, so they stay as you
 * move between screens. The apps are never kept: which project a screen
 * is about is its address (src/lib/scope.ts), and so is a pick among its
 * apps.
 */

export const FILTER_COOKIE = "statoss-filter";

export const RANGES = ["1h", "24h", "7d", "14d", "30d", "90d"] as const;
export type Range = (typeof RANGES)[number];
export const DEFAULT_RANGE: Range = "14d";

const RANGE_MS: Record<Range, number> = {
  "1h": 60 * 60_000,
  "24h": 24 * 60 * 60_000,
  "7d": 7 * 24 * 60 * 60_000,
  "14d": 14 * 24 * 60 * 60_000,
  "30d": 30 * 24 * 60 * 60_000,
  "90d": 90 * 24 * 60 * 60_000,
};

export function rangeMs(range: Range): number {
  return RANGE_MS[range];
}

/** "all", "my" (the starred ones), or some apps by id. */
export type AppPick = "all" | "my" | string[];

export interface Filter {
  apps: AppPick;
  /** An environment's name, or null for every one. */
  env: string | null;
  range: Range;
}

export const DEFAULT_FILTER: Filter = {
  apps: "all",
  env: null,
  range: DEFAULT_RANGE,
};

/** The filter as the address carries it, only what differs from the default. */
export function filterQuery(f: Filter): string {
  const q = new URLSearchParams();
  if (f.apps !== "all")
    q.set("apps", f.apps === "my" ? "my" : f.apps.join(","));
  if (f.env) q.set("env", f.env);
  if (f.range !== DEFAULT_RANGE) q.set("range", f.range);
  const s = q.toString();
  return s ? `?${s}` : "";
}

function pickOf(value: unknown): AppPick | undefined {
  if (typeof value !== "string" || value === "") return undefined;
  if (value === "all" || value === "my") return value;
  const ids = value
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^[\w-]{1,64}$/.test(s))
    .slice(0, 50);
  return ids.length > 0 ? ids : undefined;
}

function rangeOf(value: unknown): Range | undefined {
  return (RANGES as readonly string[]).includes(String(value))
    ? (value as Range)
    : undefined;
}

function envOf(value: unknown): string | null | undefined {
  if (typeof value !== "string") return undefined;
  const v = value.trim().slice(0, 64);
  return v === "" ? null : v;
}

/**
 * The filter in force. The apps are the address's alone, in a project and
 * with every project: a pick kept in a cookie would scope the next screen
 * without saying so. The environment and the range are the address's where
 * it has them, else the cookie's, else the defaults. Unknown apps are
 * dropped against `known`.
 */
export function readFilter(
  params: Record<string, string | string[] | undefined>,
  cookie: string | undefined,
  known: Set<string>,
): Filter {
  let saved: Record<string, unknown> = {};
  try {
    const parsed = cookie ? (JSON.parse(cookie) as unknown) : null;
    if (parsed && typeof parsed === "object")
      saved = parsed as Record<string, unknown>;
  } catch {
    saved = {};
  }
  const one = (v: string | string[] | undefined) =>
    Array.isArray(v) ? v[0] : v;
  let apps = pickOf(one(params.apps)) ?? "all";
  if (Array.isArray(apps)) {
    const kept = apps.filter((id) => known.has(id));
    apps = kept.length > 0 ? kept : "all";
  }
  const env = envOf(one(params.env));
  return {
    apps,
    env: env !== undefined ? env : (envOf(saved.env) ?? null),
    range: rangeOf(one(params.range)) ?? rangeOf(saved.range) ?? DEFAULT_RANGE,
  };
}

/** The apps a filter means, from the team's and the person's starred ones. */
export function chosenApps(
  f: Filter,
  all: string[],
  starred: Set<string>,
): string[] {
  if (f.apps === "all") return all;
  if (f.apps === "my") return all.filter((id) => starred.has(id));
  const pick = new Set(f.apps);
  return all.filter((id) => pick.has(id));
}
