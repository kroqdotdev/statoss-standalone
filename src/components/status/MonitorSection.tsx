import { packBuckets } from "@/lib/buckets";
import { CheckStrip } from "./CheckStrip";
import { RegionCharts } from "./RegionCharts";
import { FailureList } from "./FailureList";
import type { ReactNode } from "react";
import { LocalTime } from "@/components/LocalTime";
import { formatDuration, formatPercent, formatSpan } from "@/lib/format";
import type { Bucket, FailureRun, WindowSummary } from "@/lib/queries";
import type { RangeKey } from "@/lib/ranges";
import type { MonitorStatus } from "@/lib/state";
import type { MonitorType } from "@/db/schema";
import { LATENCY_TYPES } from "@/lib/monitor-types";
import type { DeployMarker } from "@/lib/deploys";
import type { LabelledLine } from "@/lib/locations";
import type { RegionView } from "@/lib/region-views";
import type { Region } from "@/lib/regions";
import { shownState, type Stated } from "@/lib/stated";
import { monitorAnchor } from "@/lib/overview";
import type { StripIncident } from "./CheckStrip";

export interface MonitorView {
  id: string;
  name: string;
  /** What kind of check it is; a component has no checks and no strip. */
  type: MonitorType;
  /** Monitors with the same group are shown together. */
  group: string | null;
  /** The line across the strip: the threshold its counted regions share. */
  slowThresholdMs: number | null;
  /** Whether it judges speed at all, with one threshold or one per region. */
  judgesSpeed?: boolean;
  status: MonitorStatus;
  /** When the current status began, or null before the first check. */
  since: number | null;
  /** When the last check ran, or null before the first. */
  lastCheckedAt: number | null;
  /** Whether that is longer ago than the checks should allow (see checkLate). */
  late: boolean;
  buckets: Bucket[];
  summary: WindowSummary;
  runs: FailureRun[];
  /**
   * On a range read from the rollups: when the single checks the list of
   * failures is read from begin. Failures before it show on the bars alone.
   */
  runsFrom?: number | null;
  /** Totals for the fixed last-24-hours window, used by the headline. */
  last24h: WindowSummary;
  /** Deploys in the window that touched this monitor, for the chart. */
  deploys?: DeployMarker[];
  /** Response times per check location, when the page draws them. */
  lines?: LabelledLine[];
  /**
   * The locations with readings in the range, when the page draws lines,
   * and whether each counts toward response time. One that does not is
   * checked for up and down only and gets no line.
   */
  checkedFrom?: Array<{ label: string; counted: boolean }>;
  /** Each region's checks over the range, when the page shows two or more. */
  regions?: RegionView[];
  /** The regions the bars' response times come from, by name. */
  speedFrom?: string[];
  /** While down from some regions only: those, by name. */
  downFrom?: string[] | null;
  /** Each region's state now, for the lines under the headline. */
  regionNow?: Array<{
    region: Region;
    name: string;
    down: boolean;
    since: number;
  }>;
  /** component: the vendor it follows, and what the vendor reports right now. */
  vendor?: {
    name: string;
    url: string;
    incidents: Array<{ name: string; url: string }>;
    /** Why there is no state from the vendor right now, or null. */
    problem: string | null;
  } | null;
}

/** A row's words for the state an open incident gives it. */
const STATED_WORDS = {
  degraded: "Degraded",
  partial: "Partial outage",
  major: "Major outage",
} as const;

/**
 * What a row says and in what colour: its checks, or the worse state an
 * open incident gives it, or that maintenance covers it now.
 */
function rowState(
  cp: MonitorView,
  now: number,
  tz: string,
  stated: Stated | undefined,
): { line: ReactNode; tone: string } {
  const shown = shownState(cp.status, stated);
  if (shown === "stated" && stated?.impact)
    return {
      line: `${STATED_WORDS[stated.impact]} for ${formatDuration(now - (stated.since ?? now))}`,
      tone:
        stated.impact === "degraded"
          ? "text-slow font-medium"
          : "text-fail font-medium",
    };
  if (shown === "maintenance" && stated?.maintenanceUntil)
    return {
      line: (
        <>
          Under maintenance until{" "}
          <LocalTime
            ts={stated.maintenanceUntil}
            style="when"
            now={now}
            fallback={tz}
          />
        </>
      ),
      tone: "text-muted",
    };
  return {
    line: statusLine(cp, now, tz),
    tone:
      cp.status === "down"
        ? "text-fail font-medium"
        : cp.status === "slow"
          ? "text-slow font-medium"
          : "text-muted",
  };
}

