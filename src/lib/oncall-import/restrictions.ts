import type { Restriction } from "../schedules";

/**
 * When a rotation is on, from another tool's terms into StatOSS's: a set
 * of days with one window of hours each. A window in minutes of the week
 * (Monday 00:00 is 0) is cut at midnights and the pieces with the same
 * hours are grouped, so one rotation may need several layers, one per
 * group, each with the same people and turns. Exact, not approximate.
 */

const DAY = 24 * 60;
const WEEK = 7 * DAY;

/** A window in minutes from Monday 00:00; it may run past the week's end. */
export interface WeekWindow {
  start: number;
  minutes: number;
}

function hhmm(minutes: number): string {
  const m = ((minutes % DAY) + DAY) % DAY;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

/**
 * The groups for a set of windows: null for "always on" when they cover
 * the whole week, an empty list when they cover nothing.
 */
export function restrictionGroups(windows: WeekWindow[]): Restriction[] | null {
  // Per day, which minutes are on, as sorted, merged [from, to) pieces.
  const days: Array<Array<[number, number]>> = Array.from(
    { length: 7 },
    () => [],
  );
  for (const w of windows) {
    if (w.minutes <= 0) continue;
    if (w.minutes >= WEEK) return null;
    let at = ((w.start % WEEK) + WEEK) % WEEK;
    let left = w.minutes;
    while (left > 0) {
      const day = Math.floor(at / DAY);
      const from = at - day * DAY;
      const to = Math.min(DAY, from + left);
      days[day].push([from, to]);
      left -= to - from;
      at = ((day + 1) % 7) * DAY;
    }
  }
  const merged = days.map((pieces) => {
    const sorted = [...pieces].sort((a, b) => a[0] - b[0]);
    const out: Array<[number, number]> = [];
    for (const p of sorted) {
      const last = out[out.length - 1];
      if (last && p[0] <= last[1]) last[1] = Math.max(last[1], p[1]);
      else out.push([p[0], p[1]]);
    }
    return out;
  });
  if (merged.every((d) => d.length === 1 && d[0][0] === 0 && d[0][1] === DAY))
    return null;
  const groups = new Map<string, number[]>();
  merged.forEach((pieces, day) => {
    for (const [from, to] of pieces) {
      const key = `${from}-${to}`;
      groups.set(key, [...(groups.get(key) ?? []), day + 1]);
    }
  });
  return [...groups.entries()].map(([key, d]) => {
    const [from, to] = key.split("-").map(Number);
    // A piece to midnight ends at "00:00", which runs past midnight by the
    // schedule's rule; a whole day is "00:00" to "00:00".
    return { days: d, start: hhmm(from), end: hhmm(to) };
  });
}

/**
 * One window every day, from `start` minutes past midnight for `minutes`:
 * a single group, past midnight where it crosses one.
 */
export function dailyGroup(
  start: number,
  minutes: number,
): Restriction[] | null {
  if (minutes >= DAY) return null;
  if (minutes <= 0) return [];
  return [
    {
      days: [1, 2, 3, 4, 5, 6, 7],
      start: hhmm(start),
      end: hhmm(start + minutes),
    },
  ];
}

/** "09:30:00" or "09:30" as minutes past midnight, NaN when it is neither. */
export function minutesOfDay(time: string): number {
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(time.trim());
  if (!m) return NaN;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return h < 24 && min < 60 ? h * 60 + min : NaN;
}

const WEEKDAYS = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
];

/** "monday" as 0 to "sunday" as 6, or -1. */
export function weekdayIndex(name: string): number {
  return WEEKDAYS.indexOf(name.trim().toLowerCase());
}
