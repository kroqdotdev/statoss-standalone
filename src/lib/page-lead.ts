import type { ServerLimits } from "./server-limits";
import type { MonitorView } from "@/components/status/MonitorSection";
import { getDrizzle, getSqlite } from "@/db";
import type { StatusPage } from "@/db/schema";
import {
  budgetTotals,
  errorBudget,
  formatMinutes,
  formatUptime,
} from "./budget";
import { pageMonitors } from "./dashboard-data";
import {
  formatCount,
  formatPercent,
  joinPlaces,
  uptimePercent,
} from "./format";
import { currentIncidents, type IncidentView } from "./incidents";
import { activeMonitorsByUser } from "./limits";
import type { WindowSummary } from "./queries";
import { ownOf } from "./state";
import { monitorView } from "./status-data";

/**
 * What a status page's Overview leads with: a sentence on its monitors and
 * four figures under it (checks passed, median response, uptime over 30
 * days with its target, and the downtime budget left, or checks failed on
 * a page with no target). The page's own Overview and a project's overview
 * of one page both say it from here.
 */

/** A figure of the lead; a null value has no reading yet and shows a dash. */
export interface LeadFigure {
  key: "checks" | "median" | "uptime" | "budget" | "failed";
  value: string | null;
  label: string;
  /** A text colour class for a figure outside its bounds, or "". */
  tone: string;
}

export interface PageLead {
  sentence: string;
  figures: LeadFigure[];
}

type LeadMonitor = Pick<
  MonitorView,
  "id" | "type" | "name" | "status" | "downFrom" | "vendor" | "last24h"
>;

/**
 * What is wrong, by name, and how much is not: "Checkout is down from
 * Europe. The other monitor is up." A monitor with no result yet is
 * neither: it is named as waiting, never counted as up.
 */
export function pageSentence(
  /** The monitors that are checked, without the vendors' unless they count. */
  own: Array<Pick<MonitorView, "name" | "status" | "downFrom">>,
  /** How many monitors are checked. */
  live: number,
  open: Array<Pick<IncidentView, "kind" | "impact">>,
): string {
  const downNames = own.filter((m) => m.status === "down").map((m) => m.name);
  const slowNames = own.filter((m) => m.status === "slow").map((m) => m.name);
  const waitingNames = own
    .filter((m) => m.status === "unknown")
    .map((m) => m.name);
  const trouble: string[] = [];
  // One sentence per set of regions the monitors are down from.
  const downFrom = new Map<string, string[]>();
  for (const m of own.filter((m) => m.status === "down")) {
    const from = m.downFrom?.length ? ` from ${m.downFrom.join(" and ")}` : "";
    downFrom.set(from, [...(downFrom.get(from) ?? []), m.name]);
  }
  for (const [from, names] of downFrom)
    trouble.push(
      `${joinPlaces(names)} ${names.length === 1 ? "is" : "are"} down${from}.`,
    );
  if (slowNames.length > 0)
    trouble.push(
      `${joinPlaces(slowNames)} ${slowNames.length === 1 ? "is" : "are"} slow.`,
    );
  const rest =
    own.length - downNames.length - slowNames.length - waitingNames.length;
  if (waitingNames.length > 0)
    trouble.push(
      rest === 0 && trouble.length === 0
        ? "Waiting for the first check, which comes within two minutes."
        : `${joinPlaces(waitingNames)} ${waitingNames.length === 1 ? "is" : "are"} waiting for the first check.`,
    );
  if (trouble.length > 0 && rest > 0)
    trouble.push(
      rest === 1 ? "The other monitor is up." : `The other ${rest} are up.`,
    );
  if (trouble.length > 0) return trouble.join(" ");
  if (live === 0) return "Paused by the server's limits.";
  return open.some((i) => i.kind === "incident" && i.impact !== "none")
    ? "Every monitor is responding; an incident is open."
    : "Everything is up.";
}

