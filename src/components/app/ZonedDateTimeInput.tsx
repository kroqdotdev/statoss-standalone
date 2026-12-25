"use client";

import { useState } from "react";
import { formatUtcStamp } from "@/lib/format";
import { useViewerZone } from "@/lib/viewer-zone";

/** "2026-09-14T10:00", the moment as a datetime-local field shows it in `zone`. */
function toField(ts: number, zone: string): string {
  return formatUtcStamp(ts, zone).slice(0, 16).replace(" ", "T");
}

/**
 * A datetime-local field in the visitor's own time. The browser reads what
 * is typed as its local time; until it runs the field is in UTC. The form
 * sends the moment as an ISO string with its zone, under `name`.
 */
export function ZonedDateTimeInput({
  name,
  ts,
  required = false,
  className,
  onChange,
}: {
  name: string;
  ts: number;
  required?: boolean;
  className?: string;
  /** The moment picked, as it changes. */
  onChange?: (ms: number) => void;
}) {
  const zone = useViewerZone("UTC");
  const [ms, setMs] = useState(ts);
  const parse = (value: string) =>
    zone === "UTC" ? Date.parse(`${value}Z`) : new Date(value).getTime();
  return (
    <>
      {/* Keyed by the zone: the field is drawn again once the browser's is known. */}
      <input
        key={zone}
        type="datetime-local"
        required={required}
        className={className}
        // Mid-typing the field holds no date and `ms` is NaN, which cannot be formatted.
        defaultValue={toField(Number.isNaN(ms) ? ts : ms, zone)}
        onChange={(e) => {
          const next = parse(e.target.value);
          setMs(next);
          onChange?.(next);
        }}
      />
      <input
        type="hidden"
        name={name}
        value={Number.isNaN(ms) ? "" : new Date(ms).toISOString()}
      />
    </>
  );
}
