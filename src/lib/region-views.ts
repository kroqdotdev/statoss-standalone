import { locationLabel } from "./locations";
import type { PlaceLine } from "./queries";
import { median, type RegionTimes } from "./response-times";
import {
  inRegionOrder,
  regionName,
  regionOf,
  regionShortName,
  type Region,
} from "./regions";

/**
 * A region's verdicts over a range, bucket by bucket, from its places: the
 * lane under a monitor's strip (green where it got through, red where it
 * did not) and its response times, drawn on their own.
 */
export interface RegionView {
  region: Region;
  name: string;
  /** The name where a row is narrow: "N. America". */
  short: string;
  /** The places that read something in the range, as visitors know them. */
  places: string[];
  up: number[];
  down: number[];
  /** Of the failed runs, those while the region was down. */
  outage: number[];
  /** Its response time per bucket (response-times.ts), null where it has none. */
  latency: Array<number | null>;
  /** Its median over the range. */
  medianMs: number | null;
  /**
   * The shared place its response times are levelled to, as visitors know
   * it, when it had more than one to pick among; null otherwise.
   */
  speedPlace: string | null;
}

/**
 * The regions with readings in a range, in the order they are listed, with
 * their response times from `times`. One region alone is the strip itself
 * and gets no lane: none is returned.
 */
export function regionViews(
  lines: PlaceLine[],
  times: Map<Region, RegionTimes> = new Map(),
): RegionView[] {
  const byRegion = new Map<Region, RegionView>();
  for (const line of lines) {
    const read = line.up.some((n) => n > 0) || line.down.some((n) => n > 0);
    if (!read) continue;
    const region = regionOf(line.location);
    let view = byRegion.get(region);
    if (!view) {
      const zero = () => new Array<number>(line.up.length).fill(0);
      const own = times.get(region);
      view = {
        region,
        name: regionName(region),
        short: regionShortName(region),
        places: [],
        up: zero(),
        down: zero(),
        outage: zero(),
        latency:
          own?.series ?? new Array<number | null>(line.up.length).fill(null),
        medianMs: own?.medianMs ?? null,
        speedPlace: own?.speedPlace ? locationLabel(own.speedPlace) : null,
      };
      byRegion.set(region, view);
    }
    const label = locationLabel(line.location);
    if (!view.places.includes(label)) view.places.push(label);
    for (let i = 0; i < line.up.length; i++) {
      view.up[i] += line.up[i];
      view.down[i] += line.down[i];
      view.outage[i] += line.outage[i];
    }
  }
  if (byRegion.size < 2) return [];
  return inRegionOrder(byRegion.keys()).flatMap((r) => {
    const view = byRegion.get(r);
    if (!view) return [];
    // A bucket the region only failed in has no response time, though its
    // last readings would carry into it.
    const latency = view.latency.map((ms, i) =>
      view.down[i] > 0 && view.up[i] === 0 ? null : ms,
    );
    return [{ ...view, latency, places: view.places.sort() }];
  });
}

/**
 * A region's response times as `points` values, each the median of an
 * equal run of buckets, for a chart a quarter as wide as the strip.
 */
export function regionSeries(
  latency: Array<number | null>,
  points: number,
): Array<number | null> {
  const per = Math.max(1, Math.ceil(latency.length / points));
  const out: Array<number | null> = [];
  for (let i = 0; i < latency.length; i += per) {
    const run = latency
      .slice(i, i + per)
      .filter((v): v is number => v !== null);
    const m = median(run);
    out.push(m === null ? null : Math.round(m));
  }
  return out;
}
