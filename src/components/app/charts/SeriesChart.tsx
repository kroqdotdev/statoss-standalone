"use client";

import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  ChartMarkers,
  LANE_PX,
  type ChartMarker,
} from "@/components/app/charts/ChartMarkers";
import { formatTime } from "@/components/LocalTime";
import { seriesColor } from "@/lib/schema-colors";
import { useViewerZone } from "@/lib/viewer-zone";

/**
 * A measure over time for a dashboard: stacked
 * bars or lines, one series per group, in the schema's colours or the
 * checked chart order; a single series with no colour of its own is ink.
 * Bars no wider than 24px with a surface gap between stacked segments, a
 * scale of three numbers and five times, and the deploys marked in a lane
 * above the plot (ChartMarkers). The row above the plot names each series
 * with its total, and with a bucket under the pointer, tapped or picked,
 * that bucket's time and values instead. From the keyboard it is a slider:
 * Left and Right pick a bucket and its values are read out.
 */

export interface ChartSeries {
  key: string;
  label: string;
  /** A CSS colour, or null for the chart's own order. */
  color: string | null;
  points: number[];
  total: number;
}

export type { ChartMarker };

/**
 * A round top for the scale whose half is round too: 2, 4, 6, 8, 10, then
 * 20, 30, 40, 50, 60, 80, 100 and so on.
 */
export function niceTop(max: number): number {
  if (max <= 2) return 2;
  const p = 10 ** Math.floor(Math.log10(max));
  // Under ten, a top of 3 or 5 would halve to a fraction.
  const steps = p < 10 ? [2, 4, 6, 8, 10] : [1, 2, 3, 4, 5, 6, 8, 10];
  for (const m of steps) if (m * p >= max) return m * p;
  return 10 * p;
}

function count(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  return n.toLocaleString("en");
}

/** A series' flat tint, under a single line. */
function chartTint(color: string): string {
  return `color-mix(in srgb, ${color} var(--chart-fill), transparent)`;
}

/** The scale beside a plot: its top, its half and nothing. */
export function ChartScale({ top, height }: { top: number; height: number }) {
  return (
    <div
      className="text-muted flex flex-col justify-between text-right text-[11.5px] leading-none tabular-nums"
      style={{ height }}
      aria-hidden="true"
    >
      <span className="-translate-y-1/2">{count(top)}</span>
      <span>{count(top / 2)}</span>
      <span className="translate-y-1/2">0</span>
    </div>
  );
}

/** A plot's lines: the top and the half, and the line the marks stand on. */
export function ChartGrid({ scale = true }: { scale?: boolean }) {
  return (
    <>
      {scale && (
        <>
          <div className="border-chart-grid pointer-events-none absolute inset-x-0 top-0 border-t" />
          <div className="border-chart-grid pointer-events-none absolute inset-x-0 top-1/2 border-t" />
        </>
      )}
      <div className="border-rule-strong pointer-events-none absolute inset-x-0 top-full border-t" />
    </>
  );
}

/** The bucket under the pointer, tapped or picked: paper, behind the marks. */
export function ChartBand({
  at,
  buckets,
  keyed = false,
}: {
  at: number;
  buckets: number;
  /** Picked from the keyboard: no pointer shows where, so the band is lined. */
  keyed?: boolean;
}) {
  return (
    <div
      className={`bg-surface-hover pointer-events-none absolute inset-y-0 ${keyed ? "border-rule-strong border-x" : ""}`}
      style={{
        left: `${(at / buckets) * 100}%`,
        width: `${100 / buckets}%`,
      }}
    />
  );
}

/** A share of the span, left to right, and whether a narrow chart drops it. */
const TICKS = [
  { at: 0, drop: "" },
  { at: 0.25, drop: "@max-lg:hidden" },
  { at: 0.5, drop: "@max-[15rem]:hidden" },
  { at: 0.75, drop: "@max-lg:hidden" },
  { at: 1, drop: "" },
];

/**
 * The times under a plot: five across it, three where the chart is under
 * 32rem wide (every phone), the ends alone under 15rem. The chart's figure
 * is the container they measure.
 */
