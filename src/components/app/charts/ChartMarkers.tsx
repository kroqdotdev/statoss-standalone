"use client";

import { Fragment, useEffect, useRef, useState } from "react";

/** A deploy on a chart: when it shipped and the versions that name it. */
export interface ChartMarker {
  at: number;
  label: string;
}

/** Markers closer than this on the drawn chart share one button. */
export const MARKER_GAP_PX = 24;

/** The lane above a plot that the markers' buttons and names sit in. */
export const LANE_PX = 16;

/** A marker's name is left out of the lane when the next is nearer than this. */
export const LABEL_GAP_PX = 56;

/** From a marker's line to where its name starts. */
const LABEL_OFFSET_PX = 9;

/** Between a name's end and the next marker's button. */
const LABEL_CLEAR_PX = 8;

/** The markers one button stands for. */
export interface MarkerGroup {
  /** Where it is drawn: its earliest marker's moment. */
  at: number;
  /** Its markers' names, the earliest first. */
  labels: string[];
}

/**
 * A span's markers as the buttons a plot `width` px wide has room for,
 * the earliest first: a marker less than 24px right of a button joins it,
 * so no two buttons lie over each other. A marker outside the span is left
 * out. With the width not known, each marker is its own.
 */
export function groupMarkers(
  markers: readonly ChartMarker[],
  from: number,
  to: number,
  width: number | null,
): MarkerGroup[] {
  const span = Math.max(1, to - from);
  const groups: MarkerGroup[] = [];
  for (const m of [...markers].sort((a, b) => a.at - b.at)) {
    if (m.at < from || m.at > to) continue;
    const last = groups[groups.length - 1];
    if (
      last &&
      width !== null &&
      width > 0 &&
      ((m.at - last.at) / span) * width < MARKER_GAP_PX
    )
      last.labels.push(m.label);
    else groups.push({ at: m.at, labels: [m.label] });
  }
  return groups;
}

/** A button's name in the lane: its first marker's, and how many more it stands for. */
export function laneLabel(labels: readonly string[]): string {
  return labels.length > 1
    ? `${labels[0]} +${labels.length - 1}`
    : (labels[0] ?? "");
}

/** A name's width at 11px mono, estimated from its length, with a little to spare. */
function labelPx(text: string): number {
  return text.length * 6.7 + 4;
}

/** Where a button's name sits in the lane, and the most room it may take. */
export interface LabelPlace {
  side: "right" | "left";
  /** The name's widest, in px. */
  max: number;
}

/**
 * Where each button's name goes in the lane of a plot `width` px wide, or
 * null where it is left out: a name sits right of its button, cut before
 * the next one, and is left out when the next is within 56px. The last
 * button's name turns to the left where it would run off the plot's end,
 * and the name before it is cut short to make room; with room on neither
 * side it is left out. With the width not known, every name is left out.
 */
export function labelPlaces(
  groups: readonly MarkerGroup[],
  from: number,
  to: number,
  width: number | null,
): Array<LabelPlace | null> {
  if (width === null || width <= 0) return groups.map(() => null);
  const span = Math.max(1, to - from);
  const xs = groups.map((g) => ((g.at - from) / span) * width);
  const last = groups.length - 1;
  const places: Array<LabelPlace | null> = groups.map((_, i) => {
    if (i === last) return null;
    const room = xs[i + 1] - xs[i];
    return room < LABEL_GAP_PX
      ? null
      : { side: "right", max: room - LABEL_OFFSET_PX - LABEL_CLEAR_PX };
  });
  if (last < 0) return places;
  const text = labelPx(laneLabel(groups[last].labels));
  const need = text + LABEL_OFFSET_PX;
  const right = width - xs[last];
  // Room behind it that the one before does not need for its own name.
  const back = xs[last] - (last > 0 ? xs[last - 1] + LABEL_GAP_PX : 0);
  if (right >= need)
    places[last] = { side: "right", max: right - LABEL_OFFSET_PX };
  else if (back >= need) {
    places[last] = { side: "left", max: text };
    const before = last > 0 ? places[last - 1] : null;
    if (before)
      before.max = Math.min(
        before.max,
        xs[last] - need - LABEL_CLEAR_PX - xs[last - 1] - LABEL_OFFSET_PX,
      );
  } else if (right >= LABEL_GAP_PX)
    places[last] = { side: "right", max: right - LABEL_OFFSET_PX };
  return places;
}

