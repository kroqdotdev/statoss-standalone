"use client";

import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import {
  firstWithData,
  LINE_DASHES,
  linePath,
  mergeBuckets,
  mergeCounts,
  mergeFactorFor,
  mergeLine,
  unpackBuckets,
  type PackedBuckets,
} from "@/lib/buckets";
import {
  failureSummary,
  formatCount,
  formatUtcClock,
  formatUtcDateTime,
  formatUtcDay,
  formatUtcWeekdayClock,
  pluralize,
} from "@/lib/format";
import type { DeployMarker } from "@/lib/deploys";
import { useViewerZone } from "@/lib/viewer-zone";
import type { LabelledLine } from "@/lib/locations";
import type { Bucket, WindowSummary } from "@/lib/queries";
import { RANGES, type RangeKey } from "@/lib/ranges";
import { STRIP_H, stripLayers, type StripLayers } from "@/lib/strip-shapes";
import { CheckDrawer } from "./CheckDrawer";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];
const H = STRIP_H;
/** Each layer's colour, in drawing order. */
const LAYER_FILLS: Array<[keyof StripLayers, string]> = [
  ["maintenance", "var(--rule-strong)"],
  ["bars", "var(--up-soft)"],
  ["slowBars", "var(--slow-soft)"],
  ["caps", "var(--up)"],
  ["slowCaps", "var(--slow)"],
  ["timeouts", "var(--timeout)"],
  ["fails", "var(--fail)"],
];

/** One region's runs under a strip, bucket by bucket, as the bars have them. */
export interface StripLane {
  name: string;
  /** The name where the label column is narrow. */
  short: string;
  up: number[];
  down: number[];
  /** Of the failed runs, those while the region was down. */
  outage: number[];
}

/** A lane's bar, the row it sits in (room for its label), in pixels. */
const LANE_H = 6;
const LANE_ROW = 13;

/** "Europe passed. North America down, 2 of 3 failed", for a readout. */
export function laneWords(
  lanes: Array<{ name: string; up: number; down: number; outage?: number }>,
): string {
  return lanes
    .filter((l) => l.up + l.down > 0)
    .map((l) =>
      l.down === 0
        ? `${l.name} passed`
        : `${l.name}${(l.outage ?? 0) > 0 ? " down," : ""} ${formatCount(l.down)} of ${formatCount(l.up + l.down)} failed`,
    )
    .join(" \u00b7 ");
}

/** An incident a strip names on the bars it touched. */
export interface StripIncident {
  id: string;
  title: string;
  from: number;
  /** When it ended, or null while it is open. */
  to: number | null;
  /** Its own page. */
  href: string;
  /** The state it gave this monitor's row, when it named it. */
  impact?: "none" | "degraded" | "partial" | "major";
}

/**
 * A component's bars with the incidents that named it laid over: a spell
 * an incident called an outage draws as down, degraded as degraded,
 * whatever state was set by hand.
 */
export function withIncidentStates(
  buckets: Bucket[],
  bucketMs: number,
  incidents: StripIncident[],
  now: number,
): Bucket[] {
  const stated = incidents.filter(
    (i) => i.impact !== undefined && i.impact !== "none",
  );
  if (stated.length === 0) return buckets;
  return buckets.map((b) => {
    if (b.ts > now) return b;
    const over = incidentsIn(stated, b.ts, b.ts + bucketMs, now);
    if (over.length === 0) return b;
    const down = over.some(
      (i) => i.impact === "partial" || i.impact === "major",
    );
    if (down) return { ...b, total: 1, up: 0, slow: 0 };
    if (b.total > 0 && b.up === 0) return b;
    return { ...b, total: 1, up: 1, slow: 1 };
  });
}

/** The incidents that touched a span of time. */
export function incidentsIn(
  incidents: StripIncident[],
  from: number,
  to: number,
  now: number,
): StripIncident[] {
  return incidents.filter((i) => i.from < to && (i.to ?? now) > from);
}

