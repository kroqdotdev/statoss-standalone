"use client";

import {
  formatUtcClock,
  formatUtcDateTime,
  formatUtcDay,
  formatUtcStamp,
  formatUtcWeekdayClock,
  formatUtcWhen,
  formatWindow,
} from "@/lib/format";
import type { ReactNode } from "react";
import { FixedZoneContext, useViewerZone } from "@/lib/viewer-zone";

/**
 * How a time is written: "14:32", "12 Aug", "Tue 14:00", "Today 14:32",
 * "today 14:32" (after a preposition), or "2026-09-10 14:32".
 */
export type TimeStyle = "clock" | "day" | "weekdayClock" | "dateTime" | "when";

/** A moment written in `zone`, relative to `now` where the style needs it. */
export function formatTime(
  style: TimeStyle,
  ts: number,
  zone: string,
  now = ts,
): string {
  switch (style) {
    case "clock":
      return formatUtcClock(ts, zone);
    case "day":
      return formatUtcDay(ts, zone, now);
    case "weekdayClock":
      return formatUtcWeekdayClock(ts, zone);
    case "dateTime":
      return formatUtcDateTime(ts, now, zone);
    case "when":
      return formatUtcWhen(ts, now, zone);
  }
}

/** Whether a value is a time a Date can write. */
function isTime(ts: unknown): ts is number {
  return typeof ts === "number" && Number.isFinite(new Date(ts).getTime());
}

/**
 * A moment in the visitor's own time zone. The server writes it in
 * `fallback` (the page's zone, or UTC), and the browser rewrites it once it
 * runs. Pointing at it shows the full date, time and zone.
 */
export function LocalTime({
  ts,
  style,
  now,
  fallback = "UTC",
}: {
  ts: number;
  style: TimeStyle;
  /** What "today" is measured from, for the relative styles. */
  now?: number;
  fallback?: string;
}) {
  const zone = useViewerZone(fallback);
  // One bad time must not take the page down with it.
  if (!isTime(ts)) return <span>Not known</span>;
  return (
    <time
      dateTime={new Date(ts).toISOString()}
      title={formatUtcStamp(ts, zone)}
    >
      {formatTime(style, ts, zone, now)}
    </time>
  );
}

/** A window in the visitor's zone: "27 Sep, 18:23 to 20:23". See formatWindow. */
export function LocalWindow({
  from,
  to,
  now,
  fallback = "UTC",
}: {
  from: number;
  to: number;
  now: number;
  fallback?: string;
}) {
  const zone = useViewerZone(fallback);
  if (!isTime(from) || !isTime(to)) return <span>Not known</span>;
  return (
    <span
      title={`${formatUtcStamp(from, zone)} to ${formatUtcStamp(to, zone)}`}
    >
      {formatWindow(from, to, now, zone)}
    </span>
  );
}

/** The visitor's time zone by name, for a line that says which zone times are in. */
export function ZoneName({ fallback = "UTC" }: { fallback?: string }) {
  return <>{useViewerZone(fallback)}</>;
}

/** Keeps every time inside it in `zone`, whatever the visitor's. */
export function FixedZone({
  zone,
  children,
}: {
  zone: string;
  children: ReactNode;
}) {
  return (
    <FixedZoneContext.Provider value={zone}>
      {children}
    </FixedZoneContext.Provider>
  );
}