/**
 * The deploys on a chart, drawn the same on every chart that marks them:
 * in a 16px lane above the plot a plum button at each one's moment with
 * its name beside it in mono, and a dashed plum line from the button down
 * the plot. A name is left out of the lane where the next deploy is too
 * near (labelPlaces); the button still names it, on focus, on a tap and on
 * hover, until the pointer leaves it, Escape, or a tap elsewhere. Deploys
 * too close to tell apart share one button, at the earliest, that names
 * them all (groupMarkers). It lies over the chart's plot, which is
 * positioned and leaves the lane free above itself, and lets the pointer
 * through everywhere but on the buttons. A marker outside the span is left
 * out, and a name opens toward the middle of the chart so it stays inside
 * it.
 */
export function ChartMarkers({
  markers,
  from,
  to,
  noun = "Deploy",
}: {
  markers: ChartMarker[];
  /** The span the plot covers, left edge to right. */
  from: number;
  to: number;
  /** What a marker is: a deploy, or an app's release where those are marked. */
  noun?: "Deploy" | "Release";
}) {
  const root = useRef<HTMLDivElement>(null);
  /** The button whose names show. */
  const [shown, setShown] = useState<string | null>(null);
  /** The plot's width in px, once it is drawn. */
  const [width, setWidth] = useState<number | null>(null);
  const span = Math.max(1, to - from);
  const none = markers.length === 0;

  // A tap shows a name until the next tap elsewhere.
  useEffect(() => {
    if (shown === null) return;
    const away = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setShown(null);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [shown]);

  // The plot is as wide as its place: measured, and again when that changes.
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, [none]);

  if (none) return null;
  const groups = groupMarkers(markers, from, to, width);
  const places = labelPlaces(groups, from, to, width);
  return (
    <div
      ref={root}
      className="pointer-events-none absolute inset-x-0 bottom-0"
      style={{ top: -LANE_PX }}
    >
      {groups.map((g, i) => {
        const left = ((g.at - from) / span) * 100;
        const key = `${g.at}-${g.labels.join("|")}`;
        const open = shown === key;
        const hide = () => setShown((cur) => (cur === key ? null : cur));
        const place = places[i];
        return (
          <Fragment key={key}>
            <div
              className="absolute inset-y-0 w-0"
              style={{ left: `${left}%` }}
            >
              <div className="border-brand absolute top-3.5 bottom-0 border-l border-dashed opacity-70" />
              <button
                type="button"
                aria-label={`${noun} ${g.labels.join(", ")}`}
                aria-expanded={open}
                onClick={() => setShown(key)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") setShown(null);
                }}
                onFocus={() => setShown(key)}
                onBlur={hide}
                onMouseEnter={() => setShown(key)}
                onMouseLeave={hide}
                className="pointer-events-auto absolute -top-0.5 left-0 flex size-5 -translate-x-1/2 items-center justify-center rounded-[4px] pointer-coarse:-top-2.5 pointer-coarse:size-9"
              >
                <span
                  aria-hidden="true"
                  className="bg-brand block size-2 rotate-45"
                />
              </button>
            </div>
            {place && (
              // The button says the same to a screen reader.
              <span
                aria-hidden="true"
                className="text-ink absolute top-0 truncate font-mono text-[11px] leading-4 whitespace-nowrap"
                style={
                  place.side === "right"
                    ? {
                        left: `calc(${left}% + ${LABEL_OFFSET_PX}px)`,
                        maxWidth: place.max,
                      }
                    : {
                        right: `calc(${100 - left}% + ${LABEL_OFFSET_PX}px)`,
                        maxWidth: place.max,
                      }
                }
              >
                {laneLabel(g.labels)}
              </span>
            )}
            {open && (
              <span
                role="tooltip"
                className="bg-bg-raised text-ink border-rule absolute top-5 z-10 rounded-[4px] border px-1 font-mono text-[11px]"
                style={
                  left <= 50
                    ? {
                        left: `calc(${left}% + 4px)`,
                        maxWidth: `min(12rem, calc(${100 - left}% - 4px))`,
                      }
                    : {
                        right: `calc(${100 - left}% + 4px)`,
                        maxWidth: `min(12rem, calc(${left}% - 4px))`,
                      }
                }
              >
                {/* One name a line, each cut where the chart ends. */}
                {g.labels.map((label, n) => (
                  <span key={n} className="block truncate whitespace-nowrap">
                    {label}
                  </span>
                ))}
              </span>
            )}
          </Fragment>
        );
      })}
    </div>
  );
}
