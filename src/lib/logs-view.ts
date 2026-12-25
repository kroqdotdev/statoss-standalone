/*
 * The Logs area's own logic, kept apart from
 * React so it can be tested: the level colours, live tail's merging and
 * pausing, the volume chart's zoom, line times and the page's addresses.
 * No server-only imports: the area's client code runs it.
 */

import { formatUtcClock, formatUtcDay } from "./format";
import {
  LOG_LEVELS,
  formatValue,
  parseLogQuery,
  rangeOfSeverity,
  type LogLevelLike,
} from "./log-query";
import type { LogResource } from "./logs";
import { colorValue, type SchemaColor } from "./schema-colors";

/** Severity ranges highest first, as the chart stacks them and facets list them. */
export const LEVEL_ORDER: readonly LogLevelLike[] = LOG_LEVELS.map(
  (l) => l.like,
);

export const LEVEL_NAMES: Readonly<Record<LogLevelLike, string>> = {
  fatal: "Fatal",
  error: "Error",
  warning: "Warning",
  info: "Info",
  debug: "Debug",
  trace: "Trace",
};

/** The schema's colour for each severity range (src/lib/app-schema.ts; a test keeps them the same). */
export const LEVEL_COLOR_NAMES: Readonly<Record<LogLevelLike, SchemaColor>> = {
  fatal: "crimson",
  error: "red",
  warning: "amber",
  info: "ink",
  debug: "ash",
  trace: "ash",
};

/**
 * What a range paints with. Warning and above keep the schema's colour, a
 * signal; info, debug and trace are volume, drawn in the chart's ink and
 * each lighter than the one above, so the three stack apart and the most
 * lines never read as a signal.
 */
export function levelColor(like: LogLevelLike): string {
  if (like === "info") return "var(--chart-ink)";
  if (like === "debug") return "var(--chart-ink-soft)";
  if (like === "trace")
    return "color-mix(in srgb, var(--chart-ink-soft) 75%, var(--bg-raised))";
  return colorValue(LEVEL_COLOR_NAMES[like]);
}

/** Warning and above: the ranges a line says in a word and marks on its edge; the rest are a mark alone. */
export const LOUD_LEVELS: ReadonlySet<LogLevelLike> = new Set([
  "warning",
  "error",
  "fatal",
]);

export function levelOf(severity: number): LogLevelLike {
  return rangeOfSeverity(severity).like;
}

// Live tail

/** How often live tail asks for new lines. */
export const TAIL_EVERY_MS = 2_000;
/** Lines the list keeps; past it the oldest go, and paging older starts from the last kept. */
export const LIST_MAX = 1_000;
/** New lines held while the tail is paused; past it the oldest are let go. */
export const PENDING_MAX = 1_000;

export type Line = LogResource;

/**
 * What live tail does: off (turned off, or a window that does not end
 * now), stopped (the tab is hidden: nothing is asked), held (new lines are
 * counted, not shown, while the list is scrolled away from the top or a
 * line is open), or showing them on top.
 */
export type TailMode = "off" | "stopped" | "held" | "showing";

export function tailMode(s: {
  live: boolean;
  hidden: boolean;
  away: boolean;
  open: boolean;
}): TailMode {
  if (!s.live) return "off";
  if (s.hidden) return "stopped";
  if (s.away || s.open) return "held";
  return "showing";
}

/** What live tail's status says to a screen reader: the lines waiting, held, a problem. */
export function tailSaid(t: {
  pending: number;
  mode: TailMode;
  problem: string | null;
}): string {
  return [
    t.pending > 0
      ? `${t.pending.toLocaleString("en")} new ${t.pending === 1 ? "line" : "lines"}`
      : t.mode === "held"
        ? "Paused"
        : "",
    t.problem ?? "",
  ]
    .filter((s) => s !== "")
    .join(". ");
}

/** Newest first, each line once: `incoming` (oldest first, as the tail gives them) on top. */
function newestFirst(incoming: Line[], seen: Set<string>): Line[] {
  const out: Line[] = [];
  for (let i = incoming.length - 1; i >= 0; i--) {
    const l = incoming[i];
    if (seen.has(l.id)) continue;
    seen.add(l.id);
    out.push(l);
  }
  return out;
}

/**
 * The list with a tail's lines on top, newest first, each line once,
 * held to `max`; `trimmed` when older lines were let go from the bottom.
 */
export function mergeTail(
  list: Line[],
  incoming: Line[],
  max = LIST_MAX,
): { lines: Line[]; trimmed: boolean } {
  const fresh = newestFirst(incoming, new Set(list.map((l) => l.id)));
  if (fresh.length === 0) return { lines: list, trimmed: false };
  const all = [...fresh, ...list];
  return all.length > max
    ? { lines: all.slice(0, max), trimmed: true }
    : { lines: all, trimmed: false };
}

