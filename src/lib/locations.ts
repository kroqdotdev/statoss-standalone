import { env } from "./env";
import type { LocationLine } from "./queries";
import {
  allRegions,
  inRegionOrder,
  isRegion,
  knownPlaces,
  placeOf,
  regionKey,
  regionName,
  regionOf,
  registerRegion,
  setHomeRegion,
  type Region,
} from "./regions";

/**
 * What a check location is called on a page: its label in LOCATION_LABELS,
 * the one it or the dashboard gave (src/lib/prober-registry.ts), Fly.io's
 * name for its region code, or its prober name.
 */
export function locationLabel(name: string): string {
  if (name === homeName()) return env.locationLabels.get(name) ?? env.homeLabel;
  return env.locationLabels.get(name) ?? placeOf(name)?.label ?? name;
}

/** What this server's own readings are filed under. */
function homeName(): string {
  return env.proberName ?? "primary";
}

/**
 * The region whose readings count toward response time when nobody chose
 * otherwise: this box's (HOME_REGION). A site answers each region at its
 * own speed, so one number is only honest from one of them.
 */
export function homeRegion(): Region {
  const key = registerRegion(env.homeRegion);
  if (key === null) return regionOf(homeName());
  setHomeRegion(key);
  return key;
}

/**
 * A region as someone typed it: its key ("north-america"), or the name it
 * goes by ("North America", "Office"). Null when no such region is known.
 */
export function regionNamed(text: string): Region | null {
  const t = text.trim();
  if (isRegion(t)) return t;
  const key = regionKey(t);
  return key !== "" && isRegion(key) ? key : null;
}

/** The places that take turns beside this box: every one known but the spares. */
function turnPlaces(): string[] {
  const skip = new Set([...env.proberSpares, homeName(), "primary"]);
  return knownPlaces()
    .map((p) => p.code)
    .filter((code) => !skip.has(code));
}

/** A location's response times over a range, under the name visitors see. */
export type LabelledLine = Omit<LocationLine, "location"> & { label: string };

/**
 * The lines a strip draws: labelled, and only when more than one location
 * has readings, since a single line would trace the bars it sits on.
 */
