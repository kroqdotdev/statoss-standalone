"use client";

import { useRouter } from "next/navigation";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import {
  ChartMarkers,
  LANE_PX,
  type ChartMarker,
} from "@/components/app/charts/ChartMarkers";
import {
  ChartBand,
  ChartBars,
  ChartGrid,
  ChartNone,
  ChartReadout,
  ChartScale,
  ChartTicks,
  niceTop,
  type ReadoutTime,
} from "@/components/app/charts/SeriesChart";
import { LevelMark } from "@/components/app/LevelMark";
import { formatTime } from "@/components/LocalTime";
import {
  areaHref,
  chartKey,
  zoomWindow,
  type ChartPick,
  type Params,
} from "@/lib/logs-view";
import type { VolumeData, VolumeSeries } from "@/lib/volume";
import { useViewerZone } from "@/lib/viewer-zone";

/**
 * Lines or events over time by level, stacked in the schema's level
 * colours with the highest on top, as the dashboards' bars are drawn.
 * Dragging across it picks whole buckets and opens that window on the
 * area's address; a tap or a hover shows one bucket's time and counts in
 * the row above the plot, where each level's total is at rest. From the
 * keyboard it is a slider: Left and Right pick a bucket, Shift widens,
 * Enter opens. Deploys are marked in a lane above it as on every chart
 * (ChartMarkers). Logs and Explore both draw it.
 */

/** A drag shorter than this is a tap. */
const DRAG_PX = 6;