/** ". Incident: Checkout is down", or ". Incidents: A, B and 2 more". */
function incidentWords(incidents: StripIncident[]): string {
  if (incidents.length === 0) return "";
  const names = incidents.slice(0, 2).map((i) => i.title);
  const more = incidents.length - names.length;
  return `. Incident${incidents.length === 1 ? "" : "s"}: ${names.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/**
 * A component's state in a bucket, in words: the worst of it, also when
 * the width merged several of its hours or days into one bar.
 */
export function stateWords(b: Bucket): string {
  if (b.total === 0) return "no record";
  if (b.up < b.total) return "down";
  if (b.slow > 0) return "degraded";
  return "operational";
}

interface Props {
  /** Packed by the server for the trip here (packBuckets), or as they are. */
  buckets: Bucket[] | PackedBuckets;
  range: RangeKey;
  summary: WindowSummary;
  /** The monitor name, for assistive technology. */
  name: string;
  /** "Today" and "Yesterday" in the history label are relative to this. */
  now?: number;
  /** Draws the slow line and colours buckets over it. */
  slowThresholdMs?: number | null;
  /** The zone labels are shown in. */
  tz?: string;
  /** Deploys to mark on the strip. */
  markers?: DeployMarker[];
  /** Response times per check location, drawn as lines over the bars. */
  lines?: LabelledLine[];
  /** Every location on the page, so a location has the same stroke on every strip. */
  lineOrder?: string[];
  /** A lane per region under the bars: where its checks got through, and where not. */
  lanes?: StripLane[];
  /** The regions the bars' response times come from, by name. */
  speedFrom?: string[];
  /**
   * Whether the checks carry a response time worth a bar's height. A
   * heartbeat, a certificate or a domain gets a short strip of pass and
   * fail marks instead of an empty box.
   */
  timed?: boolean;
  /**
   * Where the checks behind a bar can be fetched, and for which monitor.
   * With it, a click or Enter on a bar opens them in a drawer.
   */
  detail?: { url: string; monitorId: string } | null;
  /** Incidents in the range that touched this monitor, named on its bars. */
  incidents?: StripIncident[];
  /**
   * The bars are a component's states, not checks: a bar is operational,
   * degraded or down, and the words say so.
   */
  states?: boolean;
}

function bucketLabel(
  ts: number,
  bucketMs: number,
  range: RangeKey,
  tz: string,
): string {
  // Daily buckets are UTC days, so they are named as such: shifting the
  // label into the zone would name the day before west of Greenwich.
  if (range === "30d" || range === "90d" || range === "1y") {
    // Merged buckets span several days: a phone's 90 days, any year.
    const days = Math.round(bucketMs / DAY_MS);
    return days <= 1
      ? `${formatUtcDay(ts)} (UTC)`
      : `${formatUtcDay(ts)} to ${formatUtcDay(ts + bucketMs - DAY_MS)} (UTC)`;
  }
  const end = formatUtcClock(ts + bucketMs, tz);
  return range === "7d"
    ? `${formatUtcWeekdayClock(ts, tz)} to ${end}`
    : `${formatUtcClock(ts, tz)} to ${end}`;
}

function describeBucket(
  b: Bucket,
  bucketMs: number,
  range: RangeKey,
  tz: string,
  deploys: DeployMarker[] = [],
  /** What each location read in this bucket. */
  readings: Array<{ label: string; ms: number }> = [],
): { text: string; places: string } {
  const when = bucketLabel(b.ts, bucketMs, range, tz);
  // One name and a count: a day of deploys would otherwise run to a
  // paragraph. The biggest release, as on the marker; the drawer lists all.
  const deployed =
    deploys.length === 0
      ? ""
      : `, deployed ${thinMarkers(deploys, Number.POSITIVE_INFINITY)[0].version}${
          deploys.length > 1 ? ` +${deploys.length - 1}` : ""
        }`;
  if (b.total === 0 && b.maintenance === 0)
    return { text: `${when}: no checks${deployed}`, places: "" };
  if (b.total === 0)
    return {
      text: `${when}: ${pluralize(b.maintenance, "check")} during maintenance, not counted${deployed}`,
      places: "",
    };
  const parts = [pluralize(b.total, "check")];
  if (b.latencyMs !== null) parts.push(`median ${formatCount(b.latencyMs)} ms`);
  const failed = failureSummary(b.total - b.up, b.timeouts);
  parts.push(failed ?? "all passed");
  if (b.slow > 0) parts.push(`${formatCount(b.slow)} slow`);
  if (b.maintenance > 0)
    parts.push(`${formatCount(b.maintenance)} during maintenance`);
  // Set apart from the counts: a place may carry a comma of its own.
  const places =
    readings.length === 0
      ? ""
      : `. ${readings.map((r) => `${r.label} ${formatCount(r.ms)} ms`).join(" \u00b7 ")}`;
  return { text: `${when}: ${parts.join(", ")}${deployed}`, places };
}

function describeWindow(s: WindowSummary, from = ""): string {
  if (s.total === 0 && s.maintenance === 0)
    return "No checks in this window yet";
  if (s.total === 0)
    return `${pluralize(s.maintenance, "check")} during maintenance, not counted`;
  const parts = [pluralize(s.total, "check")];
  if (s.latencyMs !== null)
    parts.push(`median ${formatCount(s.latencyMs)} ms${from}`);
  const failed = failureSummary(s.total - s.up, s.timeouts);
  parts.push(failed ?? "all passed");
  if (s.slow > 0) parts.push(`${formatCount(s.slow)} slow`);
  if (s.maintenance > 0)
    parts.push(`${formatCount(s.maintenance)} during maintenance`);
  return parts.join(", ");
}

/**
 * Where the axis labels go, as a share of the strip's width, and what they
 * say. Placed by time, not by bucket: merged buckets start wherever the
 * width put them, so a mark that had to fall on a bucket's own timestamp
 * came and went with the window size and the minute of render.
 */
export function axisTicks(
  buckets: Bucket[],
  bucketMs: number,
  range: RangeKey,
  tz: string,
): Array<{ at: number; label: string }> {
  if (buckets.length === 0) return [];
  const start = buckets[0].ts;
  const span = buckets.length * bucketMs;
  const ticks: Array<{ at: number; label: string }> = [];
  if (range === "24h" || range === "7d") {
    // Every 6 hours, or every UTC midnight: buckets align to UTC, so these
    // fall on whole hours in any zone a whole number of hours from UTC.
    const step = range === "24h" ? 6 * HOUR_MS : DAY_MS;
    for (let t = Math.ceil(start / step) * step; t < start + span; t += step)
      ticks.push({
        at: (t - start) / span,
        label:
          range === "24h"
            ? formatUtcClock(t, tz)
            : formatUtcWeekdayClock(t, tz).slice(0, 3),
      });
  } else if (range === "30d") {
    // Each UTC Monday, named by its day: the bars are UTC days.
    for (
      let t = Math.ceil(start / DAY_MS) * DAY_MS;
      t < start + span;
      t += DAY_MS
    )
      if (new Date(t).getUTCDay() === 1)
        ticks.push({ at: (t - start) / span, label: formatUtcDay(t) });
  } else {
    // The first of each month.
    const d = new Date(start);
    d.setUTCDate(1);
    d.setUTCHours(0, 0, 0, 0);
    if (d.getTime() < start) d.setUTCMonth(d.getUTCMonth() + 1);
    for (; d.getTime() < start + span; d.setUTCMonth(d.getUTCMonth() + 1))
      ticks.push({
        at: (d.getTime() - start) / span,
        label:
          range === "1y" && d.getUTCMonth() === 0
            ? String(d.getUTCFullYear())
            : MONTHS[d.getUTCMonth()],
      });
  }
  // A label near the right edge would overflow the strip, and labels too
  // close together would overlap.
  const spaced: typeof ticks = [];
  for (const t of ticks) {
    const last = spaced[spaced.length - 1];
    if (last && t.at - last.at < 0.06) continue;
    spaced.push(t);
  }
  return spaced.filter((t) => t.at < 0.93);
}

/**
 * How much a release changed, from a version like "v1.2.0" or "1.2.0
 * Named": a major release (x.0.0) 3, a minor one (x.y.0) 2, anything else
 * 1, and 0 for a version that is not numbered that way.
 */
export function releaseRank(version: string): number {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?![\d.])/.exec(version.trim());
  if (!m) return 0;
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (patch === 0 && minor === 0) return 3;
  if (patch === 0) return 2;
  return 1;
}

/**
 * The deploys a strip draws a line for: of those that went out within
 * `gapMs` of the first of a run, one, the biggest release and among equals
 * the latest. A burst of patches does not draw a comb; hovering a bar
 * names the biggest and counts the rest; its drawer lists them all.
 */
export function thinMarkers<T extends { ts: number; version: string }>(
  markers: T[],
  gapMs: number,
): T[] {
  const out: T[] = [];
  let run: T[] = [];
  const keep = () => {
    if (run.length === 0) return;
    out.push(
      run.reduce((best, m) => {
        const a = releaseRank(m.version);
        const b = releaseRank(best.version);
        return a > b || (a === b && m.ts >= best.ts) ? m : best;
      }),
    );
    run = [];
  };
  for (const m of [...markers].sort((a, b) => a.ts - b.ts)) {
    if (run.length > 0 && m.ts - run[0].ts > gapMs) keep();
    run.push(m);
  }
  keep();
  return out;
}

/** Deploys closer than this share of the window are drawn as one. */
const DEPLOY_RUN_SHARE = 0.03;

/** A deploy tag's width at 11px, estimated from its label. */
function tagPx(label: string): number {
  return label.length * 6.5 + 10;
}

/**
 * The deploy tags to draw: a tag sits right of its marker, or left of it
 * near the right edge, and tags that would touch share one, so a flipped
 * tag never lands on the one before it. Widths are estimated from the
 * label at 11px.
 */
export function tagRuns(
  placed: Array<{ id: string; ts: number; version: string; left: number }>,
  widthPx: number,
): Array<{ key: string; left: number; label: string; flip: boolean }> {
  type Run = { ids: string[]; left: number; versions: string[] };
  const span = (r: Run) => {
    const w = tagPx(joinVersions(r.versions));
    const x = r.left * widthPx;
    const flip = x + w > widthPx;
    return { from: flip ? x - w : x, to: flip ? x : x + w, flip };
  };
  const touches = (a: Run, b: Run) => span(b).from < span(a).to + 6;
  const runs: Run[] = [];
  for (const m of [...placed].sort((a, b) => a.left - b.left)) {
    const run = { ids: [m.id], left: m.left, versions: [m.version] };
    const last = runs[runs.length - 1];
    if (last && touches(last, run)) {
      last.ids.push(m.id);
      last.versions.push(m.version);
    } else runs.push(run);
    // A run that grew or flipped can reach back into the one before it.
    while (
      runs.length > 1 &&
      touches(runs[runs.length - 2], runs[runs.length - 1])
    ) {
      const gone = runs.pop() as Run;
      const into = runs[runs.length - 1];
      into.ids.push(...gone.ids);
      into.versions.push(...gone.versions);
    }
  }
  return runs.map((r) => ({
    key: r.ids.join("+"),
    left: r.left,
    label: joinVersions(r.versions),
    flip: span(r).flip,
  }));
}

function joinVersions(versions: string[]): string {
  if (versions.length <= 2) return versions.join(", ");
  return `${versions[0]} +${versions.length - 1}`;
}

/**
 * The share of a bucket's runs that failed, without the region going down,
 * up to which a lane cell takes each shade: one failed run in a day of
 * one-minute checks is under the first.
 */
export const LANE_SHADE_SHARES = [0.003, 0.01, 0.03];
/** How much amber each shade mixes into the passed cell's green. */
const LANE_SHADE_AMBER = [30, 55, 80, 100];
/** A lane cell: no checks, all passed, a shade of failed runs, or down. */
export type LaneCell = "none" | "up" | "down" | 0 | 1 | 2 | 3;

/**
 * What a lane cell shows: red while the region was down in it, otherwise
 * a shade from green to amber by the share of its runs that failed, so a
 * failed run in a day of passes reads as almost green.
 */
export function laneCell(up: number, down: number, outage: number): LaneCell {
  if (outage > 0) return "down";
  if (down === 0) return up > 0 ? "up" : "none";
  const share = down / (up + down);
  const shade = LANE_SHADE_SHARES.findIndex((limit) => share <= limit);
  return (shade === -1 ? 3 : shade) as LaneCell;
}

/** The cells of a lane in one state. */
function lanePath(
  lane: { up: number[]; down: number[]; outage: number[] },
  state: LaneCell,
): string {
  let d = "";
  for (let i = 0; i < lane.up.length; i++)
    if (laneCell(lane.up[i], lane.down[i], lane.outage[i] ?? 0) === state)
      d += `M${i + 0.1} 0h0.8v1h-0.8z`;
  return d;
}

/** Watches the strip's width so bars are never thinner than the screen can draw. */
function useWidth<T extends HTMLElement>(): [
  React.RefObject<T | null>,
  number,
] {
  const ref = useRef<T | null>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => setWidth(el.getBoundingClientRect().width);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

export function CheckStrip({
  buckets: sent,
  range,
  summary,
  name,
  now,
  slowThresholdMs = null,
  tz = "UTC",
  markers = [],
  lines = [],
  lineOrder = [],
  lanes = [],
  speedFrom = [],
  detail = null,
  timed = true,
  incidents = [],
  states = false,
}: Props) {
  const height = timed ? 72 : 28;
  // The visitor's own zone once the browser runs; `tz` until then.
  const zone = useViewerZone(tz);
  const [active, setActive] = useState<number | null>(null);
  // The bar whose checks are open in the drawer, by its span.
  const [opened, setOpened] = useState<{ from: number; to: number } | null>(
    null,
  );
  const readoutId = useId();
  const [stripRef, width] = useWidth<HTMLDivElement>();
  const unpacked = useMemo(() => unpackBuckets(sent), [sent]);
  // A component's own states, with the incidents that named it on top.
  const raw = useMemo(
    () =>
      states
        ? withIncidentStates(
            unpacked,
            RANGES[range].bucketMs,
            incidents,
            now ?? Number.POSITIVE_INFINITY,
          )
        : unpacked,
    [unpacked, states, range, incidents, now],
  );
  const factor = mergeFactorFor(raw.length, width || 900);
  const buckets = mergeBuckets(raw, factor);
  const bucketMs = RANGES[range].bucketMs * factor;
  const n = buckets.length;
  const merged = lines.map((line) => ({
    label: line.label,
    values: mergeLine(line, factor),
  }));
  const laneRows = lanes.map((lane) => ({
    ...lane,
    up: mergeCounts(lane.up, factor),
    down: mergeCounts(lane.down, factor),
    outage: mergeCounts(lane.outage ?? [], factor),
  }));
  // "median 121 ms from Aarhus", when the regions' own times are elsewhere.
  const fromWords =
    laneRows.length > 0 && speedFrom.length > 0
      ? ` from ${speedFrom.join(" and ")}`
      : "";
  // The window's 95th percentile tops the scale, so it holds still from
  // one minute to the next; a bar or a location's line above it lifts it.
  const p95 = summary.latencyP95 ?? null;
  const scaleMax = Math.max(
    p95 ?? 0,
    ...buckets.map((b) => b.latencyMs ?? 0),
    ...merged.flatMap((line) => line.values.map((v) => v ?? 0)),
    1,
  );
  const ticks = axisTicks(buckets, bucketMs, range, zone);
  // With location lines drawn, the caps would read as a fourth line.
  const layers = stripLayers(
    buckets,
    scaleMax,
    slowThresholdMs,
    merged.length === 0,
  );
  // The slow line sits where the threshold falls on the latency scale.
  const thresholdTop =
    slowThresholdMs !== null && slowThresholdMs < scaleMax
      ? (1 - slowThresholdMs / scaleMax) * 100
      : null;
  // History that starts inside the window is shaded, so an empty left half
  // reads as "not yet checked" rather than "nothing happened".
  const first = firstWithData(buckets);
  const historyStart = first > 0 && first / n > 0.05 ? first : null;
  const beganWord = states ? "Recorded from" : "Checks began";
  const historyLabel =
    historyStart !== null
      ? now !== undefined
        ? `${beganWord} ${formatUtcDateTime(buckets[historyStart].ts, now, zone)}`
        : `${beganWord} ${formatUtcClock(buckets[historyStart].ts, zone)}`
      : null;

  const onPointer = (e: PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const i = Math.floor(((e.clientX - rect.left) / rect.width) * n);
    setActive(Math.min(n - 1, Math.max(0, i)));
  };

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : null;
    if (step !== null) {
      e.preventDefault();
      setActive((cur) => Math.min(n - 1, Math.max(0, (cur ?? n - 1) + step)));
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      setActive(e.key === "Home" ? 0 : n - 1);
    } else if (e.key === "Escape") {
      setActive(null);
    } else if ((e.key === "Enter" || e.key === " ") && detail !== null) {
      e.preventDefault();
      openBar(active ?? n - 1);
    }
  };

  const openBar = (i: number) => {
    const b = buckets[i];
    if (!b || (b.total === 0 && b.maintenance === 0)) return;
    setOpened({ from: b.ts, to: b.ts + bucketMs });
  };

  // Where each deploy falls on the strip, as a share of its width.
  const windowStart = buckets[0]?.ts ?? 0;
  const windowMs = n * bucketMs;
  const placed = markers
    .filter((m) => m.ts >= windowStart && m.ts < windowStart + windowMs)
    .map((m) => ({ ...m, left: (m.ts - windowStart) / windowMs }));
  const drawnWidth = width || 900;
  // On a phone the tags would crowd each other out: the header counts them instead.
  const compact = width > 0 && width < 480;
  // One line for a run of deploys close together: about 45 minutes on the
  // day, five hours on the week, three days on 90 days, eleven on the year.
  const drawn = thinMarkers(placed, windowMs * DEPLOY_RUN_SHARE);
  const tags = compact ? [] : tagRuns(drawn, drawnWidth);
  // "Checks began" sits inside the shading when it fits there, where no tag
  // or bar can be; otherwise just after it at the top, unless a tag is there.
  const began = (() => {
    if (historyLabel === null || historyStart === null) return null;
    const labelPx = historyLabel.length * 6 + 12;
    const startPx = (historyStart / n) * drawnWidth;
    if (startPx >= labelPx) return { inside: true, left: historyStart / n };
    const from = startPx + 4;
    const to = from + labelPx;
    const hit = tags.some((t) => {
      const x = t.left * drawnWidth;
      const w = tagPx(t.label);
      return t.flip ? x - w < to && x > from : x < to && x + w > from;
    });
    return hit || to > drawnWidth
      ? null
      : { inside: false, left: historyStart / n };
  })();
  const activeBucket = active === null ? null : buckets[active];
  // An open incident runs to the end of the strip.
  const clockNow = now ?? Number.POSITIVE_INFINITY;
  // A component's window in words: the worst it was, from its bars.
  const windowWords = states
    ? buckets.some((b) => b.total > 0 && b.up < b.total)
      ? "Down at times in this window"
      : buckets.some((b) => b.slow > 0)
        ? "Degraded at times in this window"
        : "Operational throughout this window"
    : describeWindow(summary, fromWords);
  const readout =
    activeBucket === null
      ? { text: windowWords, places: "" }
      : states
        ? {
            text: `${bucketLabel(activeBucket.ts, bucketMs, range, zone)}: ${stateWords(activeBucket)}${incidentWords(
              incidentsIn(
                incidents,
                activeBucket.ts,
                activeBucket.ts + bucketMs,
                clockNow,
              ),
            )}`,
            places: "",
          }
        : (() => {
            const r = describeBucket(
              activeBucket,
              bucketMs,
              range,
              zone,
              placed.filter(
                (m) =>
                  m.ts >= activeBucket.ts && m.ts < activeBucket.ts + bucketMs,
              ),
              merged.flatMap((line) => {
                const ms = active === null ? null : line.values[active];
                return ms == null ? [] : [{ label: line.label, ms }];
              }),
            );
            const regionWords =
              active === null
                ? ""
                : laneWords(
                    laneRows.map((l) => ({
                      name: l.name,
                      up: l.up[active] ?? 0,
                      down: l.down[active] ?? 0,
                      outage: l.outage[active] ?? 0,
                    })),
                  );
            return {
              text: `${r.text}${incidentWords(
                incidentsIn(
                  incidents,
                  activeBucket.ts,
                  activeBucket.ts + bucketMs,
                  clockNow,
                ),
              )}`,
              places: regionWords ? `. ${regionWords}` : r.places,
            };
          })();

  return (
    <div>
      {/* Two lines whatever the readout says, so a hover never moves the
          strip: longer words are cut, and screen readers still get them
          whole. On a phone the per-location figures are left out; the
          drawer has them. */}
      <div className="mb-2 flex h-[2lh] items-baseline justify-between gap-4 text-[13px] leading-snug">
        <p
          id={readoutId}
          aria-live="polite"
          className={`line-clamp-2 min-w-0 ${activeBucket === null ? "text-muted" : "text-ink"}`}
        >
          {readout.text}
          {readout.places && (
            <span className="max-sm:hidden">{readout.places}</span>
          )}
        </p>
        {compact && placed.length > 0 && (
          <p className="text-muted shrink-0">
            {pluralize(placed.length, "deploy")}
          </p>
        )}
        {summary.latencyMs !== null && p95 !== null && (
          <p className="text-muted shrink-0">95% under {formatCount(p95)} ms</p>
        )}
      </div>

      <div
        className={
          laneRows.length > 0
            ? "grid grid-cols-[4.25rem_minmax(0,1fr)] gap-x-2.5 sm:grid-cols-[6rem_minmax(0,1fr)]"
            : undefined
        }
      >
        {laneRows.length > 0 && (
          <div
            aria-hidden="true"
            className="text-muted text-[10.5px] leading-none"
            style={{ paddingTop: height + 3 }}
          >
            {laneRows.map((lane) => (
              <div
                key={lane.name}
                className="flex items-center truncate"
                style={{ height: LANE_ROW }}
              >
                <span className="sm:hidden">{lane.short}</span>
                <span className="max-sm:hidden">{lane.name}</span>
              </div>
            ))}
          </div>
        )}
        <div
          ref={stripRef}
          role="img"
          aria-label={`${states ? "States of" : "Checks for"} ${name}, ${RANGES[range].phrase}: ${windowWords}. Use the arrow keys to read one bucket at a time${detail !== null ? ", Enter to open its checks" : ""}.`}
          aria-describedby={readoutId}
          tabIndex={0}
          className={`relative overflow-x-clip rounded-[2px] select-none ${detail !== null ? "cursor-pointer" : ""}`}
          onPointerMove={onPointer}
          onPointerDown={onPointer}
          onClick={(e) => {
            if (detail === null) return;
            const rect = e.currentTarget.getBoundingClientRect();
            const i = Math.floor(((e.clientX - rect.left) / rect.width) * n);
            openBar(Math.min(n - 1, Math.max(0, i)));
          }}
          onPointerLeave={() => setActive(null)}
          onBlur={() => setActive(null)}
          onKeyDown={onKey}
        >
          <svg
            viewBox={`0 0 ${n} ${H}`}
            preserveAspectRatio="none"
            className="block w-full"
            style={{ height }}
            aria-hidden="true"
          >
            {historyStart !== null && (
              <rect
                x={0}
                width={historyStart}
                y={0}
                height={H}
                fill="var(--none)"
                opacity={0.6}
              />
            )}
            {/* One path per colour, in the order a bucket's own shapes
              stack: bar, its top edge, then the failure mark over both. */}
            {LAYER_FILLS.map(([layer, fill]) =>
              layers[layer] ? (
                <path key={layer} d={layers[layer]} fill={fill} />
              ) : null,
            )}
            {merged.map((line) => {
              const order = lineOrder.indexOf(line.label);
              return (
                <path
                  key={line.label}
                  d={linePath(line.values, scaleMax, H)}
                  fill="none"
                  stroke="var(--ink)"
                  strokeWidth={1.25}
                  strokeOpacity={0.7}
                  strokeLinejoin="round"
                  strokeDasharray={
                    LINE_DASHES[(order < 0 ? 0 : order) % LINE_DASHES.length]
                  }
                  vectorEffect="non-scaling-stroke"
                />
              );
            })}
            {active !== null && (
              <>
                <rect
                  x={active}
                  width={1}
                  y={0}
                  height={H}
                  fill="var(--hover)"
                />
                <rect
                  x={active}
                  width={1}
                  y={0}
                  height={1.5}
                  fill="var(--ink)"
                />
              </>
            )}
          </svg>
          {laneRows.length > 0 && (
            <div aria-hidden="true" style={{ paddingTop: 3 }}>
              {laneRows.map((lane) => (
                <svg
                  key={lane.name}
                  viewBox={`0 0 ${n} 1`}
                  preserveAspectRatio="none"
                  className="block w-full"
                  style={{
                    height: LANE_H,
                    marginTop: (LANE_ROW - LANE_H) / 2,
                    marginBottom: (LANE_ROW - LANE_H) / 2,
                  }}
                >
                  <path d={lanePath(lane, "none")} fill="var(--none)" />
                  <path
                    d={lanePath(lane, "up")}
                    fill="var(--up)"
                    opacity={0.45}
                  />
                  {LANE_SHADE_AMBER.map((amber, shade) => (
                    <path
                      key={shade}
                      d={lanePath(lane, shade as LaneCell)}
                      fill="var(--timeout)"
                      style={{
                        fill: `color-mix(in oklch, var(--timeout) ${amber}%, color-mix(in srgb, var(--up) 45%, var(--bg)))`,
                      }}
                    />
                  ))}
                  <path d={lanePath(lane, "down")} fill="var(--fail)" />
                  {active !== null && (
                    <rect
                      x={active}
                      width={1}
                      y={0}
                      height={1}
                      fill="var(--ink)"
                      opacity={0.25}
                    />
                  )}
                </svg>
              ))}
            </div>
          )}
          {thresholdTop !== null && slowThresholdMs !== null && (
            <div
              aria-hidden="true"
              className="border-slow pointer-events-none absolute right-0 left-0 border-t border-dashed opacity-70"
              style={{ top: `${(thresholdTop / 100) * height}px` }}
            >
              {/* Above the deploy lines, so one crossing here does not strike it through. */}
              <span className="bg-bg text-slow absolute -top-[7px] right-0 z-10 pl-1 text-[10.5px] leading-[14px]">
                {formatCount(slowThresholdMs)} ms
              </span>
            </div>
          )}
          {drawn.map((m) => (
            <div
              key={m.id}
              aria-hidden="true"
              className="pointer-events-none absolute top-0"
              style={{ left: `${m.left * 100}%`, height }}
            >
              <div className="border-ink h-full border-l border-dashed opacity-60" />
            </div>
          ))}
          {tags.map((t) => (
            <span
              key={t.key}
              aria-hidden="true"
              className={`bg-bg-raised text-ink pointer-events-none absolute top-0 rounded px-1 text-[11px] leading-[14px] whitespace-nowrap ${t.flip ? "-translate-x-full" : ""}`}
              style={{
                left: `calc(${t.left * 100}% ${t.flip ? "- 0.25rem" : "+ 0.25rem"})`,
              }}
            >
              {t.label}
            </span>
          ))}
          {historyLabel && began && (
            <span
              className="text-muted pointer-events-none absolute text-[11px] leading-none whitespace-nowrap"
              style={
                began.inside
                  ? {
                      top: height - 16,
                      left: `${began.left * 100}%`,
                      transform: "translateX(-100%)",
                      paddingRight: "0.4rem",
                    }
                  : { top: 4, left: `calc(${began.left * 100}% + 0.3rem)` }
              }
            >
              {historyLabel}
            </span>
          )}
          <div className="bg-rule-strong h-px w-full" />
          <div className="text-muted relative h-5 text-[11px] leading-none">
            {ticks.map((t) => (
              <span
                key={t.at}
                className="border-rule-strong absolute top-0 border-l pt-1.5 pl-1"
                style={{ left: `${t.at * 100}%` }}
              >
                {t.label}
              </span>
            ))}
          </div>
        </div>
      </div>
      {opened !== null && detail !== null && (
        <CheckDrawer
          url={detail.url}
          monitorId={detail.monitorId}
          name={name}
          when={bucketLabel(opened.from, opened.to - opened.from, range, zone)}
          from={opened.from}
          to={opened.to}
          tz={zone}
          deploys={markers.filter(
            (m) => m.ts >= opened.from && m.ts < opened.to,
          )}
          incidents={incidentsIn(incidents, opened.from, opened.to, clockNow)}
          onClose={() => setOpened(null)}
        />
      )}
    </div>
  );
}