export function labelledLines(lines: LocationLine[]): LabelledLine[] {
  const withData = lines.filter((line) => line.up.some((n) => n > 0));
  if (withData.length < 2) return [];
  return withData
    .map(({ location, ...rest }) => ({
      label: locationLabel(location),
      ...rest,
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/** A region as an owner picks it for response times: its key and its name. */
export interface CheckLocation {
  name: string;
  label: string;
}

/**
 * The regions monitors are checked from, for an owner to choose between:
 * this box's, then those of the probers it knows, spares left out.
 */
export function checkLocations(): CheckLocation[] {
  const home = homeRegion();
  const regions = inRegionOrder(turnPlaces().map(regionOf)).filter(
    (r) => r !== home,
  );
  return [home, ...regions].map((region) => ({
    name: region,
    label: regionName(region),
  }));
}

/** The regions a choice names, from its regions and the places in it. */
export function choiceRegions(choice: string[] | null): Region[] {
  if (choice === null) return [homeRegion()];
  return inRegionOrder(choice.map((c) => regionNamed(c) ?? regionOf(c)));
}

/**
 * The regions and places whose readings count toward a monitor's response
 * time: its own choice, else its page's. Null: this box's region.
 */
export function latencyLocationsFor(
  monitorChoice: string[] | null | undefined,
  pageChoice: string[] | null | undefined,
): string[] | null {
  return monitorChoice ?? pageChoice ?? null;
}

/**
 * Whether a reading taken at `location` counts toward response time: its
 * region or the place itself is in the choice, or with no choice it is in
 * this box's region. A reading with no location predates locations and
 * counts. A choice may name places, as it did before regions.
 */
export function countsForLatency(
  choice: string[] | null,
  location: string | null | undefined,
): boolean {
  if (location == null) return true;
  const region = regionOf(location);
  if (choice === null) return region === homeRegion();
  return choice.includes(location) || choice.includes(region);
}

/**
 * What an owner ticked, as stored: regions, in the order they are listed. A
 * place's name, as the choice took before regions, stands for its region.
 * With `pageDefault`, as for a page, null when only this box's region is
 * ticked, which is what an untouched page counts; a monitor's null means
 * its page's choice, so it keeps the list. An error names what is wrong.
 */
export function latencyChoice(
  names: string[],
  available: CheckLocation[] = checkLocations(),
  pageDefault = true,
): { value: string[] | null } | { error: string } {
  // Any region may be named, by its key or its name: one whose probers
  // are offline for now, too.
  const known = new Set<string>([
    ...available.map((l) => l.name),
    ...allRegions(),
  ]);
  const places = new Set([homeName(), ...knownPlaces().map((p) => p.code)]);
  const picked = [
    ...new Set(
      names
        .map((n) => n.trim())
        .filter(Boolean)
        .map(
          (n) =>
            regionNamed(n) ?? (places.has(n) || placeOf(n) ? regionOf(n) : n),
        ),
    ),
  ];
  const unknown = picked.filter((name) => !known.has(name));
  if (unknown.length > 0)
    return {
      error: `Unknown region ${unknown.join(", ")}. The regions are ${[...known].join(", ")}.`,
    };
  if (picked.length === 0)
    return { error: "Pick at least one region for response times." };
  if (pageDefault && picked.length === 1 && picked[0] === homeRegion())
    return { value: null };
  // In the order the regions are listed, so the stored value is stable.
  return { value: [...known].filter((n) => picked.includes(n)) };
}

/**
 * A monitor's choice as a form or the API sends it: "" or null for the
 * page's, a JSON array or comma-separated names for its own.
 */
export function monitorLatencyChoice(
  raw: string,
  available: CheckLocation[] = checkLocations(),
): { value: string[] | null } | { error: string } {
  const text = raw.trim();
  if (text === "") return { value: null };
  let names: unknown = text.split(",");
  if (/^[[{]/.test(text)) {
    try {
      names = JSON.parse(text);
    } catch {
      names = null;
    }
  }
  if (!Array.isArray(names) || names.some((n) => typeof n !== "string"))
    return { error: "latencyLocations has to be a list of region names." };
  return latencyChoice(names as string[], available, false);
}

/**
 * The regions that count toward a page's uptime, as ticked: null when all
 * are, so a region added later counts too. An error names what is wrong.
 */
export function uptimeRegionsChoice(
  names: string[],
  available: CheckLocation[] = checkLocations(),
): { value: string[] | null } | { error: string } {
  const known = available.map((l) => l.name);
  const picked = [
    ...new Set(
      names
        .map((n) => n.trim())
        .filter(Boolean)
        .map((n) => regionNamed(n) ?? n),
    ),
  ];
  const unknown = picked.filter((name) => !known.includes(name));
  if (unknown.length > 0)
    return {
      error: `Unknown region ${unknown.join(", ")}. The regions are ${known.join(", ")}.`,
    };
  if (picked.length === 0)
    return { error: "Pick at least one region for uptime." };
  if (known.every((name) => picked.includes(name))) return { value: null };
  return { value: known.filter((name) => picked.includes(name)) };
}

/** A region whose checks an owner can send to one of its places. */
export interface HomeRegion {
  region: Region;
  label: string;
  /** Its places, by name, in the order of their labels. */
  places: CheckLocation[];
}

/**
 * The regions with two places or more to run the checks, with those
 * places: this box and every prober known but the spares. A region with
 * one place has nothing to pick.
 */
export function homePlaceRegions(): HomeRegion[] {
  const names = new Set<string>([homeName(), ...turnPlaces()]);
  const byRegion = new Map<Region, string[]>();
  for (const name of names) {
    const region = name === homeName() ? homeRegion() : regionOf(name);
    byRegion.set(region, [...(byRegion.get(region) ?? []), name]);
  }
  return inRegionOrder(byRegion.keys()).flatMap((region) => {
    const places = byRegion.get(region) ?? [];
    if (places.length < 2) return [];
    return [
      {
        region,
        label: regionName(region),
        places: places
          .map((name) => ({ name, label: locationLabel(name) }))
          .sort((a, b) => a.label.localeCompare(b.label)),
      },
    ];
  });
}

/** The names in a list as a form or the API sends it: JSON, or comma separated. */
function namesIn(raw: string): string[] | null {
  let names: unknown = raw.split(",");
  if (/^[[{]/.test(raw)) {
    try {
      names = JSON.parse(raw);
    } catch {
      names = null;
    }
  }
  if (!Array.isArray(names) || names.some((n) => typeof n !== "string"))
    return null;
  return [...new Set((names as string[]).map((n) => n.trim()).filter(Boolean))];
}

/**
 * Checks a list of places and regions for home places: each one a place
 * or (with `regionsToo`) a region of `regions`, and one per region. Kept
 * in the order the regions are listed.
 */
function homeEntries(
  names: string[],
  regions: HomeRegion[],
  regionsToo: boolean,
): { value: string[] } | { error: string } {
  const places = regions.flatMap((r) => r.places.map((p) => p.name));
  const byRegion = new Map<string, string>();
  for (const name of names) {
    const asRegion = regionsToo && regions.some((r) => r.region === name);
    if (!asRegion && !places.includes(name)) {
      // A region with one place, or a place alone in its region: nothing
      // to pick between there.
      const alone = isRegion(name)
        ? regionsToo && name
        : placeOf(name) && regionOf(name);
      if (alone && !regions.some((r) => r.region === alone))
        return { error: `${regionName(alone)} has one place to check from.` };
      return {
        error: `${name} is not a place to check from. The places are ${places.join(", ")}.`,
      };
    }
    const region = asRegion ? name : regionOf(name);
    if (byRegion.has(region))
      return {
        error: `Name one place for ${regionName(region)}.`,
      };
    byRegion.set(region, name);
  }
  return {
    value: regions.flatMap((r) => {
      const name = byRegion.get(r.region);
      return name === undefined ? [] : [name];
    }),
  };
}

/**
 * The places a page's checks run from, as an owner names them: one per
 * region at most; a region left out runs from its fastest place. Null when
 * none is named. An error names what is wrong.
 */
export function homePlaceChoice(
  names: string[],
  regions: HomeRegion[] = homePlaceRegions(),
): { value: string[] | null } | { error: string } {
  const picked = namesIn(JSON.stringify(names));
  if (picked === null) return { error: "homePlaces has to be a list." };
  const entries = homeEntries(picked, regions, false);
  if ("error" in entries) return entries;
  return { value: entries.value.length === 0 ? null : entries.value };
}

/**
 * A monitor's own choice as a form or the API sends it: "" or null for
 * the page's; otherwise a JSON array or comma-separated list of places,
 * and of regions it leaves to their fastest place whatever the page names.
 * A region left out follows the page, so an empty list is the page's too.
 */
export function monitorHomeChoice(
  raw: string,
  regions: HomeRegion[] = homePlaceRegions(),
): { value: string[] | null } | { error: string } {
  const text = raw.trim();
  if (text === "") return { value: null };
  const names = namesIn(text);
  if (names === null)
    return { error: "homePlaces has to be a list of places or regions." };
  const entries = homeEntries(names, regions, true);
  if ("error" in entries) return entries;
  return { value: entries.value.length === 0 ? null : entries.value };
}

/**
 * The places named to run their regions' checks for a monitor, region by
 * region: the monitor's own entry, else the page's. A region in the
 * monitor's choice runs from its fastest place, whatever the page names.
 */
export function homePlacesFor(
  monitorChoice: string[] | null | undefined,
  pageChoice: string[] | null | undefined,
): string[] {
  const byRegion = new Map<string, string | null>();
  for (const name of pageChoice ?? [])
    if (!isRegion(name) && !byRegion.has(regionOf(name)))
      byRegion.set(regionOf(name), name);
  const mine = new Set<string>();
  for (const name of monitorChoice ?? []) {
    const region = isRegion(name) ? name : regionOf(name);
    if (mine.has(region)) continue;
    mine.add(region);
    byRegion.set(region, isRegion(name) ? null : name);
  }
  return [...byRegion.values()].filter((n): n is string => n !== null);
}

/** A region as the forms offer it: its places, and the one the page names. */
export interface HomeRegionView extends HomeRegion {
  /** The page's place there, or null for its fastest. */
  named: string | null;
}

/**
 * The regions to pick a place in, for a form: each with the page's choice
 * there. A named place no longer on offer (a prober that was removed) is
 * listed too, so the form shows what is saved.
 */
export function homeRegionViews(
  regions: HomeRegion[],
  pageChoice: string[] | null,
): HomeRegionView[] {
  return regions.map((r) => {
    const named =
      (pageChoice ?? []).find(
        (name) => !isRegion(name) && regionOf(name) === r.region,
      ) ?? null;
    const places =
      named === null || r.places.some((p) => p.name === named)
        ? r.places
        : [...r.places, { name: named, label: locationLabel(named) }];
    return { ...r, places, named };
  });
}
