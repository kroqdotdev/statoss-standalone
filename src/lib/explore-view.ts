import type { EventRef, VolumeCount } from "./issue-events";
import type { VolumeSeries } from "./volume";

/**
 * Explore's pages and chart, kept apart from React so they can be tested:
 * the cursor a page goes on from (the API's too), the window a drag on
 * the chart opens, and the chart's levels as each app's schema shows them.
 */

const DAY = 24 * 60 * 60_000;

/**
 * The longest window Explore searches: its longest range, 90 days, and the
 * day the chart's whole buckets add to it, so a drag across the whole
 * 90-day chart is a window the page takes.
 */
export const EXPLORE_WINDOW_MAX_MS = 91 * DAY;

/** A window from the address: whole ms, from before to, at most 90 days. */
export function readExploreWindow(
  from: string,
  to: string,
): { from: number; to: number } | null {
  if (!/^\d{1,15}$/.test(from) || !/^\d{1,15}$/.test(to)) return null;
  const f = Number(from);
  const t = Number(to);
  if (f >= t || t - f > EXPLORE_WINDOW_MAX_MS) return null;
  return { from: f, to: t };
}

// Cursors

/** Longer than any cursor written here. */
const CURSOR_MAX = 200;

/**
 * Where a newest-first list of events goes on from: the event's time in
 * ms and its id, as base64url JSON. Opaque to callers; the API's cursor.
 */
export function encodeEventCursor(e: { at: number; id: string }): string {
  return Buffer.from(JSON.stringify({ t: e.at, i: e.id })).toString(
    "base64url",
  );
}

/** A cursor read back; null for one this did not write. */
export function readEventCursor(value: string): EventRef | null {
  if (value.length === 0 || value.length > CURSOR_MAX) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return null;
  const { t, i } = parsed as Record<string, unknown>;
  if (!Number.isSafeInteger(t) || (t as number) < 0) return null;
  if (typeof i !== "string" || !/^[0-9a-f]{32}$/.test(i)) return null;
  return { ts: t as number, id: i };
}

// Pages

/** The first page, one further back (`before`), or one further forward (`after`). */
export type PageWay = "first" | "older" | "newer";

export interface EventPage<T> {
  rows: T[];
  /** The cursor for the page after this one, further back; null at the end. */
  older: string | null;
  /** The cursor for the page before this one, nearer now; null at the top. */
  newer: string | null;
}

/**
 * One page of `limit` events from what exploreEvents answered when asked
 * for `limit + 1`: the one over says another page follows that way.
 * Asked further back, the page it came from is nearer now; asked further
 * forward, the one it came from is further back.
 */
export function eventPage<T extends { at: number; id: string }>(
  rows: T[],
  limit: number,
  way: PageWay,
): EventPage<T> {
  const over = rows.length > limit;
  const shown =
    way === "newer"
      ? rows.slice(Math.max(0, rows.length - limit))
      : rows.slice(0, limit);
  const first = shown[0];
  const last = shown.at(-1);
  return {
    rows: shown,
    older: last && (way === "newer" || over) ? encodeEventCursor(last) : null,
    newer:
      first && (way === "older" || (way === "newer" && over))
        ? encodeEventCursor(first)
        : null,
  };
}

// The chart

/** A level as an app's schema shows it. */
export interface ShownLevel extends VolumeSeries {
  severity: number;
}

/**
 * The chart's counts and stacks: each app's raw levels read as its schema
 * shows them, the same shown level from several apps counted as one,
 * highest severity first.
 */
export function levelVolume(
  counts: VolumeCount[],
  shownOf: (appNum: number, raw: string) => ShownLevel,
): {
  counts: Array<{ at: number; key: string; n: number }>;
  series: VolumeSeries[];
} {
  const seen = new Map<string, ShownLevel>();
  const out = counts.map((c) => {
    const s = shownOf(c.appNum, c.level);
    if (!seen.has(s.key)) seen.set(s.key, s);
    return { at: c.at, key: s.key, n: c.n };
  });
  const series = [...seen.values()]
    .sort((a, b) => b.severity - a.severity || a.label.localeCompare(b.label))
    .map(({ key, label, color, like }) => ({ key, label, color, like }));
  return { counts: out, series };
}
