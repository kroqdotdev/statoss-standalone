import { formatUtcDay } from "./format";
import type { IncidentView } from "./incidents";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Months on one page of the history, newest first. */
export const HISTORY_MONTHS_PER_PAGE = 3;
/** The most incidents one page of the history lists. */
export const HISTORY_LIMIT = 500;

export interface HistoryMonth {
  /** "2026-09". */
  key: string;
  /** "September 2026". */
  label: string;
  /** "26 Aug" when the history begins inside this month, or null. */
  from: string | null;
  /** Newest first. */
  incidents: IncidentView[];
}

/** The year and month of a moment in `tz`, as "2026-09". */
export function monthKey(ts: number, tz: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
  }).formatToParts(new Date(ts));
  const get = (type: string) => parts.find((p) => p.type === type)?.value;
  return `${get("year")}-${get("month")}`;
}

function monthLabel(key: string): string {
  const [year, month] = key.split("-").map(Number);
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "UTC",
    month: "long",
    year: "numeric",
  }).format(Date.UTC(year, month - 1, 15));
}

/** The month before "2026-09": "2026-08". */
function previousMonth(key: string): string {
  const [year, month] = key.split("-").map(Number);
  return month === 1
    ? `${year - 1}-12`
    : `${year}-${String(month - 1).padStart(2, "0")}`;
}

/**
 * Every month the history reaches back through, newest first, in the
 * page's zone, still without their incidents. The oldest says where in it
 * the history begins, so a quiet stretch before that is not called quiet.
 */
export function historyMonths(
  now: number,
  days: number,
  tz: string,
): HistoryMonth[] {
  const start = now - days * DAY_MS;
  const first = monthKey(start, tz);
  const months: HistoryMonth[] = [];
  for (let key = monthKey(now, tz); key >= first; key = previousMonth(key))
    months.push({ key, label: monthLabel(key), from: null, incidents: [] });
  // Begun on the 1st, near enough, the month is whole.
  if (monthKey(start - DAY_MS, tz) === first)
    months[months.length - 1].from = formatUtcDay(start, tz);
  return months;
}

/**
 * A span of time that surely covers these months in any zone: their UTC
 * bounds a day wider on each side. The months' own incidents are then
 * picked out by their key.
 */
export function monthsSpan(months: HistoryMonth[]): {
  from: number;
  to: number;
} {
  const at = (key: string, next: boolean) => {
    const [year, month] = key.split("-").map(Number);
    return Date.UTC(year, month - (next ? 0 : 1), 1);
  };
  return {
    from: at(months[months.length - 1].key, false) - DAY_MS,
    to: at(months[0].key, true) + DAY_MS,
  };
}

/** The months with the incidents that started in each, newest first, from `since` on. */
export function fillMonths(
  months: HistoryMonth[],
  incidents: IncidentView[],
  since: number,
  tz: string,
): HistoryMonth[] {
  const filled = months.map((m) => ({ ...m, incidents: [] as IncidentView[] }));
  const byKey = new Map(filled.map((m) => [m.key, m]));
  for (const view of incidents)
    if (view.startedAt >= since)
      byKey.get(monthKey(view.startedAt, tz))?.incidents.push(view);
  for (const month of filled)
    month.incidents.sort((a, b) => b.startedAt - a.startedAt);
  return filled;
}

/** One page of months, and whether there are later or earlier ones. */
export function historyPage(
  months: HistoryMonth[],
  page: number,
): { months: HistoryMonth[]; page: number; later: boolean; earlier: boolean } {
  const last = Math.max(
    0,
    Math.ceil(months.length / HISTORY_MONTHS_PER_PAGE) - 1,
  );
  const at = Math.min(Math.max(0, Math.floor(page) || 0), last);
  return {
    months: months.slice(
      at * HISTORY_MONTHS_PER_PAGE,
      (at + 1) * HISTORY_MONTHS_PER_PAGE,
    ),
    page: at,
    later: at > 0,
    earlier: at < last,
  };
}
