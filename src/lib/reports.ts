import type Database from "better-sqlite3";
import { and, asc, eq } from "drizzle-orm";
import type { Db } from "@/db";
import {
  incident,
  monitor,
  statusPage,
  user,
  type AlertDestinationRow,
} from "@/db/schema";
import { visiblePage } from "./page-visibility";
import { pageDestinations, tickedByPage } from "./alert-destinations";
import {
  allowedMinutes,
  combine,
  formatMinutes,
  formatUptime,
  minutesCovered,
  monthKey,
  monthName,
  monthWindow,
} from "./budget";
import { renderEmail } from "./emails/layout";
import { formatDuration, formatUtcDay } from "./format";
import { noreplyFrom, sendMail, type SendMail } from "./mail";
import { recordReport } from "./metrics";
import { pageUrl } from "./pages";
import { rollupSeries, rollupSummary, type WindowSummary } from "./queries";
import { liveMonitor } from "./monitor-live";

/**
 * The monthly uptime report: one email per page on the first of the month,
 * covering the month just ended. Built from the rollups and the
 * incident table, so it costs nothing to keep.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60_000;

export interface ReportMonitor {
  name: string;
  totals: WindowSummary;
  downMinutes: number;
  slowMinutes: number;
}

export interface MonthlyReport {
  month: string;
  pageName: string;
  pageUrl: string;
  totals: WindowSummary;
  uptime: number | null;
  downMinutes: number;
  slowMinutes: number;
  monitors: ReportMonitor[];
  incidents: Array<{
    title: string;
    startedAt: number;
    minutes: number | null;
  }>;
  maintenanceCount: number;
  /** The day with the lowest share of passed checks, if any check failed. */
  worstDay: { ts: number; uptime: number } | null;
  target: number | null;
  budgetMinutes: number | null;
}

/** Share of failed (or slow) checks applied to the time the checks cover. */
function minutesOf(
  part: number,
  totals: WindowSummary,
  monthMinutes: number,
): number {
  return minutesCovered(part, totals, monthMinutes);
}

export function buildMonthlyReport(
  db: Db,
  sqlite: Database.Database,
  page: { id: string; name: string; url: string; uptimeTarget: number | null },
  monthStart: number,
): MonthlyReport {
  const { start, end } = monthWindow(monthStart);
  const monthMinutes = Math.round((end - start) / MINUTE_MS);
  const monitorRows = db
    .select({ id: monitor.id, name: monitor.name })
    .from(monitor)
    .where(and(eq(monitor.pageId, page.id), liveMonitor))
    .orderBy(asc(monitor.position), asc(monitor.createdAt))
    .all();
  const monitors: ReportMonitor[] = monitorRows.map((m) => {
    const totals = rollupSummary(sqlite, m.id, start, end);
    return {
      name: m.name,
      totals,
      downMinutes: minutesOf(totals.total - totals.up, totals, monthMinutes),
      slowMinutes: minutesOf(totals.slow, totals, monthMinutes),
    };
  });
  const totals = combine(monitors.map((c) => c.totals));
  // Worst day: daily buckets across the month, summed over monitors.
  const days = Math.round((end - start) / DAY_MS);
  const perDay = new Array<{ total: number; up: number }>(days)
    .fill({ total: 0, up: 0 })
    .map(() => ({ total: 0, up: 0 }));
  for (const m of monitorRows) {
    const series = rollupSeries(
      sqlite,
      m.id,
      {
        key: "90d",
        label: "",
        phrase: "",
        bucketMs: DAY_MS,
        buckets: days,
        days,
      },
      end - 1,
    );
    series.forEach((b, i) => {
      perDay[i].total += b.total;
      perDay[i].up += b.up;
    });
  }
  let worstDay: MonthlyReport["worstDay"] = null;
  perDay.forEach((d, i) => {
    if (d.total === 0 || d.up === d.total) return;
    const uptime = (d.up / d.total) * 100;
    if (worstDay === null || uptime < worstDay.uptime)
      worstDay = { ts: start + i * DAY_MS, uptime };
  });
  const rows = db
    .select()
    .from(incident)
    .where(eq(incident.pageId, page.id))
    .all()
    // The month of the public page: internal incidents are not on it.
    .filter((r) => !r.internal && r.startedAt >= start && r.startedAt < end)
    .sort((a, b) => a.startedAt - b.startedAt);
  return {
    month: monthName(start),
    pageName: page.name,
    pageUrl: page.url,
    totals,
    uptime: totals.total === 0 ? null : (totals.up / totals.total) * 100,
    downMinutes: minutesOf(totals.total - totals.up, totals, monthMinutes),
    slowMinutes: minutesOf(totals.slow, totals, monthMinutes),
    monitors,
    incidents: rows
      .filter((r) => r.kind === "incident")
      .map((r) => ({
        title: r.title,
        startedAt: r.startedAt,
        minutes:
          r.resolvedAt === null
            ? null
            : Math.round((r.resolvedAt - r.startedAt) / MINUTE_MS),
      })),
    maintenanceCount: rows.filter((r) => r.kind === "maintenance").length,
    worstDay,
    target: page.uptimeTarget,
    budgetMinutes:
      page.uptimeTarget === null
        ? null
        : allowedMinutes(page.uptimeTarget, monthMinutes),
  };
}

/**
 * The report: one sentence with the month's uptime and, with a target,
 * where it left the budget; then a line per monitor; then the incidents
 * and maintenance windows in a line each.
 */
