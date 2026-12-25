import { clockParts } from "./format";

/*
 * When maintenance that repeats falls. A series keeps the first window's
 * wall-clock time in the owner's zone, so a window at 02:00 in Copenhagen
 * stays at 02:00 on both sides of daylight saving. Pure, and safe for the
 * browser: the form labels its choices with these.
 */

export const CADENCES = ["weekly", "monthly", "monthly-weekday"] as const;
export type Cadence = (typeof CADENCES)[number];

export function isCadence(value: unknown): value is Cadence {
  return CADENCES.some((c) => c === value);
}

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const WEEK_MS = 7 * DAY_MS;

/** How long a window may last, so it ends before the next one starts. */
export function longestWindow(cadence: Cadence): number {
  return cadence === "weekly" ? WEEK_MS : 28 * DAY_MS;
}

/** The zone's offset from UTC at `ts`, in ms, to the minute. */
function offsetAt(ts: number, zone: string): number {
  const p = clockParts(ts, zone);
  const wall = Date.UTC(p.year, p.month, p.day, p.hours, p.minutes);
  return wall - Math.floor(ts / MINUTE_MS) * MINUTE_MS;
}

/**
 * The moment a wall-clock time in `zone` names. A time the clocks skip
 * (02:30 on the night they go forward) moves on by the jump, to 03:30.
 */
export function zonedTime(
  year: number,
  month: number,
  day: number,
  hours: number,
  minutes: number,
  zone: string,
): number {
  const wall = Date.UTC(year, month, day, hours, minutes);
  const first = offsetAt(wall, zone);
  const guess = wall - first;
  const second = offsetAt(guess, zone);
  if (second === first) return guess;
  const again = wall - second;
  if (offsetAt(again, zone) === second) return again;
  // Neither offset reads back as this wall time: it is in the gap.
  return wall - Math.min(first, second);
}

/** The days in a month; `month` may run past 11 into the next year. */
function daysIn(year: number, month: number): number {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

/** The date of the nth `weekday` of a month, or its last with `nth` 5. */
function nthWeekday(
  year: number,
  month: number,
  weekday: number,
  nth: number,
): number {
  if (nth >= 5) {
    const last = daysIn(year, month);
    const lastWeekday = new Date(Date.UTC(year, month, last)).getUTCDay();
    return last - ((lastWeekday - weekday + 7) % 7);
  }
  const firstWeekday = new Date(Date.UTC(year, month, 1)).getUTCDay();
  return 1 + ((weekday - firstWeekday + 7) % 7) + (nth - 1) * 7;
}

/** Which of its weekdays in the month a day is: 1 to 4, or 5 for the last. */
function weekOfMonth(day: number): number {
  return Math.min(5, Math.ceil(day / 7));
}

export interface SeriesTimes {
  cadence: Cadence;
  zone: string;
  firstStartsAt: number;
}

/** The start of the kth window, the first being k = 0. */
function nthStart(series: SeriesTimes, k: number): number {
  const p = clockParts(series.firstStartsAt, series.zone);
  if (series.cadence === "weekly") {
    const d = new Date(Date.UTC(p.year, p.month, p.day + 7 * k));
    return zonedTime(
      d.getUTCFullYear(),
      d.getUTCMonth(),
      d.getUTCDate(),
      p.hours,
      p.minutes,
      series.zone,
    );
  }
  const month = p.month + k;
  const year = p.year + Math.floor(month / 12);
  const m = ((month % 12) + 12) % 12;
  const day =
    series.cadence === "monthly"
      ? Math.min(p.day, daysIn(year, m))
      : nthWeekday(year, m, p.weekday, weekOfMonth(p.day));
  return zonedTime(year, m, day, p.hours, p.minutes, series.zone);
}

/** The furthest from now a repeating window may first start: a year. */
export const FIRST_START_RANGE_MS = 366 * DAY_MS;

/**
 * The starts after `after` and up to `until`, oldest first, at most
 * `limit` of them. It looks at no more than `limit` windows past the one
 * before `after`, so a time it cannot read ends the search, not the box.
 */
export function startsBetween(
  series: SeriesTimes,
  after: number,
  until: number,
  limit = 100,
): number[] {
  if (
    !Number.isFinite(series.firstStartsAt) ||
    !Number.isFinite(after) ||
    !Number.isFinite(until)
  )
    return [];
  // The window before the first one after `after`: whole weeks, or whole
  // months counted on the calendar, one short for daylight saving.
  let k0 = 0;
  if (after > series.firstStartsAt) {
    if (series.cadence === "weekly")
      k0 = Math.floor((after - series.firstStartsAt) / WEEK_MS) - 1;
    else {
      const a = clockParts(after, series.zone);
      const f = clockParts(series.firstStartsAt, series.zone);
      k0 = (a.year - f.year) * 12 + (a.month - f.month) - 1;
    }
    k0 = Math.max(0, k0);
  }
  const out: number[] = [];
  for (let k = k0; k < k0 + limit + 3 && out.length < limit; k++) {
    const start = nthStart(series, k);
    if (!Number.isFinite(start) || start > until) break;
    if (start > after) out.push(start);
  }
  return out;
}

const ORDINALS = ["first", "second", "third", "fourth", "last"];
const WEEKDAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

function dayOrdinal(day: number): string {
  const tens = day % 100;
  const suffix =
    tens >= 11 && tens <= 13
      ? "th"
      : (["th", "st", "nd", "rd"][day % 10] ?? "th");
  return `${day}${suffix}`;
}

/** "Every week on Sunday", "Every month on the 14th", "Every month on the second Tuesday". */
export function repeatDays(
  cadence: Cadence,
  firstStartsAt: number,
  zone: string,
): string {
  const p = clockParts(firstStartsAt, zone);
  if (cadence === "weekly") return `Every week on ${WEEKDAY_NAMES[p.weekday]}`;
  if (cadence === "monthly") return `Every month on the ${dayOrdinal(p.day)}`;
  return `Every month on the ${ORDINALS[weekOfMonth(p.day) - 1]} ${WEEKDAY_NAMES[p.weekday]}`;
}

/** "Copenhagen time", or "UTC". */
export function zoneLabel(zone: string): string {
  if (zone === "UTC" || zone === "Etc/UTC") return "UTC";
  const place = zone.split("/").pop() ?? zone;
  return `${place.replace(/_/g, " ")} time`;
}

/** "Every week on Sunday at 02:00 Copenhagen time". */
export function describeRepeat(series: SeriesTimes): string {
  const p = clockParts(series.firstStartsAt, series.zone);
  const clock = `${String(p.hours).padStart(2, "0")}:${String(p.minutes).padStart(2, "0")}`;
  return `${repeatDays(series.cadence, series.firstStartsAt, series.zone)} at ${clock} ${zoneLabel(series.zone)}`;
}