/** `tz` is the zone written before the visitor's browser takes over. */
function statusLine(cp: MonitorView, now: number, tz: string): ReactNode {
  if (cp.status === "unknown" || cp.since === null)
    return cp.type === "component"
      ? "Operational"
      : "Waiting for the first check";
  const duration = formatDuration(now - cp.since);
  const from =
    cp.downFrom && cp.downFrom.length > 0
      ? ` from ${cp.downFrom.join(" and ")}`
      : "";
  const since = (
    <>
      Down{from} for {duration}, since{" "}
      <LocalTime ts={cp.since} style="when" now={now} fallback={tz} />
    </>
  );
  if (cp.type === "component") {
    if (cp.status === "up") return `Operational for ${duration}`;
    if (cp.status === "slow") return `Degraded for ${duration}`;
    return since;
  }
  if (cp.status === "up") return `Up for ${duration}`;
  if (cp.status === "slow") return `Slow for ${duration}`;
  return since;
}

/** "Last checked 14 min ago", when the checks have stopped arriving. */
export function lateLine(cp: MonitorView, now: number): string | null {
  return cp.late && cp.lastCheckedAt !== null
    ? `Last checked ${formatSpan(now - cp.lastCheckedAt)} ago`
    : null;
}

// A vendor's "degraded" is its word, not a response time, so it is amber, not the slow indigo.
const VENDOR_DOT: Record<MonitorStatus, string> = {
  up: "bg-up",
  slow: "bg-timeout",
  down: "bg-fail",
  unknown: "bg-rule-strong",
};

/**
 * A component that follows a vendor: one compact row. The state is the
 * vendor's word, so the row says whose word it is, and while the vendor has
 * an incident open its title stands in for that line, linked to the vendor.
 */
function VendorRow({
  monitor,
  vendor,
  incident,
  now,
  tz,
  as: Heading,
}: {
  monitor: MonitorView;
  vendor: NonNullable<MonitorView["vendor"]>;
  /** The owner's open incident that names this component, if any. */
  incident: { href: string; title: string } | null;
  now: number;
  tz: string;
  as: "h2" | "h3" | "p";
}) {
  // No word from the vendor: the row says so instead of a state.
  const unread = vendor.problem !== null;
  const tone = unread
    ? "text-muted"
    : monitor.status === "down"
      ? "text-fail font-medium"
      : monitor.status === "slow"
        ? "text-timeout-ink font-medium"
        : "text-muted";
  let host = vendor.url;
  try {
    host = new URL(vendor.url).host.replace(/^www\./, "");
  } catch {
    // Shown as stored.
  }
  return (
    <section
      id={monitorAnchor(monitor.id)}
      className="border-rule scroll-mt-6 border-t py-3.5"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-0.5">
        <Heading className="page-minor flex items-baseline gap-2.5 text-[15.5px] leading-tight font-medium">
          <span
            aria-hidden="true"
            className={`size-2 shrink-0 translate-y-[-1px] rounded-full ${unread ? VENDOR_DOT.unknown : VENDOR_DOT[monitor.status]}`}
          />
          {monitor.name}
        </Heading>
        <span className="flex flex-wrap items-baseline gap-x-4 text-[14.5px]">
          {incident !== null && (
            <a
              href={incident.href}
              className="text-fail text-[13.5px] underline underline-offset-4"
            >
              Incident open
            </a>
          )}
          <span className={tone}>
            {unread ? "No status available" : statusLine(monitor, now, tz)}
          </span>
        </span>
      </div>
      <p className="text-muted mt-1 pl-[1.125rem] text-[13px] leading-snug">
        {unread ? (
          <>
            Could not be read from{" "}
            <a href={vendor.url} rel="noreferrer" className="link">
              {host}
            </a>
          </>
        ) : vendor.incidents.length === 0 ? (
          <>
            As reported on{" "}
            <a href={vendor.url} rel="noreferrer" className="link">
              {host}
            </a>
          </>
        ) : (
          vendor.incidents.map((i) => (
            <span key={i.url + i.name} className="block">
              {vendor.name} reports:{" "}
              <a href={i.url} rel="noreferrer" className="link">
                {i.name}
              </a>
            </span>
          ))
        )}
      </p>
    </section>
  );
}