export function VolumeChart({
  volume,
  series,
  path,
  params,
  now,
  noun,
  height = 200,
  searched = false,
  markers = [],
}: {
  volume: VolumeData;
  /** The levels, highest first: stacked with the first on top. */
  series: VolumeSeries[];
  /** The area's address, which a drag opens with from and to set. */
  path: string;
  /** The address's other parameters, kept by a drag. */
  params: Params;
  now: number;
  /** What is counted, as in "1 line" and "2 lines". */
  noun: { one: string; many: string };
  /** The plot's height in px. */
  height?: number;
  /** The volume is a search's answer: none says nothing matches. */
  searched?: boolean;
  /** The deploys in the time shown. */
  markers?: ChartMarker[];
}) {
  const router = useRouter();
  const zone = useViewerZone("UTC");
  const hintId = useId();
  const box = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<number | null>(null);
  /** Buckets picked from the keyboard. */
  const [pick, setPick] = useState<ChartPick | null>(null);
  /** A drag in progress: where it began and where it is, in px and in buckets. */
  const [drag, setDrag] = useState<{
    x0: number;
    x1: number;
    a: number;
    b: number;
  } | null>(null);
  const buckets = volume.buckets.length;
  const from = Date.parse(volume.from);
  const to = Date.parse(volume.to);
  const bucketMs = volume.interval * 1000;
  const top = niceTop(Math.max(0, ...volume.buckets.map((b) => b.total)));
  const when = (ts: number) => formatTime("when", ts, zone, now);
  const has = (counts: Record<string, number>) =>
    series.filter((s) => (counts[s.key] ?? 0) > 0);
  const shown = has(volume.levels);
  const said = (n: number) =>
    `${n.toLocaleString("en")} ${n === 1 ? noun.one : noun.many}`;

  // A tap shows a bucket until the next tap elsewhere.
  useEffect(() => {
    if (at === null) return;
    const away = (e: globalThis.PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setAt(null);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [at]);

  if (buckets === 0 || volume.total === 0)
    return (
      <ChartNone height={height}>
        {searched ? `No ${noun.many} match.` : `No ${noun.many} in this time.`}
      </ChartNone>
    );

  /** Where a pointer is, in buckets from the left edge. */
  const place = (clientX: number) => {
    const r = box.current?.getBoundingClientRect();
    if (!r || r.width === 0) return 0;
    return Math.min(
      buckets,
      Math.max(0, ((clientX - r.left) / r.width) * buckets),
    );
  };
  const onDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const p = place(e.clientX);
    setDrag({ x0: e.clientX, x1: e.clientX, a: p, b: p });
  };
  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    if (drag) setDrag({ ...drag, x1: e.clientX, b: place(e.clientX) });
    if (e.pointerType === "mouse")
      setAt(Math.min(buckets - 1, Math.floor(place(e.clientX))));
  };
  const open = (start: number, end: number) => {
    const w = zoomWindow({ from, bucketMs, buckets, start, end });
    setAt(null);
    setPick(null);
    router.push(
      areaHref(path, params, { from: String(w.from), to: String(w.to) }),
      { scroll: false },
    );
  };
  const onUp = (e: PointerEvent<HTMLDivElement>) => {
    if (!drag) return;
    const moved = Math.abs(e.clientX - drag.x0);
    setDrag(null);
    if (moved < DRAG_PX) {
      // A second tap on the same bucket puts its counts away.
      const tapped = Math.min(buckets - 1, Math.floor(place(e.clientX)));
      setAt((cur) =>
        cur === tapped && e.pointerType !== "mouse" ? null : tapped,
      );
      return;
    }
    open(drag.a, place(e.clientX));
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape" && at !== null && pick === null) {
      setAt(null);
      return;
    }
    const k = chartKey(pick, e.key, e.shiftKey, buckets);
    if (!k.handled) return;
    e.preventDefault();
    if (k.zoom && k.pick)
      open(Math.min(k.pick.a, k.pick.b), Math.max(k.pick.a, k.pick.b) + 1);
    else setPick(k.pick);
  };

  // The span dragged or picked, snapped to the buckets it will open.
  const span = (start: number, end: number) => {
    const w = zoomWindow({ from: 0, bucketMs: 1, buckets, start, end });
    return {
      lo: w.from,
      hi: w.to,
      left: (w.from / buckets) * 100,
      width: ((w.to - w.from) / buckets) * 100,
    };
  };
  const picked =
    drag && Math.abs(drag.x1 - drag.x0) >= DRAG_PX
      ? span(drag.a, drag.b)
      : pick
        ? span(Math.min(pick.a, pick.b), Math.max(pick.a, pick.b) + 1)
        : null;
  // The bucket whose counts show: the one picked last, else the hovered.
  const tip = pick ? pick.b : at;
  const bucketText = (b: number) => {
    const bucket = volume.buckets[b];
    return `${when(from + b * bucketMs)}: ${said(bucket.total)}${has(
      bucket.levels,
    )
      .map((s) => `, ${s.label} ${bucket.levels[s.key].toLocaleString("en")}`)
      .join("")}`;
  };
  const valueText = pick
    ? pick.a === pick.b
      ? bucketText(pick.b)
      : `${when(from + Math.min(pick.a, pick.b) * bucketMs)} to ${when(
          from + (Math.max(pick.a, pick.b) + 1) * bucketMs,
        )}, ${Math.abs(pick.b - pick.a) + 1} bars`
    : `${when(from)} to ${when(to)}: ${shown
        .map((s) => `${s.label} ${volume.levels[s.key].toLocaleString("en")}`)
        .join(", ")}`;

  // The bucket the row above the plot reads out; a drag shows its span instead.
  const read = drag ? null : tip;
  const lane = markers.some((m) => m.at >= from && m.at <= to) ? LANE_PX : 0;
  const stamp = (b: number): ReadoutTime => ({
    start: when(from + b * bucketMs),
    end: formatTime("clock", Math.min(to, from + (b + 1) * bucketMs), zone),
  });

  return (
    <figure className="@container m-0">
      <ChartReadout
        items={shown.map((s) => ({
          key: s.key,
          label: s.label,
          mark: <LevelMark like={s.like} color={s.color} />,
          total: volume.levels[s.key],
          value:
            read !== null && volume.buckets[read]
              ? (volume.buckets[read].levels[s.key] ?? 0)
              : null,
        }))}
        time={read !== null && volume.buckets[read] ? stamp(read) : null}
        sizers={[stamp(0), stamp(buckets - 1)]}
        hint="Drag across to zoom"
      />
      <div
        className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2"
        style={{ paddingTop: lane }}
      >
        <ChartScale top={top} height={height} />
        <div className="relative min-w-0" style={{ height }}>
          {/* From the keyboard: a slider over the bars, Enter opens the pick. */}
          <div
            ref={box}
            className="absolute inset-0 cursor-crosshair touch-pan-y select-none"
            role="slider"
            tabIndex={0}
            aria-label={`${noun.many.charAt(0).toUpperCase()}${noun.many.slice(1)} by level`}
            aria-valuemin={0}
            aria-valuemax={buckets - 1}
            aria-valuenow={pick ? pick.b : buckets - 1}
            aria-valuetext={valueText}
            aria-describedby={hintId}
            onKeyDown={onKeyDown}
            onBlur={() => setPick(null)}
            onPointerDown={onDown}
            onPointerMove={onMove}
            onPointerUp={onUp}
            onPointerCancel={() => setDrag(null)}
            // A mouse that leaves puts the counts away; a tap's stay until
            // the next tap, whatever mouse events the browser makes of it.
            onPointerLeave={(e) => {
              if (e.pointerType === "mouse" && !drag) setAt(null);
            }}
          >
            {read !== null && (
              <ChartBand at={read} buckets={buckets} keyed={pick !== null} />
            )}
            <ChartGrid />
            <ChartBars
              stacks={volume.buckets.map((bucket) =>
                series.map((s) => ({
                  key: s.key,
                  color: s.color,
                  value: bucket.levels[s.key] ?? 0,
                })),
              )}
              top={top}
              height={height}
            />
            {picked && (
              <div
                className="border-brand bg-brand-tint pointer-events-none absolute inset-y-0 border-x opacity-70"
                style={{ left: `${picked.left}%`, width: `${picked.width}%` }}
              />
            )}
          </div>
          {lane > 0 && <ChartMarkers markers={markers} from={from} to={to} />}
        </div>
        <span />
        <ChartTicks from={from} to={to} when={when} />
      </div>
      <p id={hintId} className="sr-only">
        Left and Right pick a time, Shift widens it, Enter opens it.
      </p>
    </figure>
  );
}