export function ChartTicks({
  from,
  to,
  when,
}: {
  from: number;
  to: number;
  when: (ts: number) => string;
}) {
  return (
    <div className="text-muted relative mt-1.5 h-4 text-[11.5px] leading-4 whitespace-nowrap tabular-nums">
      {TICKS.map((t) => (
        <span
          key={t.at}
          // The ends say the span; the rest are for the eye.
          aria-hidden={t.at > 0 && t.at < 1 ? true : undefined}
          className={`absolute top-0 ${
            t.at === 0 ? "left-0" : t.at === 1 ? "right-0" : "-translate-x-1/2"
          } ${t.drop}`}
          style={t.at > 0 && t.at < 1 ? { left: `${t.at * 100}%` } : undefined}
        >
          {when(from + t.at * (to - from))}
        </span>
      ))}
    </div>
  );
}

/** A bucket's time as the readout writes it: its start, and its end's clock. */
export interface ReadoutTime {
  start: string;
  end: string;
}

export interface ReadoutItem {
  key: string;
  label: string;
  mark: ReactNode;
  total: number;
  /** Its count in the bucket shown; null at rest. */
  value: number | null;
}

function Stamp({ time }: { time: ReadoutTime }) {
  return (
    <>
      {time.start}
      <span className="@max-lg:hidden"> to {time.end}</span>
    </>
  );
}

/**
 * The row above a plot, at its right: each series with its total, and
 * with a bucket shown, that bucket's time and then its values. Nothing
 * moves between the two: the time's place is held by times as wide as any
 * the chart writes, and each number's by its total, which is never the
 * shorter.
 */
export function ChartReadout({
  items,
  time,
  sizers,
  hint,
}: {
  items: ReadoutItem[];
  /** The bucket shown; null at rest. */
  time: ReadoutTime | null;
  /** Times that hold the time's place: the first bucket's and the last's. */
  sizers: ReadoutTime[];
  /** A line at the row's left, on charts wide enough for it. */
  hint?: string;
}) {
  return (
    <figcaption className="mb-2 flex min-h-5 items-baseline gap-x-4 text-[12.5px] leading-5">
      {hint && (
        <span className="text-muted shrink-0 @max-lg:hidden">{hint}</span>
      )}
      <ul className="ml-auto flex min-w-0 flex-wrap justify-end gap-x-4">
        <li
          className="text-muted inline-grid whitespace-nowrap tabular-nums"
          aria-hidden={time === null ? true : undefined}
        >
          {sizers.map((s, i) => (
            <span
              key={i}
              aria-hidden="true"
              className="invisible col-start-1 row-start-1"
            >
              <Stamp time={s} />
            </span>
          ))}
          {time && (
            <span className="col-start-1 row-start-1 justify-self-end">
              <Stamp time={time} />
            </span>
          )}
        </li>
        {items.map((s) => (
          <li key={s.key} className="flex min-w-0 items-center gap-1.5">
            {s.mark}
            <span className="max-w-48 min-w-0 truncate">{s.label}</span>
            <span className="text-muted inline-grid shrink-0 tabular-nums">
              <span
                aria-hidden="true"
                className="invisible col-start-1 row-start-1"
              >
                {s.total.toLocaleString("en")}
              </span>
              <span className="col-start-1 row-start-1">
                {(s.value ?? s.total).toLocaleString("en")}
              </span>
            </span>
          </li>
        ))}
      </ul>
    </figcaption>
  );
}

/** One part of a bucket's bar. */
export interface BarPart {
  key: string;
  color: string;
  value: number;
}

/**
 * A plot's bars, one stack a bucket: each centred in its bucket with 2px
 * between neighbours (less where the buckets are only a few pixels wide)
 * and never wider than 24px, the top rounded by 2px.
 */