export interface Pending {
  /** Newest first, at most PENDING_MAX. */
  lines: Line[];
  /** Every line that came while held, the ones let go too. */
  count: number;
  /** Lines were let go, so the held ones do not meet the list. */
  gap: boolean;
}

export const NO_PENDING: Pending = { lines: [], count: 0, gap: false };

/** A held tail's lines added to those waiting, each once, not those already listed. */
export function holdTail(
  pending: Pending,
  incoming: Line[],
  listed: Line[],
  max = PENDING_MAX,
): Pending {
  const seen = new Set([
    ...listed.map((l) => l.id),
    ...pending.lines.map((l) => l.id),
  ]);
  const fresh = newestFirst(incoming, seen);
  if (fresh.length === 0) return pending;
  const all = [...fresh, ...pending.lines];
  return {
    lines: all.slice(0, max),
    count: pending.count + fresh.length,
    gap: pending.gap || all.length > max,
  };
}

/**
 * "N new" pressed: the waiting lines on top. When some were let go, the
 * list is the waiting lines alone, so it has no hole in it, and paging
 * older goes on from its last line.
 */
export function catchUp(
  list: Line[],
  pending: Pending,
  max = LIST_MAX,
): { lines: Line[]; trimmed: boolean } {
  if (pending.gap) return { lines: pending.lines.slice(0, max), trimmed: true };
  const listed = new Set(pending.lines.map((l) => l.id));
  const all = [...pending.lines, ...list.filter((l) => !listed.has(l.id))];
  return all.length > max
    ? { lines: all.slice(0, max), trimmed: true }
    : { lines: all, trimmed: false };
}

/** Older lines under the list, each once. */
export function appendOlder(list: Line[], older: Line[]): Line[] {
  const seen = new Set(list.map((l) => l.id));
  return [...list, ...older.filter((l) => !seen.has(l.id))];
}

/** The list as the page holds it: its lines, whether older ones follow, and those waiting. */
export interface ListState {
  lines: Line[];
  more: boolean;
  pending: Pending;
}

export type ListAction =
  /** A tail's lines, oldest first; `show` when live tail is showing them. */
  | { type: "tail"; lines: Line[]; show: boolean }
  /** "N new" pressed. */
  | { type: "catchUp" }
  /** A page of older lines, and whether there are more. */
  | { type: "older"; lines: Line[]; more: boolean };

/**
 * What each happening does to the list. While any lines wait, new ones
 * wait behind them, so the list never has a hole above what it shows.
 */
export function listReducer(s: ListState, a: ListAction): ListState {
  switch (a.type) {
    case "tail": {
      if (a.lines.length === 0) return s;
      if (!a.show || s.pending.count > 0) {
        const pending = holdTail(s.pending, a.lines, s.lines);
        return pending === s.pending ? s : { ...s, pending };
      }
      const merged = mergeTail(s.lines, a.lines);
      if (merged.lines === s.lines) return s;
      return { ...s, lines: merged.lines, more: s.more || merged.trimmed };
    }
    case "catchUp": {
      if (s.pending.count === 0) return s;
      const merged = catchUp(s.lines, s.pending);
      return {
        lines: merged.lines,
        more: s.more || merged.trimmed,
        pending: NO_PENDING,
      };
    }
    case "older":
      return { ...s, lines: appendOlder(s.lines, a.lines), more: a.more };
  }
}

// The volume chart

/**
 * The window a drag across the chart picks: whole buckets from where it
 * began to where it ended (0 to `buckets`, either way round), at least one.
 */
export function zoomWindow(z: {
  from: number;
  bucketMs: number;
  buckets: number;
  start: number;
  end: number;
}): { from: number; to: number } {
  const clamp = (v: number) => Math.min(z.buckets, Math.max(0, v));
  const lo = Math.floor(clamp(Math.min(z.start, z.end)));
  let hi = Math.ceil(clamp(Math.max(z.start, z.end)));
  if (hi <= lo) hi = Math.min(z.buckets, lo + 1);
  const first = Math.min(lo, hi - 1);
  return { from: z.from + first * z.bucketMs, to: z.from + hi * z.bucketMs };
}

/** The longest window a search covers (src/lib/logs.ts). */
const WINDOW_MAX_MS = 31 * 24 * 60 * 60_000;

/** Twice the window about its middle, held to `max` (31 days) and to now. */
export function zoomOut(
  w: { from: number; to: number },
  now: number,
  max = WINDOW_MAX_MS,
): { from: number; to: number } {
  const span = Math.min(max, (w.to - w.from) * 2);
  const to = Math.min(now, Math.round((w.from + w.to) / 2 + span / 2));
  return { from: to - span, to };
}

// Times

/** A line's time in milliseconds from its ISO time to the nanosecond. */
export function msOf(time: string): number {
  return Date.parse(`${time.slice(0, 23)}Z`);
}

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

/**
 * "14:32:05.123" in the zone, the day before it when it is not `now`'s:
 * "7 Oct 14:32:05.123". Seconds are the same in every zone used today.
 */
