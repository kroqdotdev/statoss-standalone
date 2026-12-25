import type { MonitorView } from "./MonitorSection";
import { formatDuration } from "@/lib/format";
import { REGIONS, type Region } from "@/lib/regions";

/** One region under the headline: its places, and what is down from it now. */
export interface RegionLine {
  region: Region;
  name: string;
  places: string[];
  /** The monitors down from it now, with when the first of them went down. */
  down: string[];
  since: number | null;
}

/**
 * The regions a page's monitors are checked from, in the catalogue's order,
 * each with its places and the monitors down from it. Empty when fewer than
 * two regions have readings, which is a page with nothing to tell apart.
 */
export function regionLines(monitors: MonitorView[]): RegionLine[] {
  const lines = new Map<Region, RegionLine>();
  for (const m of monitors)
    for (const view of m.regions ?? []) {
      const line = lines.get(view.region) ?? {
        region: view.region,
        name: view.name,
        places: [],
        down: [],
        since: null,
      };
      for (const place of view.places)
        if (!line.places.includes(place)) line.places.push(place);
      const now = (m.regionNow ?? []).find((r) => r.region === view.region);
      if (now?.down) {
        line.down.push(m.name);
        line.since =
          line.since === null ? now.since : Math.min(line.since, now.since);
      }
      lines.set(view.region, line);
    }
  if (lines.size < 2) return [];
  return REGIONS.flatMap((r) => {
    const line = lines.get(r);
    return line ? [{ ...line, places: line.places.sort() }] : [];
  });
}

function joinNames(names: string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The line per region under the headline: up, or what is down from it and for how long. */
export function RegionLines({
  lines,
  now,
}: {
  lines: RegionLine[];
  now: number;
}) {
  if (lines.length === 0) return null;
  return (
    <section
      aria-label="Regions"
      className="border-ink mt-8 grid grid-cols-[repeat(auto-fit,minmax(9.5rem,1fr))] border-t-2"
    >
      {lines.map((line) => {
        const down = line.down.length > 0;
        return (
          <div
            key={line.region}
            className="border-rule border-b py-2.5 pr-4"
            style={
              down ? { boxShadow: "inset 0 3px 0 var(--fail)" } : undefined
            }
          >
            <p className="flex items-center gap-2 text-[15px] leading-tight font-medium">
              <span
                aria-hidden="true"
                className={`block size-2 shrink-0 rounded-full ${down ? "bg-fail" : "bg-up"}`}
              />
              {line.name}
            </p>
            <p
              className={`mt-1 text-[13.5px] leading-snug ${down ? "text-fail" : ""}`}
            >
              {down
                ? `${joinNames(line.down)} down for ${formatDuration(now - (line.since ?? now))}`
                : "Up"}
            </p>
            <p className="text-faint mt-0.5 text-[12px] leading-snug">
              {line.places.map((p) => p.split(",")[0]).join(", ")}
            </p>
          </div>
        );
      })}
    </section>
  );
}