/** The four figures, from the last day's checks and the past 30 days'. */
export function pageFigures({
  monitors,
  past30,
  uptimeTarget,
}: {
  monitors: Array<Pick<MonitorView, "last24h">>;
  past30: WindowSummary;
  uptimeTarget: number | null;
}): LeadFigure[] {
  const total = monitors.reduce((n, m) => n + m.last24h.total, 0);
  const failed = monitors.reduce(
    (n, m) => n + (m.last24h.total - m.last24h.up),
    0,
  );
  // The monitor in the middle, by its median over the day.
  const medians = monitors
    .map((m) => m.last24h.latencyMs)
    .filter((ms): ms is number => ms !== null)
    .sort((a, b) => a - b);
  const typical =
    medians.length > 0 ? medians[Math.ceil(medians.length / 2) - 1] : null;
  const budget =
    uptimeTarget === null ? null : errorBudget(past30, uptimeTarget);
  const uptime = uptimePercent(past30.up, past30.total);
  return [
    {
      key: "checks",
      value: total === 0 ? null : formatPercent(total - failed, total),
      label: "checks passed, last 24 hours",
      tone: "",
    },
    {
      key: "median",
      value: typical === null ? null : `${formatCount(typical)} ms`,
      label: "median response, 24 hours",
      tone: "",
    },
    {
      key: "uptime",
      value: uptime === null ? null : formatUptime(uptime),
      label: budget
        ? `up, past 30 days, target ${budget.target}%`
        : "up, past 30 days",
      tone:
        budget && budget.uptime !== null && budget.uptime < budget.target
          ? "text-fail"
          : "",
    },
    budget
      ? {
          key: "budget",
          value:
            budget.uptime === null
              ? null
              : budget.remainingMinutes < 0
                ? `${formatMinutes(-budget.remainingMinutes)} over`
                : formatMinutes(budget.remainingMinutes),
          label: "downtime budget left, past 30 days",
          tone:
            budget.remainingMinutes < 0
              ? "text-fail"
              : budget.budgetMinutes > 0 &&
                  budget.remainingMinutes < budget.budgetMinutes / 4
                ? "text-timeout-ink"
                : "",
        }
      : {
          key: "failed",
          value: total === 0 ? null : formatCount(failed),
          label: "checks failed, last 24 hours",
          tone: failed > 0 ? "text-fail" : "",
        },
  ];
}

/**
 * The lead from a page's monitors as its Overview reads them: the paused
 * ones (past the server's limits) are left out of the sentence, and a vendor's trouble
 * is left to its row unless the page counts vendors.
 */
export function pageLead<M extends LeadMonitor>({
  monitors,
  isPaused,
  vendorsCount,
  open,
  past30,
  uptimeTarget,
}: {
  monitors: M[];
  isPaused: (m: M) => boolean;
  vendorsCount: boolean;
  open: Array<Pick<IncidentView, "kind" | "impact">>;
  past30: WindowSummary;
  uptimeTarget: number | null;
}): PageLead {
  const live = monitors.filter((m) => !isPaused(m));
  const own = ownOf(live, (m) => Boolean(m.vendor), vendorsCount);
  return {
    sentence: pageSentence(own, live.length, open),
    figures: pageFigures({ monitors, past30, uptimeTarget }),
  };
}

/**
 * A page's lead read for a screen other than its Overview, with the
 * incidents and maintenance it lists (internal ones too); null for a page
 * with no monitor, which has nothing to lead with.
 */
export function readPageLead(
  teamId: string,
  page: StatusPage,
  limits: ServerLimits,
  now: number,
): (PageLead & { listed: IncidentView[] }) | null {
  const db = getDrizzle();
  const rows = pageMonitors(page.id);
  if (rows.length === 0) return null;
  const monitors = rows.map((m) =>
    monitorView(
      m,
      "24h",
      now,
      [],
      true,
      true,
      limits.intervalSeconds,
      page.latencyLocations,
    ),
  );
  // Components are always active and take no slot.
  const active = activeMonitorsByUser(db, teamId, limits).get(page.id);
  return {
    ...pageLead({
      monitors,
      isPaused: (m) => m.type !== "component" && !active?.has(m.id),
      vendorsCount: page.vendorsCount,
      open: currentIncidents(db, page.id, now),
      past30: budgetTotals(
        getSqlite(),
        rows.map((m) => m.id),
        now,
      ),
      uptimeTarget: page.uptimeTarget,
    }),
    listed: currentIncidents(db, page.id, now, undefined, true),
  };
}