export function ChartBars({
  stacks,
  top,
  height,
  gaps = true,
}: {
  /** Per bucket, oldest first: its parts from the top of the stack down. */
  stacks: BarPart[][];
  /** The scale's top. */
  top: number;
  /** The plot's height in px. */
  height: number;
  /** A surface gap between a stack's parts. */
  gaps?: boolean;
}) {
  return (
    <div className="pointer-events-none absolute inset-0 flex">
      {stacks.map((stack, b) => {
        // Bottom up, the first part on top, in exact pixels: a surface gap
        // only between parts tall enough to show it, and a bar too short
        // to split drawn whole in its top colour.
        const parts = stack
          .filter((p) => p.value > 0)
          .map((p) => ({ ...p, px: (p.value / top) * height }))
          .reverse();
        const barPx = parts.reduce((n, p) => n + p.px, 0);
        const split = gaps && barPx >= 6;
        let y = 0;
        return (
          <div key={b} className="relative h-full min-w-0 flex-1">
            <div className="absolute inset-y-0 right-[min(1px,15%)] left-[min(1px,15%)] flex justify-center">
              <div className="relative h-full w-full max-w-6">
                {barPx > 0 && barPx < 2 && (
                  <div
                    className="absolute inset-x-0 bottom-0"
                    style={{
                      height: 2,
                      background: parts[parts.length - 1].color,
                    }}
                  />
                )}
                {barPx >= 2 &&
                  parts.map((p, j) => {
                    const gap =
                      split && j > 0 && p.px >= 3 && parts[j - 1].px >= 3
                        ? 2
                        : 0;
                    const bottom = y + gap;
                    const h = Math.max(0, p.px - gap);
                    y += p.px;
                    const topmost = j === parts.length - 1;
                    return (
                      <div
                        key={p.key}
                        className={`absolute inset-x-0 ${topmost && h >= 2 ? "rounded-t-[2px]" : ""}`}
                        style={{ bottom, height: h, background: p.color }}
                      />
                    );
                  })}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** Where a chart says there is nothing: the sentence, at the plot's height. */
export function ChartNone({
  height,
  children,
}: {
  height: number;
  children: ReactNode;
}) {
  return (
    <div
      className="text-muted flex items-center text-[13.5px]"
      style={{ minHeight: height }}
    >
      {children}
    </div>
  );
}

export function SeriesChart({
  series,
  from,
  to,
  bucketMs,
  kind = "bar",
  markers = [],
  markerNoun,
  now,
  height = 200,
  title,
  noun = "events",
  compact = false,
}: {
  series: ChartSeries[];
  from: number;
  to: number;
  bucketMs: number;
  kind?: "bar" | "line";
  markers?: ChartMarker[];
  /** What the markers are, where they are not deploys. */
  markerNoun?: "Deploy" | "Release";
  /** What "today" is measured from, for the times. */
  now: number;
  /** The plot's height in px. */
  height?: number;
  /** Names the measure: the chart's accessible name. */
  title: string;
  /** What the chart counts, for when there is nothing in the time. */
  noun?: string;
  /** In a row of figures: the marks alone, an image named by its totals. */
  compact?: boolean;
}) {
  const zone = useViewerZone("UTC");
  const [at, setAt] = useState<number | null>(null);
  /** The bucket picked from the keyboard. */
  const [pick, setPick] = useState<number | null>(null);
  const hintId = useId();
  const box = useRef<HTMLDivElement>(null);
  const buckets = series[0]?.points.length ?? 0;
  // One series with no colour of its own is volume: ink, not a hue.
  const colors = series.map(
    (s, i) =>
      s.color ?? (series.length === 1 ? "var(--chart-ink)" : seriesColor(i)),
  );
  const stacked = Array.from({ length: buckets }, (_, b) =>
    series.reduce((n, s) => n + s.points[b], 0),
  );
  const top = niceTop(
    kind === "bar"
      ? Math.max(0, ...stacked)
      : Math.max(0, ...series.flatMap((s) => s.points)),
  );
  const when = (ts: number) => formatTime("when", ts, zone, now);

  // A tap shows a bucket until the next tap elsewhere.
  const showing = at !== null;
  useEffect(() => {
    if (!showing) return;
    const away = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setAt(null);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [showing]);

  if (buckets === 0 || series.every((s) => s.total === 0))
    return <ChartNone height={height}>No {noun} in this time.</ChartNone>;

  const bucketText = (b: number) => {
    const parts = series
      .filter((s) => s.points[b] > 0)
      .map((s) => `${s.label} ${s.points[b].toLocaleString("en")}`);
    return `${when(from + b * bucketMs)}: ${parts.length > 0 ? parts.join(", ") : "none"}`;
  };
  const overall = `${when(from)} to ${when(to)}: ${series
    .map((s) => `${s.label} ${s.total.toLocaleString("en")}`)
    .join(", ")}`;
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape" && (pick !== null || at !== null)) {
      setPick(null);
      setAt(null);
      return;
    }
    const next =
      e.key === "ArrowLeft"
        ? Math.max(0, (pick ?? buckets) - 1)
        : e.key === "ArrowRight"
          ? Math.min(buckets - 1, (pick ?? -1) + 1)
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? buckets - 1
              : null;
    if (next === null) return;
    e.preventDefault();
    setPick(next);
  };
  const interactive = !compact;
  // The bucket whose values show: the one picked last, else the hovered.
  const tip = interactive ? (pick ?? at) : null;
  const lane =
    !compact && markers.some((m) => m.at >= from && m.at <= to) ? LANE_PX : 0;
  const stamp = (b: number): ReadoutTime => ({
    start: when(from + b * bucketMs),
    end: formatTime("clock", Math.min(to, from + (b + 1) * bucketMs), zone),
  });

  const plot = (
    <div
      ref={box}
      className="relative min-w-0"
      style={{ height }}
      // A mouse that leaves puts the values away; a tap's stay until the
      // next tap, whatever mouse events the browser makes of it.
      onPointerLeave={(e) => {
        if (e.pointerType === "mouse") setAt(null);
      }}
    >
      <div
        className="absolute inset-0"
        {...(interactive
          ? {
              role: "slider",
              tabIndex: 0,
              "aria-label": title,
              "aria-valuemin": 0,
              "aria-valuemax": buckets - 1,
              "aria-valuenow": pick ?? buckets - 1,
              "aria-valuetext": pick !== null ? bucketText(pick) : overall,
              "aria-describedby": hintId,
              onKeyDown,
              onBlur: () => setPick(null),
            }
          : {
              role: "img",
              "aria-label": `${title}, ${overall}`,
            })}
      >
        {tip !== null && (
          <ChartBand at={tip} buckets={buckets} keyed={pick !== null} />
        )}
        <ChartGrid scale={!compact} />
        {kind === "bar" ? (
          <ChartBars
            stacks={stacked.map((_, b) =>
              series.map((s, i) => ({
                key: s.key,
                color: colors[i],
                value: s.points[b],
              })),
            )}
            top={top}
            height={height}
            gaps={!compact}
          />
        ) : (
          <>
            {/* Each point at the middle of its bucket, as a bar would stand. */}
            <svg
              className="pointer-events-none absolute inset-0 h-full w-full overflow-visible"
              viewBox={`0 0 ${buckets} ${top}`}
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              {series.length === 1 && (
                <polygon
                  fill={chartTint(colors[0])}
                  points={`0.5,${top} ${series[0].points
                    .map((v, b) => `${b + 0.5},${top - v}`)
                    .join(" ")} ${buckets - 0.5},${top}`}
                />
              )}
              {series.map((s, i) => (
                <polyline
                  key={s.key}
                  fill="none"
                  stroke={colors[i]}
                  strokeWidth={2}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  vectorEffect="non-scaling-stroke"
                  points={s.points
                    .map((v, b) => `${b + 0.5},${top - v}`)
                    .join(" ")}
                />
              ))}
            </svg>
            {tip !== null &&
              series.map((s, i) => (
                <span
                  key={s.key}
                  aria-hidden="true"
                  className="pointer-events-none absolute size-2 -translate-x-1/2 translate-y-1/2 rounded-full ring-2 ring-[var(--bg-raised)]"
                  style={{
                    left: `${((tip + 0.5) / buckets) * 100}%`,
                    bottom: `${(s.points[tip] / top) * 100}%`,
                    background: colors[i],
                  }}
                />
              ))}
          </>
        )}
        {/* Hover targets, as wide as the buckets. */}
        {interactive && (
          <div className="absolute inset-0 flex">
            {stacked.map((_, b) => (
              <div
                key={b}
                className="h-full flex-1"
                onPointerEnter={(e) => {
                  if (e.pointerType === "mouse") setAt(b);
                }}
                // A tap shows the same on a phone.
                onClick={() => setAt(b)}
                aria-hidden="true"
              />
            ))}
          </div>
        )}
      </div>
      {lane > 0 && (
        <ChartMarkers markers={markers} from={from} to={to} noun={markerNoun} />
      )}
    </div>
  );

  if (compact) return <figure className="m-0">{plot}</figure>;
  return (
    <figure className="@container m-0">
      <ChartReadout
        items={series.map((s, i) => ({
          key: s.key,
          label: s.label,
          mark: (
            <span
              aria-hidden="true"
              className="inline-block size-2.5 shrink-0 rounded-[2px]"
              style={{ background: colors[i] }}
            />
          ),
          total: s.total,
          value: tip !== null ? s.points[tip] : null,
        }))}
        time={tip !== null ? stamp(tip) : null}
        sizers={[stamp(0), stamp(buckets - 1)]}
      />
      <div
        className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2"
        style={{ paddingTop: lane }}
      >
        <ChartScale top={top} height={height} />
        {plot}
        <span />
        <ChartTicks from={from} to={to} when={when} />
      </div>
      <p id={hintId} className="sr-only">
        Left and Right pick a time.
      </p>
    </figure>
  );
}