export function MonitorSection({
  monitor,
  range,
  now,
  incident = null,
  as: Heading = "h2",
  tz = "UTC",
  locationOrder = [],
  seenFrom = false,
  checksUrl = null,
  stated,
  incidents = [],
}: {
  monitor: MonitorView;
  range: RangeKey;
  now: number;
  /** An open incident that names this monitor, if any; its card is linked. */
  incident?: { href: string; title: string } | null;
  /** Inside a group the monitor heading sits one level down. */
  as?: "h2" | "h3" | "p";
  /** The zone times are shown in. */
  tz?: string;
  /** Every location drawn on the page, in legend order, so each keeps its line style. */
  locationOrder?: string[];
  /** The dashboard names the locations that saw each failed run. */
  seenFrom?: boolean;
  /** Where the checks behind a bar are fetched; a click on a bar opens them. */
  checksUrl?: string | null;
  /** What open incidents and maintenance say about this row. */
  stated?: Stated;
  /** Incidents in the range that touched this monitor, named on its bars. */
  incidents?: StripIncident[];
}) {
  const { line, tone } = rowState(monitor, now, tz, stated);
  const pct =
    monitor.type === "component"
      ? ""
      : formatPercent(monitor.summary.up, monitor.summary.total);
  if (monitor.vendor)
    return (
      <VendorRow
        monitor={monitor}
        vendor={monitor.vendor}
        incident={incident}
        now={now}
        tz={tz}
        as={Heading}
      />
    );
  if (monitor.type === "component") {
    // A strip once the component has a history to draw.
    const history = monitor.buckets.some((b) => b.total > 0);
    return (
      <section
        id={monitorAnchor(monitor.id)}
        className={`border-rule scroll-mt-6 border-t ${history ? "py-8" : "py-5"}`}
      >
        <div
          className={`flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 ${history ? "mb-4" : ""}`}
        >
          <Heading className="page-heading text-[17px] leading-tight font-medium">
            {monitor.name}
          </Heading>
          <p className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-[15px]">
            {incident !== null && (
              <a
                href={incident.href}
                className="text-fail text-[13.5px] underline underline-offset-4"
              >
                Incident open
              </a>
            )}
            <span className={tone}>{line}</span>
          </p>
        </div>
        {history && (
          <CheckStrip
            buckets={packBuckets(monitor.buckets)}
            range={range}
            summary={monitor.summary}
            name={monitor.name}
            now={now}
            tz={tz}
            timed={false}
            states
            incidents={incidents}
          />
        )}
      </section>
    );
  }
  return (
    <section
      id={monitorAnchor(monitor.id)}
      className="border-rule scroll-mt-6 border-t py-8"
    >
      <div className="mb-4 flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
        <Heading className="page-heading text-[17px] leading-tight font-medium">
          {monitor.name}
        </Heading>
        <p className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-[15px]">
          {incident !== null && (
            <a
              href={incident.href}
              className="text-fail text-[13.5px] underline underline-offset-4"
            >
              Incident open
            </a>
          )}
          <span className={tone}>{line}</span>
          {lateLine(monitor, now) && (
            <span className="text-muted">{lateLine(monitor, now)}</span>
          )}
          {pct !== "" && (
            <span className="text-ink" title="Checks passed in this window">
              {pct} passed
            </span>
          )}
        </p>
      </div>
      <CheckStrip
        buckets={packBuckets(monitor.buckets)}
        range={range}
        summary={monitor.summary}
        name={monitor.name}
        now={now}
        slowThresholdMs={monitor.slowThresholdMs}
        tz={tz}
        markers={monitor.deploys ?? []}
        lines={monitor.lines ?? []}
        lineOrder={locationOrder}
        lanes={(monitor.regions ?? []).map((r) => ({
          name: r.name,
          short: r.short,
          up: r.up,
          down: r.down,
          outage: r.outage,
        }))}
        speedFrom={monitor.speedFrom ?? []}
        detail={checksUrl ? { url: checksUrl, monitorId: monitor.id } : null}
        timed={LATENCY_TYPES.has(monitor.type)}
        incidents={incidents}
      />
      {LATENCY_TYPES.has(monitor.type) &&
        (monitor.regions ?? []).length > 1 && (
          <RegionCharts regions={monitor.regions ?? []} />
        )}
      <FailureList
        runs={monitor.runs}
        now={now}
        tz={tz}
        seenFrom={seenFrom}
        down={monitor.status === "down"}
        listedFrom={
          monitor.runsFrom != null &&
          monitor.buckets.some(
            (b) =>
              b.total > b.up && b.ts < (monitor.runsFrom ?? 0) - 60 * 60 * 1000,
          )
            ? monitor.runsFrom
            : null
        }
      />
    </section>
  );
}
