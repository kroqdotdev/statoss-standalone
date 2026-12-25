import type { MonitorView } from "./MonitorSection";
import { LocalTime } from "@/components/LocalTime";
import {
  failureSummary,
  formatDuration,
  formatSpan,
  pluralize,
} from "@/lib/format";
import type { IncidentView } from "@/lib/incidents";
import type { Overall } from "@/lib/state";

const DOT: Record<Overall, string> = {
  operational: "text-up",
  degraded: "text-slow",
  partial: "text-fail",
  major: "text-fail",
  unknown: "text-rule-strong",
};

function joinNames(names: string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

export function headline(
  site: string,
  overall: Overall,
  count: number,
  /** Whether everything that is slow is a component, which has no speed. */
  componentsOnly = false,
  /** The regions everything down is down from, when that is not all of them. */
  from: string[] | null = null,
): string {
  const where = from && from.length > 0 ? ` from ${joinNames(from)}` : "";
  if (overall === "operational") return `${site} is up.`;
  if (overall === "major") return `${site} is down${where}.`;
  if (overall === "unknown")
    return count === 0 ? `${site} is not checked yet.` : `Checking ${site}.`;
  if (overall === "degraded") {
    const word = componentsOnly ? "degraded" : "slow";
    return count === 1 ? `${site} is ${word}.` : `Part of ${site} is ${word}.`;
  }
  return `Part of ${site} is down${where}.`;
}

/**
 * The regions every monitor that is down is down from, when they all are
 * down from the same ones and not everywhere; otherwise null.
 */
export function commonDownFrom(monitors: MonitorView[]): string[] | null {
  const down = monitors.filter((m) => m.status === "down");
  if (down.length === 0) return null;
  const first = down[0].downFrom ?? null;
  if (first === null || first.length === 0) return null;
  const key = first.join("\0");
  return down.every((m) => (m.downFrom ?? []).join("\0") === key)
    ? first
    : null;
}

/**
 * When an open incident sets the headline, the detail names it, then says
 * how the monitors it does not name are doing, so the good news is not lost.
 */
function incidentDetail(
  incidents: IncidentView[],
  monitors: MonitorView[],
  now: number,
): string {
  const worst = incidents[0];
  const more = incidents.length - 1;
  const lead = `${worst.title}, open for ${formatDuration(now - worst.startedAt)}${
    more === 0 ? "" : `, and ${pluralize(more, "other incident")}`
  }.`;
  // Only the monitors the headline speaks for: a vendor's component the
  // page does not count is neither named here nor among the others.
  const counted = new Set(monitors.map((m) => m.id));
  const named = new Set(
    incidents
      .flatMap((i) => i.monitors.map((m) => m.id))
      .filter((id) => counted.has(id)),
  );
  // An incident that names none of them is about the whole page.
  if (named.size === 0) return lead;
  const rest = othersLine(
    monitors.filter((m) => !named.has(m.id)),
    now,
  );
  return rest === "" ? lead : `${lead} ${rest}`;
}

/**
 * "The other 6 monitors are responding.", about those an incident does not
 * name; trouble among them is named as the headline would name it.
 */
function othersLine(others: MonitorView[], now: number): string {
  if (others.some((m) => m.status === "down" || m.status === "slow"))
    return detail(others, now);
  const unknown = others.filter((m) => m.status === "unknown").length;
  const up = others.length - unknown;
  if (up === 0) return "";
  // Hand-set components have no checks: they are operational, not responding.
  const components = others.every((m) => m.type === "component");
  const noun = components ? "component" : "monitor";
  const verb = components ? "operational" : "responding";
  if (unknown > 0)
    return `${pluralize(up, `other ${noun}`)} ${up === 1 ? "is" : "are"} ${verb}.`;
  return up === 1
    ? `The other ${noun} is ${verb}.`
    : `The other ${up} ${noun}s are ${verb}.`;
}

function detail(monitors: MonitorView[], now: number): string {
  const down = monitors.filter((cp) => cp.status === "down");
  const slow = monitors.filter((cp) => cp.status === "slow");
  const unknown = monitors.filter((cp) => cp.status === "unknown").length;
  const up = monitors.length - down.length - unknown;
  if (monitors.length === 0) return "The owner has not added any monitors yet.";
  // Hand-set components have no checks: they are operational, not responding.
  const components = monitors.every((cp) => cp.type === "component");
  if (components && down.length === 0 && slow.length === 0)
    return monitors.length === 1
      ? `${monitors[0].name} is operational.`
      : `All ${monitors.length} components are operational.`;
  if (unknown === monitors.length) {
    return "The first checks have not finished yet. Results appear here within a minute.";
  }
  if (down.length === 0) {
    const pending =
      unknown === 0 ? "" : ` ${pluralize(unknown, "monitor")} not checked yet.`;
    if (slow.length > 0) {
      const longest = Math.max(...slow.map((cp) => now - (cp.since ?? now)));
      const rest = up - slow.length;
      // A component has no response time: it is degraded, not slow.
      const components = slow.every((cp) => cp.type === "component");
      return `${joinNames(slow.map((cp) => cp.name))} ${slow.length === 1 ? "has" : "have"} been ${components ? "degraded" : "responding slowly"} for ${formatDuration(longest)}.${
        rest === 0
          ? ""
          : rest === 1
            ? ` The other monitor is responding${components ? "" : " at normal speed"}.`
            : ` The other ${rest} monitors are responding${components ? "" : " at normal speed"}.`
      }${pending}`;
    }
    if (monitors.length === 1) return `${monitors[0].name} is responding.`;
    if (unknown === 0 && monitors.length === 2)
      return "Both monitors are responding.";
    if (unknown === 0) return `All ${monitors.length} monitors are responding.`;
    return `${pluralize(up, "monitor")} responding.${pending}`;
  }
  const rest =
    up === 0
      ? ""
      : up === 1
        ? " The other monitor is responding."
        : ` The other ${up} monitors are responding.`;
  // One sentence per set of regions the monitors are down from.
  const groups = new Map<string, MonitorView[]>();
  for (const cp of down) {
    const key = (cp.downFrom ?? []).join(", ");
    groups.set(key, [...(groups.get(key) ?? []), cp]);
  }
  const sentences = [...groups].map(([, list]) => {
    const longest = Math.max(...list.map((cp) => now - (cp.since ?? now)));
    const from = list[0].downFrom ?? [];
    const where = from.length > 0 ? ` from ${joinNames(from)}` : "";
    return `${joinNames(list.map((cp) => cp.name))} ${list.length === 1 ? "has" : "have"} been down${where} for ${formatDuration(longest)}.`;
  });
  return `${sentences.join(" ")}${rest}`;
}

/** When checks have stopped arriving, the age of the oldest one. */
function stale(monitors: MonitorView[], now: number): string {
  const late = monitors.filter((cp) => cp.late && cp.lastCheckedAt !== null);
  if (late.length === 0) return "";
  const oldest = Math.min(...late.map((cp) => cp.lastCheckedAt ?? now));
  return `Last checked ${formatSpan(now - oldest)} ago.`;
}

function recent(monitors: MonitorView[]): string {
  // Only checks can fail; a page of components says nothing here.
  if (monitors.every((cp) => cp.type === "component")) return "";
  const failed = monitors.reduce(
    (sum, cp) => sum + (cp.last24h.total - cp.last24h.up),
    0,
  );
  const timeouts = monitors.reduce((sum, cp) => sum + cp.last24h.timeouts, 0);
  const summary = failureSummary(failed, timeouts);
  if (summary === null) return "No failed checks in the last 24 hours.";
  return `${summary[0].toUpperCase()}${summary.slice(1)} in the last 24 hours.`;
}

/** The sentences under the headline: what is wrong or right, the last day's failures, and how old the news is. */
export function headlineDetail(
  monitors: MonitorView[],
  incidents: IncidentView[],
  now: number,
): string {
  return [
    incidents.length > 0
      ? incidentDetail(incidents, monitors, now)
      : detail(monitors, now),
    recent(monitors),
    stale(monitors, now),
  ]
    .filter((part) => part !== "")
    .join(" ");
}

/** The headline's words for these monitors and incidents, as the page shows them. */
export function headlineFor(
  site: string,
  overall: Overall,
  monitors: MonitorView[],
  incidents: IncidentView[],
): string {
  return headline(
    site,
    overall,
    monitors.length,
    incidents.length === 0 &&
      monitors.some((m) => m.status === "slow") &&
      monitors
        .filter((m) => m.status === "slow")
        .every((m) => m.type === "component"),
    commonDownFrom(monitors),
  );
}

export function StatusHeadline({
  site,
  overall,
  monitors,
  now,
  incidents = [],
  description = null,
  as: Heading = "h1",
  updatedAt = null,
  tz = "UTC",
}: {
  site: string;
  overall: Overall;
  monitors: MonitorView[];
  now: number;
  /** Open incidents with an impact, worst first, that shape the headline. */
  incidents?: IncidentView[];
  /** The owner's one line about the page, under the detail. */
  description?: string | null;
  /** A page shown inside another is not one of its headings: "p". */
  as?: "h1" | "h2" | "p";
  /** When the page was drawn, said under the detail; null says nothing. */
  updatedAt?: number | null;
  /** The zone the time is written in before the visitor's browser takes over. */
  tz?: string;
}) {
  return (
    <header>
      {/* The dot sits on the first line's middle when the headline wraps. */}
      <Heading className="page-headline flex items-start gap-4 text-[2rem] leading-none font-semibold tracking-[-0.02em] sm:text-[2.75rem]">
        <span
          aria-hidden="true"
          className={`mt-[calc(0.5em-0.375rem)] block size-3 shrink-0 rounded-full bg-current sm:mt-[calc(0.5em-0.4375rem)] sm:size-3.5 ${DOT[overall]}`}
        />
        <span>{headlineFor(site, overall, monitors, incidents)}</span>
      </Heading>
      <p className="mt-5 max-w-[36rem] text-[15px] leading-relaxed sm:text-[17px]">
        {headlineDetail(monitors, incidents, now)}
      </p>
      {description && (
        <p className="text-muted mt-3 max-w-[36rem] text-[15px] leading-relaxed">
          {description}
        </p>
      )}
      {updatedAt !== null && (
        <p className="text-muted mt-3 text-[13.5px]">
          Updated <LocalTime ts={updatedAt} style="clock" fallback={tz} />
        </p>
      )}
    </header>
  );
}