export function renderMonthlyReport(r: MonthlyReport): {
  subject: string;
  text: string;
  html: string;
} {
  const monthOnly = r.month.replace(/ \d{4}$/, "");
  let lead: string;
  if (r.uptime === null) {
    lead = `No checks ran on ${r.pageName} in ${r.month}.`;
  } else {
    const down = formatMinutes(r.downMinutes);
    let budget = r.downMinutes > 0 ? `, about ${down} down` : "";
    if (r.target !== null && r.budgetMinutes !== null)
      budget =
        r.downMinutes > r.budgetMinutes
          ? `, ${formatMinutes(r.downMinutes - r.budgetMinutes)} over its ${formatMinutes(r.budgetMinutes)} budget`
          : r.downMinutes > 0
            ? `, ${down} down, inside its ${formatMinutes(r.budgetMinutes)} budget`
            : `, inside its ${formatMinutes(r.budgetMinutes)} budget`;
    lead = `${r.pageName} was ${formatUptime(r.uptime)} up in ${monthOnly}${budget}.`;
  }
  const list =
    r.uptime === null
      ? []
      : r.monitors.map((c) => {
          if (c.totals.total === 0) return `${c.name}: no checks`;
          const bits = [
            `${formatUptime((c.totals.up / c.totals.total) * 100)} up`,
          ];
          if (c.downMinutes > 0)
            bits.push(`${formatMinutes(c.downMinutes)} down`);
          if (c.slowMinutes > 0)
            bits.push(`${formatMinutes(c.slowMinutes)} slow`);
          return `${c.name}: ${bits.join(", ")}`;
        });
  const after: string[] = [];
  if (r.incidents.length > 0) {
    after.push(
      `${r.incidents.length === 1 ? "One incident" : `${r.incidents.length} incidents`}: ${r.incidents
        .map(
          (i) =>
            `${i.title} (${formatUtcDay(i.startedAt)}${i.minutes === null ? ", still open" : `, ${formatDuration(i.minutes * MINUTE_MS)}`})`,
        )
        .join("; ")}.`,
    );
  } else if (r.uptime !== null) {
    after.push("No incidents.");
  }
  if (r.maintenanceCount > 0)
    after.push(
      `${r.maintenanceCount === 1 ? "One maintenance window" : `${r.maintenanceCount} maintenance windows`}, not counted above.`,
    );
  return {
    subject: `${r.pageName}: ${r.month} uptime report`,
    ...renderEmail({
      heading: `${r.month} on ${r.pageName}`,
      paragraphs: [lead],
      list,
      after,
      action: { label: "Open the status page", url: `${r.pageUrl}?range=90d` },
      footer:
        "Sent on the first of each month to the addresses the page's alerts go to. Turn it off under the page's Settings, Notifications.",
    }),
  };
}

/**
 * Where a page's report goes: every address its alerts go to, whether
 * alerts are on or not, or the account's own when there is none.
 */
export function reportAddresses(
  page: { alertOwnerEmail: boolean },
  ownerEmail: string,
  ticked: AlertDestinationRow[],
): string[] {
  const emails = (
    pageDestinations(
      { alertsEnabled: true, alertOwnerEmail: page.alertOwnerEmail },
      ownerEmail,
      ticked,
    ) ?? []
  ).flatMap((d) => (d.kind === "email" ? [d.to] : []));
  return emails.length > 0 ? emails : [ownerEmail];
}

/**
 * Sends the report for the month just ended to every page that
 * has it on, once. Meant to run daily; on days other than the first it only
 * catches up pages that were missed.
 */
export async function sendDueReports(
  db: Db,
  sqlite: Database.Database,
  now: number,
  send: SendMail = sendMail,
): Promise<number> {
  const { start } = monthWindow(now);
  const previous = monthWindow(start - 1);
  const key = monthKey(previous.start);
  const pages = db
    .select({ page: statusPage, ownerEmail: user.email })
    .from(statusPage)
    .innerJoin(user, eq(user.id, statusPage.userId))
    .where(and(eq(statusPage.monthlyReport, true), visiblePage))
    .all();
  const ticked = tickedByPage(db);
  let sent = 0;
  for (const { page, ownerEmail } of pages) {
    if (page.lastReportMonth === key) continue;
    // A page created after the month ended has nothing to report on.
    if (page.createdAt.getTime() >= previous.end) continue;
    const report = buildMonthlyReport(
      db,
      sqlite,
      {
        id: page.id,
        name: page.name,
        url: pageUrl(page),
        uptimeTarget: page.uptimeTarget,
      },
      previous.start,
    );
    // Marked only once the mail is out, so a failed send is retried on the
    // next day's catch-up instead of being lost for the month.
    const markReported = () =>
      db
        .update(statusPage)
        .set({ lastReportMonth: key })
        .where(eq(statusPage.id, page.id))
        .run();
    if (report.uptime === null) {
      markReported();
      continue;
    }
    // One mail to each address, so the addresses do not see each other.
    // The month counts as sent once any went out: a second try would
    // mail the others twice.
    let went = false;
    for (const to of reportAddresses(
      page,
      ownerEmail,
      ticked.get(page.id) ?? [],
    )) {
      try {
        await send({ from: noreplyFrom(), to, ...renderMonthlyReport(report) });
        went = true;
        recordReport();
      } catch (err) {
        console.error(`[reports] ${page.name}: send failed`, err);
      }
    }
    if (went) {
      markReported();
      sent++;
    }
  }
  if (sent > 0) console.log(`[reports] sent ${sent} for ${key}`);
  return sent;
}
