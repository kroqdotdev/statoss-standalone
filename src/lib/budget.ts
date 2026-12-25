import type Database from "better-sqlite3";
import { rollupSummary, type WindowSummary } from "./queries";

const MINUTE_MS = 60_000;

/** [start, end) of the UTC month that contains `ts`. */
export function monthWindow(ts: number): { start: number; end: number } {
  const d = new Date(ts);
  const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  const end = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  return { start, end };
}

/** "September 2026", in UTC. */
export function monthName(ts: number): string {
  return new Date(ts).toLocaleDateString("en-GB", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}

/** "2026-09", the key a report is filed under. */
export function monthKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** The budget's window: the past 30 days. */
export const BUDGET_DAYS = 30;
const DAY_MS = 24 * 60 * MINUTE_MS;
const BUDGET_MINUTES = BUDGET_DAYS * 24 * 60;

/**
 * [start, end) of the past 30 days at `now`: today so far and the 29 whole
 * UTC days before it. Rollups that old are whole UTC days, so the window
 * starts at a midnight rather than cutting a day; it never reaches back
 * past 30 days, and an outage drops out 29 to 30 days after it. The
 * totals' `hours` say how much time they cover, which is what
 * minutesCovered spreads failed checks over.
 */
export function budgetWindow(now: number): { start: number; end: number } {
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  return { start: today - (BUDGET_DAYS - 1) * DAY_MS, end: now + 1 };
}

/**
 * The downtime a target allows over a span, in whole minutes, except that
 * a 99.999% target leaves under a minute a month and rounding that to
 * nothing would read as "0 min budget".
 */
export function allowedMinutes(target: number, spanMinutes: number): number {
  const raw = ((100 - target) / 100) * spanMinutes;
  return raw < 1 ? raw : Math.round(raw);
}

export interface ErrorBudget {
  /** The uptime target in percent. */
  target: number;
  /** Checks passed over checks run in the past 30 days, in percent, or null before any. */
  uptime: number | null;
  /** The allowance for 30 days, from the target. */
  budgetMinutes: number;
  /** The share of failed checks applied to the time the checks cover. */
  downMinutes: number;
  slowMinutes: number;
  remainingMinutes: number;
  /** The window's length: 30 days in minutes. */
  windowMinutes: number;
}

/**
 * Sums summaries across a page's monitors. The mean response time is over
 * the readings each part's mean was taken from, so a heartbeat (no response
 * time) does not pull it down.
 */
export function combine(parts: WindowSummary[]): WindowSummary {
  const total = parts.reduce((n, p) => n + p.total, 0);
  const up = parts.reduce((n, p) => n + p.up, 0);
  const weight = (p: WindowSummary) =>
    p.latencyMs === null ? 0 : (p.latencyN ?? p.up);
  const readings = parts.reduce((n, p) => n + weight(p), 0);
  const latencySum = parts.reduce(
    (n, p) => n + (p.latencyMs ?? 0) * weight(p),
    0,
  );
  const hours = parts.some((p) => p.hours !== undefined)
    ? Math.max(...parts.map((p) => p.hours ?? 0))
    : undefined;
  return {
    total,
    up,
    timeouts: parts.reduce((n, p) => n + p.timeouts, 0),
    slow: parts.reduce((n, p) => n + p.slow, 0),
    maintenance: parts.reduce((n, p) => n + p.maintenance, 0),
    latencyMs: readings > 0 ? Math.round(latencySum / readings) : null,
    latencyN: readings,
    ...(hours !== undefined ? { hours } : {}),
  };
}

/**
 * The minutes a share of checks stands for. Checks cover the hours they
 * ran in, not the whole span: a monitor added two days ago that failed a
 * tenth of its checks was down a tenth of two days, not of the span.
 */
export function minutesCovered(
  part: number,
  totals: WindowSummary,
  spanMinutes: number,
): number {
  if (totals.total === 0) return 0;
  const covered =
    totals.hours !== undefined
      ? Math.min(spanMinutes, totals.hours * 60)
      : spanMinutes;
  return Math.round((part / totals.total) * covered);
}

/**
 * The past 30 days against a target. The budget is a fixed allowance for
 * 30 days, so it does not reset on the 1st. Down time is the share of
 * checks that failed applied to the time the checks cover, which is the
 * honest figure when checks are a minute apart and stays sane on the
 * five-minute plan. Maintenance checks are not in the totals, so they
 * never spend budget.
 */
export function errorBudget(
  totals: WindowSummary,
  target: number,
): ErrorBudget {
  const budgetMinutes = allowedMinutes(target, BUDGET_MINUTES);
  const uptime = totals.total === 0 ? null : (totals.up / totals.total) * 100;
  const downMinutes = minutesCovered(
    totals.total - totals.up,
    totals,
    BUDGET_MINUTES,
  );
  const slowMinutes = minutesCovered(totals.slow, totals, BUDGET_MINUTES);
  return {
    target,
    uptime,
    budgetMinutes,
    downMinutes,
    slowMinutes,
    remainingMinutes: budgetMinutes - downMinutes,
    windowMinutes: BUDGET_MINUTES,
  };
}

/** The past 30 days' totals for a set of monitors, from the rollups. */
export function budgetTotals(
  db: Database.Database,
  monitorIds: string[],
  now: number,
): WindowSummary {
  const { start, end } = budgetWindow(now);
  return combine(monitorIds.map((id) => rollupSummary(db, id, start, end)));
}

/** "99.97%" or "100%". Rounded down: one failed check never reads as 100. */
export function formatUptime(pct: number | null): string {
  if (pct === null) return "";
  if (pct >= 100) return "100%";
  return `${(Math.floor(pct * 100) / 100).toFixed(2)}%`;
}

/** "1 h 12 min", "12 min", "0 min", "under a minute". */
export function formatMinutes(minutes: number): string {
  if (minutes > 0 && minutes < 1) return "under a minute";
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return rest === 0 ? `${h} h` : `${h} h ${rest} min`;
}

/**
 * The one sentence the public page shows when a target is set. Example:
 * "Past 30 days: 99.97% up against a 99.9% target. 12 min of the 43 min
 * downtime budget spent."
 */
export function describeBudget(b: ErrorBudget): string {
  if (b.uptime === null)
    return `Past 30 days: no checks yet against a ${b.target}% target.`;
  const spent =
    b.downMinutes === 0
      ? `None of the ${formatMinutes(b.budgetMinutes)} downtime budget spent`
      : b.remainingMinutes >= 0
        ? `${formatMinutes(b.downMinutes)} of the ${formatMinutes(b.budgetMinutes)} downtime budget spent`
        : `${formatMinutes(b.downMinutes)} down, ${formatMinutes(-b.remainingMinutes)} over the ${formatMinutes(b.budgetMinutes)} budget`;
  // The window's total, not a streak: the monitor rows show streaks.
  const slow =
    b.slowMinutes > 0 ? ` ${formatMinutes(b.slowMinutes)} slow in total.` : "";
  return `Past 30 days: ${formatUptime(b.uptime)} up against a ${b.target}% target. ${spent}.${slow}`;
}
