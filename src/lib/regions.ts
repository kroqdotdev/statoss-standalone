/**
 * Where checks run from. A place is one prober: a box, a container, or a
 * Fly.io machine named after its region code. Every place belongs to a
 * region, and regions are what visitors, incidents and alerts talk about:
 * "down from North America", with the places in the detail.
 *
 * The six continents are there from the start, and so are Fly.io's region
 * codes, so a machine there needs no setup. Any other place says which
 * region it is in when it polls (PROBER_REGION, PROBER_LABEL) or is named
 * in the configuration, and a region can be any name: "Office" is one.
 */

export type Region = string;

/** The regions there from the start, in the order they are listed. */
export const REGIONS: readonly Region[] = [
  "europe",
  "north-america",
  "south-america",
  "africa",
  "asia",
  "oceania",
];

const REGION_NAMES: Record<string, string> = {
  europe: "Europe",
  "north-america": "North America",
  "south-america": "South America",
  africa: "Africa",
  asia: "Asia",
  oceania: "Oceania",
};

export interface Place {
  /** The prober's name. */
  code: string;
  /** The place as visitors know it: "Helsinki, Finland". */
  label: string;
  region: Region;
}

/** Fly.io's regions, by code. */
export const FLY_PLACES: readonly Place[] = [
  { code: "ams", label: "Amsterdam, Netherlands", region: "europe" },
  { code: "arn", label: "Stockholm, Sweden", region: "europe" },
  { code: "cdg", label: "Paris, France", region: "europe" },
  { code: "fra", label: "Frankfurt, Germany", region: "europe" },
  { code: "lhr", label: "London, UK", region: "europe" },
  { code: "dfw", label: "Dallas, USA", region: "north-america" },
  { code: "ewr", label: "Secaucus, USA", region: "north-america" },
  { code: "iad", label: "Ashburn, USA", region: "north-america" },
  { code: "lax", label: "Los Angeles, USA", region: "north-america" },
  { code: "ord", label: "Chicago, USA", region: "north-america" },
  { code: "sjc", label: "San Jose, USA", region: "north-america" },
  { code: "yyz", label: "Toronto, Canada", region: "north-america" },
  { code: "gru", label: "São Paulo, Brazil", region: "south-america" },
  { code: "jnb", label: "Johannesburg, South Africa", region: "africa" },
  { code: "bom", label: "Mumbai, India", region: "asia" },
  { code: "nrt", label: "Tokyo, Japan", region: "asia" },
  { code: "sin", label: "Singapore", region: "asia" },
  { code: "syd", label: "Sydney, Australia", region: "oceania" },
];

/** What the configuration says about a place, which beats what it says itself. */
export interface PlaceOverride {
  label?: string;
  region?: Region;
}

interface Registry {
  places: Map<string, Place>;
  overrides: Map<string, PlaceOverride>;
  /** Names given to regions that are not continents, by key. */
  regions: Map<string, string>;
  /** The region of a place nobody has said anything about. */
  home: Region;
}

// On globalThis: the scheduler and the routes each load their own copy.
const globals = globalThis as { __statossPlaces?: Registry };

function registry(): Registry {
  return (globals.__statossPlaces ??= {
    places: new Map(),
    overrides: new Map(),
    regions: new Map(),
    home: "europe",
  });
}

const FLY = new Map(FLY_PLACES.map((p) => [p.code, p]));

/** "South Office" as a region's key: "south-office". */
export function regionKey(name: string): Region {
  const key = name
    .trim()
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return key;
}

/** What a region is called. One nobody named reads as its key. */
export function regionName(region: Region): string {
  return REGION_NAMES[region] ?? registry().regions.get(region) ?? region;
}

/** The shorter name where a region labels a narrow row. */
export function regionShortName(region: Region): string {
  if (region === "north-america") return "N. America";
  if (region === "south-america") return "S. America";
  return regionName(region);
}

/** Every region: the continents, then the ones places have named. */
export function allRegions(): Region[] {
  return [...REGIONS, ...registry().regions.keys()];
}

export function isRegion(value: unknown): value is Region {
  return (
    typeof value === "string" &&
    (REGIONS.includes(value) || registry().regions.has(value))
  );
}

/** Notes a region by the name someone gave it, and returns its key. */
export function registerRegion(name: string): Region | null {
  const key = regionKey(name);
  if (key === "") return null;
  if (!REGIONS.includes(key)) registry().regions.set(key, name.trim());
  return key;
}

/** Notes a place: one that polled, or one the configuration names. */
export function registerPlace(place: Place): void {
  registry().places.set(place.code, place);
}

/**
 * Notes what the configuration says a place is called or where it is
 * (LOCATION_LABELS, LOCATION_REGIONS, config.yaml). It wins over what the
 * prober says and over the dashboard.
 */
export function overridePlace(code: string, override: PlaceOverride): void {
  const held = registry().overrides.get(code) ?? {};
  registry().overrides.set(code, { ...held, ...override });
}

/** Forgets a place, or with no name all of them (for tests). */
export function forgetPlace(code?: string): void {
  if (code === undefined) globals.__statossPlaces = undefined;
  else registry().places.delete(code);
}

/** Sets the region of this server and of places that say nothing. */
export function setHomeRegion(region: Region): void {
  registry().home = region;
}

/** The region of this server's own readings. */
export function homeRegionKey(): Region {
  return registry().home;
}

/** The places noted so far, in no order that means anything. */
export function knownPlaces(): Place[] {
  return [...registry().places.keys()].map((code) => placeOf(code)!);
}

/** What this process knows of places, as another can take it over. */
export interface KnownPlacesSnapshot {
  places: Place[];
  /** Key and name of each region that is not a continent. */
  regions: Array<[string, string]>;
  home: Region;
}

/** The registry for the browser, which cannot read the server's. */
export function placesSnapshot(): KnownPlacesSnapshot {
  const r = registry();
  return {
    places: [...new Set([...r.places.keys(), ...r.overrides.keys()])].map(
      (code) => placeOf(code)!,
    ),
    regions: [...r.regions],
    home: r.home,
  };
}

/** Takes over what another process knew, in place of what was held. */
export function knowPlaces(known: KnownPlacesSnapshot): void {
  globals.__statossPlaces = {
    places: new Map(known.places.map((p) => [p.code, p])),
    overrides: new Map(),
    regions: new Map(known.regions),
    home: known.home,
  };
}

export function placeOf(code: string | null | undefined): Place | undefined {
  if (!code) return undefined;
  const r = registry();
  const place = r.places.get(code) ?? FLY.get(code);
  const over = r.overrides.get(code);
  if (!over) return place;
  return {
    code,
    label: over.label ?? place?.label ?? code,
    region: over.region ?? place?.region ?? r.home,
  };
}

/**
 * The region a place's readings belong to. A name nobody has said anything
 * about (this server without a prober of its own) is in the home region.
 */
export function regionOf(code: string | null | undefined): Region {
  return placeOf(code)?.region ?? registry().home;
}

/** Regions in the order they are listed, from a set of them. */
export function inRegionOrder(regions: Iterable<string>): Region[] {
  const set = new Set(regions);
  const known = allRegions().filter((r) => set.has(r));
  return [...known, ...[...set].filter((r) => !known.includes(r)).sort()];
}

/** "Europe", "Europe and Asia", "Europe, North America and Asia". */
export function regionList(regions: Iterable<string>): string {
  const names = inRegionOrder(regions).map(regionName);
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}
