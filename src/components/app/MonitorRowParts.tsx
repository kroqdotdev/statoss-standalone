import type { ReactNode } from "react";
import { MiniStrip } from "@/components/app/MiniStrip";
import { LocalTime } from "@/components/LocalTime";
import type { MonitorView } from "@/components/status/MonitorSection";
import {
  formatCount,
  formatDuration,
  formatPercent,
  formatSpan,
} from "@/lib/format";
import { LATENCY_TYPES, TYPE_LABELS } from "@/lib/monitor-types";
import { shownState, type Stated } from "@/lib/stated";

/**
 * A monitor's row as a status page's Overview draws it: the words and dot
 * at its right, the line under its name, and the readouts across. Shared
 * by the Overview and a project's Monitors, so the two say the same.
 */

const STATED_WORDS = {
  degraded: "Degraded",
  partial: "Partial outage",
  major: "Major outage",
} as const;

/**
 * Where a monitor sorts on a page's lists: what is failing first (down,
 * then slow or an outage the page states), then the rest, and the
 * paused monitors last.
 */
export function monitorRank(
  m: MonitorView,
  stated: Stated | undefined,
  now: number,
  paused: boolean,
): number {
  if (paused) return 3;
  if (m.status === "down") return 0;
  if (m.status === "slow") return 1;
  return rowWords(m, stated, now, paused).trouble ? 1 : 2;
}

/** What a row says at its right and what colour its dot is. */
export function rowWords(
  m: MonitorView,
  stated: Stated | undefined,
  now: number,
  paused: boolean,
): { words: ReactNode; tone: string; dot: string; trouble: boolean } {
  // Not checked, so nothing it last read is said as if it still holds.
  if (paused)
    return {
      words: "Paused by the limits",
      tone: "text-muted",
      dot: "bg-transparent ring-1 ring-inset ring-faint",
      trouble: false,
    };
  const shown = shownState(m.status, stated);
  if (shown === "stated" && stated?.impact)
    return {
      words: `${STATED_WORDS[stated.impact]} ${formatDuration(now - (stated.since ?? now))}`,
      tone:
        stated.impact === "degraded"
          ? "text-slow font-medium"
          : "text-fail font-medium",
      dot: stated.impact === "degraded" ? "bg-slow" : "bg-fail",
      trouble: true,
    };
  if (shown === "maintenance" && stated?.maintenanceUntil)
    return {
      words: (
        <>
          Maintenance until{" "}
          <LocalTime ts={stated.maintenanceUntil} style="when" now={now} />
        </>
      ),
      tone: "text-muted",
      dot: "bg-transparent ring-2 ring-inset ring-slow",
      trouble: false,
    };
  if (m.vendor?.problem)
    return {
      words: "No status from the vendor",
      tone: "text-muted",
      dot: "bg-rule-strong",
      trouble: false,
    };
  if (m.status === "unknown" || m.since === null)
    return {
      words: m.type === "component" ? "Operational" : "Waiting",
      tone: "text-muted",
      dot: m.type === "component" ? "bg-up" : "bg-rule-strong",
      trouble: false,
    };
  const since = formatDuration(now - m.since);
  if (m.status === "down") {
    const from =
      m.downFrom && m.downFrom.length > 0
        ? ` from ${m.downFrom.join(" and ")}`
        : "";
    return {
      words: `Down${from} ${since}`,
      tone: "text-fail font-medium",
      dot: "bg-fail ring-fail-tint ring-[3px]",
      trouble: true,
    };
  }
  if (m.status === "slow")
    return {
      words: `${m.type === "component" ? "Degraded" : "Slow"} ${since}`,
      tone: m.vendor ? "text-timeout-ink font-medium" : "text-slow font-medium",
      dot: m.vendor ? "bg-timeout" : "bg-slow",
      trouble: true,
    };
  if (m.late && m.lastCheckedAt !== null)
    return {
      words: `No check for ${formatSpan(now - m.lastCheckedAt)}`,
      tone: "text-muted",
      dot: "bg-up",
      trouble: false,
    };
  return {
    words: `${m.type === "component" ? "Operational" : "Up"} ${since}`,
    tone: "text-muted",
    dot: "bg-up",
    trouble: false,
  };
}

/** "HTTP, Payments", "Component, follows Stripe", "Heartbeat". */
export function rowMeta(m: MonitorView): string {
  if (m.vendor) return `Component, follows ${m.vendor.name}`;
  const parts = [TYPE_LABELS[m.type]];
  if (m.group) parts.push(m.group);
  else if (m.type === "component") parts.push("set by hand");
  return parts.join(", ");
}

const NUM =
  "font-display text-[17px] leading-none font-medium tabular-nums whitespace-nowrap";
const dash = <span className="text-muted">&ndash;</span>;

/**
 * The readout cells between a row's name and its menu: the strip, the
 * share passed and the median where the sheet has room, and the state
 * from 640px (under the name below that). Cells of a `sheet-table` row in
 * an `@container` sheet, under the head the Overview draws.
 */
export function MonitorCells({
  m,
  state,
}: {
  m: MonitorView;
  state: { words: ReactNode; tone: string };
}) {
  const timed = LATENCY_TYPES.has(m.type);
  const history = m.buckets.some((b) => b.total > 0);
  const pct =
    m.type === "component" ? "" : formatPercent(m.summary.up, m.summary.total);
  return (
    <>
      <td className="hidden !px-3 @3xl:table-cell">
        {/* A set width: the name's cell takes the rest, and a strip has none of its own. */}
        <div className="w-[10rem] xl:w-[17.5rem]">
          {history && m.type !== "component" && !m.vendor && (
            <MiniStrip buckets={m.buckets} className="h-[22px]" widthPx={280} />
          )}
        </div>
      </td>
      <td className={`${NUM} !px-3 text-right`}>{pct || dash}</td>
      <td className={`${NUM} hidden !px-3 text-right @3xl:table-cell`}>
        {timed && m.summary.latencyMs !== null
          ? `${formatCount(m.summary.latencyMs)} ms`
          : dash}
      </td>
      <td
        className={`hidden !px-3 text-right text-[13.5px] whitespace-nowrap sm:table-cell ${state.tone}`}
      >
        {state.words}
      </td>
    </>
  );
}