export function formatLogTime(ms: number, zone: string, now: number): string {
  const d = new Date(ms);
  const clock = `${formatUtcClock(ms, zone)}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}`;
  const day = formatUtcDay(ms, zone, now);
  return day === formatUtcDay(now, zone, now) ? clock : `${day} ${clock}`;
}

// Addresses

export type Params = Record<string, string>;

/**
 * An area's address (Logs' or Explore's, in a project or in every one)
 * with some of it changed and the rest kept. A null or empty value drops
 * the key; picking a range or a window drops the other, and the saved
 * view's id is never carried on.
 */
export function areaHref(
  path: string,
  params: Params,
  change: Record<string, string | null>,
): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params))
    if (v !== "" && k !== "view") q.set(k, v);
  if ("range" in change) {
    q.delete("from");
    q.delete("to");
  }
  if ("from" in change || "to" in change) q.delete("range");
  for (const [k, v] of Object.entries(change)) {
    if (v === null || v === "") q.delete(k);
    else q.set(k, v);
  }
  const s = q.toString();
  return `${path}${s ? `?${s}` : ""}`;
}

/** Whose lines a facet row counts: a project's, or an app's that has none. */
export interface OwnerCount {
  /** The project's id; null for an app without one, named by `appId`. */
  projectId: string | null;
  appId: string | null;
  count: number;
}

/**
 * The App facet's counts as the Project facet shows them: each project
 * once with its apps' lines summed, most lines first; an app without a
 * project keeps a row of its own.
 */
export function projectCounts(
  apps: ReadonlyArray<{ appId: string; count: number }>,
  projectOf: (appId: string) => string | null | undefined,
): OwnerCount[] {
  const out: OwnerCount[] = [];
  const at = new Map<string, OwnerCount>();
  for (const a of apps) {
    const projectId = projectOf(a.appId) ?? null;
    if (projectId === null) {
      out.push({ projectId: null, appId: a.appId, count: a.count });
      continue;
    }
    const held = at.get(projectId);
    if (held) held.count += a.count;
    else {
      const row = { projectId, appId: null, count: a.count };
      at.set(projectId, row);
      out.push(row);
    }
  }
  // A stable sort: rows with the same count stay in the order they came.
  return out.sort((a, b) => b.count - a.count);
}

/** Keys an attribute may have that the search box reads as something else. */
const RESERVED = new Set([
  "has",
  "pattern",
  "level",
  "service",
  "env",
  "environment",
  "release",
  "source",
  "trace",
  "trace_id",
  "span",
  "span_id",
]);
const KEY = /^[A-Za-z_@][A-Za-z0-9_.\-@/]{0,127}$/;

/**
 * The term a facet value adds to the search (`key:value`), or null when
 * the search box cannot say it: an attribute key it cannot name or reads
 * as something else, or a value that would not read back as itself.
 * `column` for the level, service and environment facets.
 */
export function facetTerm(
  key: string,
  value: string,
  column = false,
): string | null {
  if (!column && (!KEY.test(key) || RESERVED.has(key.toLowerCase())))
    return null;
  const term = `${key}:${formatValue(value)}`;
  const parsed = parseLogQuery(term);
  if (!parsed.ok) return null;
  const [clause, ...rest] = parsed.query.clauses;
  if (rest.length > 0 || clause?.length !== 1) return null;
  const t = clause[0];
  if (key === "level") return t.kind === "level" ? term : null;
  return t.kind === "field" &&
    t.match === "is" &&
    !t.not &&
    t.key.toLowerCase() === key.toLowerCase() &&
    t.value === value
    ? term
    : null;
}

// The chart from the keyboard

/** Buckets picked on the chart: from `a` to `b`, either way round. */
export interface ChartPick {
  a: number;
  b: number;
}

/**
 * A key pressed on the focused chart: Left and Right move to a bucket
 * (with Shift, widen the pick), Home and End go to either end, Enter opens
 * the picked buckets, Escape lets go. `handled` is false for other keys.
 */
export function chartKey(
  pick: ChartPick | null,
  key: string,
  shift: boolean,
  buckets: number,
): { pick: ChartPick | null; zoom: boolean; handled: boolean } {
  const last = Math.max(0, buckets - 1);
  const now = pick ?? { a: last, b: last };
  const move = (b: number) => {
    const to = Math.min(last, Math.max(0, b));
    return {
      pick: { a: shift ? now.a : to, b: to },
      zoom: false,
      handled: true,
    };
  };
  switch (key) {
    case "ArrowLeft":
      return move(pick ? now.b - 1 : now.b);
    case "ArrowRight":
      return move(pick ? now.b + 1 : now.b);
    case "Home":
      return move(0);
    case "End":
      return move(last);
    case "Enter":
      return { pick: now, zoom: true, handled: true };
    case "Escape":
      return { pick: null, zoom: false, handled: pick !== null };
    default:
      return { pick, zoom: false, handled: false };
  }
}
