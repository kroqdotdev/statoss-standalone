import { MAX_SLOW_THRESHOLD_MS } from "./monitor-types";
import {
  allRegions,
  inRegionOrder,
  isRegion,
  regionKey,
  regionName,
  regionOf,
  type Region,
} from "./regions";

/**
 * A monitor's own slow thresholds for some regions. A reading from one of
 * them is judged against its number instead of the monitor's threshold, so
 * a site in Europe can be slow above 300 ms there and above 800 ms from
 * Ashburn.
 */
export type RegionThresholds = Partial<Record<Region, number>>;

/**
 * The threshold a reading taken at `location` is judged against. A reading
 * without a location was taken on this box, in `home`.
 */
export function thresholdAt(
  base: number | null,
  byRegion: RegionThresholds | null | undefined,
  location: string | null | undefined,
  home: Region,
): number | null {
  if (!byRegion) return base;
  const region =
    location == null || location === "" ? home : regionOf(location);
  return byRegion[region] ?? base;
}

/** The threshold in force in one region. */
export function thresholdIn(
  base: number | null,
  byRegion: RegionThresholds | null | undefined,
  region: Region,
): number | null {
  return byRegion?.[region] ?? base;
}

/**
 * The one threshold the regions that count share, for the line across a
 * strip, or null when they differ: the bars are then slow by their own
 * checks' verdicts alone.
 */
export function sharedThreshold(
  base: number | null,
  byRegion: RegionThresholds | null | undefined,
  regions: Region[],
): number | null {
  if (!byRegion || regions.length === 0) return base;
  const values = new Set(regions.map((r) => thresholdIn(base, byRegion, r)));
  return values.size === 1 ? [...values][0] : null;
}

/** Whether any reading can be judged slow. */
export function judgesSpeed(
  base: number | null,
  byRegion: RegionThresholds | null | undefined,
): boolean {
  return base !== null || Object.keys(byRegion ?? {}).length > 0;
}

/**
 * The regions with their own threshold, in region order, with it. In the
 * browser the server's regions are unknown, so `names` gives what the
 * ones it should not show by their keys are called.
 */
export function regionThresholdList(
  byRegion: RegionThresholds | null | undefined,
  names: Record<string, string> = {},
): Array<{ region: Region; name: string; ms: number }> {
  return inRegionOrder(Object.keys(byRegion ?? {})).map((region) => ({
    region,
    name: names[region] ?? regionName(region),
    ms: byRegion![region]!,
  }));
}

/** Whether a stored key has a region's shape: "europe", "south-office". */
function regionShaped(key: string): boolean {
  return key !== "" && regionKey(key) === key;
}

/**
 * A stored value read back: bad numbers dropped. Any key with a region's
 * shape is kept, so a region whose probers are offline, or one the
 * browser cannot know, keeps its threshold.
 */
export function storedThresholds(value: unknown): RegionThresholds | null {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return null;
  const out: RegionThresholds = {};
  for (const [k, v] of Object.entries(value))
    if (regionShaped(k) && Number.isInteger(v) && (v as number) > 0)
      out[k] = v as number;
  return Object.keys(out).length > 0 ? out : null;
}

/** The form's field for one region's threshold. */
export function regionFieldName(region: Region): string {
  return `slowThresholdMs.${region}`;
}

/**
 * A monitor's region thresholds from a form or an API body: the API's
 * `slowThresholds` object (as JSON text), or the form's one field per
 * region. Undefined when neither was sent, so the saved ones stay.
 */
export function readRegionThresholds(
  get: (name: string) => string | null,
):
  | { value: RegionThresholds | null | undefined; error?: undefined }
  | { error: string } {
  const json = get("slowThresholds");
  const fields = allRegions().map((r) => [r, get(regionFieldName(r))] as const);
  const entries: Array<[string, unknown]> = [];
  if (json !== null) {
    const text = json.trim();
    if (text === "") return { value: null };
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return {
        error:
          'slowThresholds has to be an object of region names and milliseconds, such as {"north-america": 800}, or null.',
      };
    entries.push(...Object.entries(parsed));
  } else if (fields.some(([, v]) => v !== null)) {
    for (const [region, v] of fields)
      if (v !== null && v.trim() !== "") entries.push([region, v.trim()]);
  } else {
    return { value: undefined };
  }
  const out: RegionThresholds = {};
  for (const [given, raw] of entries) {
    // A region by its key or by the name it goes by: "Office" is "office".
    const key = isRegion(given) ? given : regionKey(given);
    if (!isRegion(key))
      return {
        error: `slowThresholds takes the regions ${allRegions().join(", ")}; ${JSON.stringify(given)} is not one.`,
      };
    if (raw === null || raw === "") continue;
    const ms = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isInteger(ms) || ms < 1 || ms > MAX_SLOW_THRESHOLD_MS)
      return {
        error: `${regionName(key)}: slow above has to be a whole number from 1 to ${MAX_SLOW_THRESHOLD_MS.toLocaleString("en-US")} ms.`,
      };
    out[key] = ms;
  }
  return { value: Object.keys(out).length > 0 ? out : null };
}
