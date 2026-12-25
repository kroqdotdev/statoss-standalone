import type Database from "better-sqlite3";
import {
  getHomePlaces,
  recentReadingsAt,
  setHomePlace,
  type StoredHome,
} from "./checks";
import { median } from "./response-times";
import { regionOf, type Region } from "./regions";

/*
 * Each region a monitor is checked from runs its turns from one place, its
 * home place, so its response times come from one route to the site:
 *
 * - The owner can name it (status_page.home_places, monitor.home_places).
 *   It then runs every turn there; the others look again at a failure or
 *   a slow reading, and stand in while it is offline.
 * - Left to the fastest, it is picked from the places' recent readings,
 *   runs five turns in six, and the others take the sixth in turn. Another
 *   place takes over when three of its readings in a row, its turns and
 *   its second looks, were each 10% or more under the home's median.
 *
 * A region with one place has no home place: that place runs its turns.
 */

/** The home place's turns of each HOME_CYCLE, when it is left to the fastest. */
export const HOME_TURNS = 5;
export const HOME_CYCLE = 6;
/** Faster readings in a row from one other place that make it the home. */
export const SWITCH_STREAK = 3;
/** A reading is faster at this share of the home's median or under. */
export const SWITCH_SHARE = 0.9;
/** The home's median is over its last this many readings. */
export const HOME_WINDOW = 11;
/** Readings a place needs before its median is compared. */
export const HOME_LEAST = 3;
/** How long the home may be offline before the fastest online place takes over. */
export const HOME_ABSENT_MS = 30 * 60_000;
/** How far back a place's readings are looked up when a process starts. */
const LOOKBACK_MS = 3 * 24 * 60 * 60_000;

/** A place in a region's list: a prober's name, or null for this box. */
export type At = string | null;

/** Who runs a region's turns in a run. */
export interface HomeNow {
  /** The place, as the region's list has it. */
  at: At;
  /** Its name, as its readings carry it. */
  name: string;
  /** The owner named the home: it runs every turn, and nothing moves it. */
  fixed: boolean;
  /** The home kept (or named) for the region, which `name` may stand in for. */
  home: string;
}

/** What the scheduler remembers of home places between runs. */
export interface HomeMemory {
  /** Per monitor: its stored homes, read once a process. */
  stored: Map<string, Map<string, StoredHome>>;
  /** Per monitor and place: its recent response times, oldest first. */
  recent: Map<string, number[]>;
  /** Per monitor and region: each other place's faster readings in a row. */
  streaks: Map<string, Map<string, number>>;
  /** Per monitor and region: when its home was last online. */
  seen: Map<string, number>;
  /**
   * Per monitor and region: the place standing in while its home is
   * offline, kept until the home is back or another takes over, so two
   * places alike do not swap from run to run.
   */
  standIn: Map<string, string>;
}

export function newHomeMemory(): HomeMemory {
  return {
    stored: new Map(),
    recent: new Map(),
    streaks: new Map(),
    seen: new Map(),
    standIn: new Map(),
  };
}

const key = (...parts: string[]) => parts.join("\0");

/**
 * The places an owner named, by region: the monitor's choice, else its
 * page's. An empty list or null names none.
 */
export function namedHomes(choice: string[] | null): Map<Region, string> {
  const named = new Map<Region, string>();
  for (const place of choice ?? []) {
    const region = regionOf(place);
    if (!named.has(region)) named.set(region, place);
  }
  return named;
}

/** A place's recent response times, read from its checks the first time. */
function recentOf(
  sqlite: Database.Database,
  memory: HomeMemory,
  monitorId: string,
  place: string,
  now: number,
): number[] {
  const k = key(monitorId, place);
  let list = memory.recent.get(k);
  if (!list) {
    list = recentReadingsAt(
      sqlite,
      monitorId,
      place,
      now - LOOKBACK_MS,
      HOME_WINDOW,
    ).reverse();
    memory.recent.set(k, list);
  }
  return list;
}

/** A place's median over its recent readings, or null with too few. */
function recentMedian(list: number[]): number | null {
  return list.length >= HOME_LEAST ? median(list) : null;
}

/**
 * The fastest of `names` by their recent readings, or the first of them
 * (this box, then the order the region lists them in) when none has read
 * enough yet.
 */
function fastestOf(
  sqlite: Database.Database,
  memory: HomeMemory,
  monitorId: string,
  names: string[],
  now: number,
): string {
  let best = names[0];
  let bestMs = Infinity;
  for (const name of names) {
    const ms = recentMedian(recentOf(sqlite, memory, monitorId, name, now));
    if (ms !== null && ms < bestMs) {
      best = name;
      bestMs = ms;
    }
  }
  return best;
}

function storedOf(
  sqlite: Database.Database,
  memory: HomeMemory,
  monitorId: string,
): Map<string, StoredHome> {
  let stored = memory.stored.get(monitorId);
  if (!stored) {
    stored = getHomePlaces(sqlite, monitorId);
    memory.stored.set(monitorId, stored);
  }
  return stored;
}

function keep(
  sqlite: Database.Database,
  memory: HomeMemory,
  monitorId: string,
  region: string,
  home: StoredHome,
): void {
  try {
    setHomePlace(sqlite, monitorId, region, home);
  } catch (err) {
    // Deleted while it ran: the run ends without its row too.
    console.warn(`[home-places] ${monitorId}: ${String(err)}`);
  }
  storedOf(sqlite, memory, monitorId).set(region, home);
  memory.streaks.delete(key(monitorId, region));
  memory.standIn.delete(key(monitorId, region));
}

/** The place standing in for an offline home: the one already, else the fastest. */
function standInOf(
  sqlite: Database.Database,
  memory: HomeMemory,
  monitorId: string,
  regionKey: string,
  names: string[],
  now: number,
): string {
  const kept = memory.standIn.get(regionKey);
  if (kept !== undefined && names.includes(kept)) return kept;
  const fastest = fastestOf(sqlite, memory, monitorId, names, now);
  memory.standIn.set(regionKey, fastest);
  return fastest;
}

/**
 * Who runs each region's turns this run, for the regions with two places
 * or more. `here` is this box's name, which its null entry stands for.
 */
export function homesFor(
  sqlite: Database.Database,
  memory: HomeMemory,
  monitorId: string,
  regions: Array<{ region: Region; places: At[] }>,
  named: Map<Region, string>,
  here: string,
  now: number,
): Map<Region, HomeNow> {
  const homes = new Map<Region, HomeNow>();
  for (const { region, places } of regions) {
    if (places.length < 2) continue;
    const names = places.map((at) => at ?? here);
    const atOf = (name: string): At => places[names.indexOf(name)] ?? null;
    const regionKey = key(monitorId, region);
    const choice = named.get(region);
    if (choice !== undefined) {
      // Named by the owner: it, or while it is offline the fastest of the
      // others, runs every turn.
      if (names.includes(choice)) memory.standIn.delete(regionKey);
      const name = names.includes(choice)
        ? choice
        : standInOf(sqlite, memory, monitorId, regionKey, names, now);
      homes.set(region, { at: atOf(name), name, fixed: true, home: choice });
      continue;
    }
    const stored = storedOf(sqlite, memory, monitorId).get(region);
    if (stored && names.includes(stored.place)) {
      memory.seen.set(regionKey, now);
      memory.standIn.delete(regionKey);
      homes.set(region, {
        at: atOf(stored.place),
        name: stored.place,
        fixed: false,
        home: stored.place,
      });
      continue;
    }
    // Offline for a while, as a restarting prober is: the fastest of the
    // others stands in. Gone for longer, or none kept yet, that one takes
    // over.
    const fastest = standInOf(sqlite, memory, monitorId, regionKey, names, now);
    if (stored) {
      const seen = memory.seen.get(regionKey) ?? now;
      memory.seen.set(regionKey, seen);
      if (now - seen < HOME_ABSENT_MS) {
        homes.set(region, {
          at: atOf(fastest),
          name: fastest,
          fixed: false,
          home: stored.place,
        });
        continue;
      }
    }
    keep(sqlite, memory, monitorId, region, { place: fastest, since: now });
    memory.seen.set(regionKey, now);
    homes.set(region, {
      at: atOf(fastest),
      name: fastest,
      fixed: false,
      home: fastest,
    });
  }
  return homes;
}

/**
 * The place whose turn it is in a region on its `k`th turn: the home on
 * HOME_TURNS of each HOME_CYCLE and the others in turn on the rest, or the
 * home on every turn when the owner named it. Without a home, the places
 * in turn.
 */
export function placeOnTurn(
  places: At[],
  home: HomeNow | undefined,
  k: number,
): At {
  if (!home) return places[k % places.length];
  if (home.fixed || k % HOME_CYCLE < HOME_TURNS) return home.at;
  const others = places.filter((p) => p !== home.at);
  if (others.length === 0) return home.at;
  return others[Math.floor(k / HOME_CYCLE) % others.length];
}

/** One reading taken in a region this run, for the home's record. */
export interface HomeReading {
  region: Region;
  /** The place's name. */
  name: string;
  ok: boolean;
  /** Null when it kept no time (the web process stood in for a prober). */
  ms: number | null;
}

/**
 * Notes this run's readings: each place's recent times, and each other
 * place's faster readings in a row against the home's median. A failure,
 * or a reading not faster, ends its run; one with no time says nothing.
 * The third in a row makes it the home. Returns the regions whose home
 * moved, with the place that took over.
 */
export function noteHomeReadings(
  sqlite: Database.Database,
  memory: HomeMemory,
  monitorId: string,
  homes: Map<Region, HomeNow>,
  readings: HomeReading[],
  now: number,
): Map<Region, string> {
  const moved = new Map<Region, string>();
  for (const r of readings) {
    const home = homes.get(r.region);
    if (!home) continue;
    if (r.ms === null && r.ok) continue;
    // The home's median before this reading joins its own list.
    const homeMs =
      home.fixed || r.name === home.home || moved.has(r.region)
        ? null
        : recentMedian(recentOf(sqlite, memory, monitorId, home.home, now));
    if (r.ok && r.ms !== null) {
      const list = recentOf(sqlite, memory, monitorId, r.name, now);
      list.push(r.ms);
      if (list.length > HOME_WINDOW) list.shift();
    }
    if (homeMs === null) continue;
    const regionKey = key(monitorId, r.region);
    let streaks = memory.streaks.get(regionKey);
    if (!streaks) {
      streaks = new Map();
      memory.streaks.set(regionKey, streaks);
    }
    const faster = r.ok && r.ms !== null && r.ms <= SWITCH_SHARE * homeMs;
    const run = faster ? (streaks.get(r.name) ?? 0) + 1 : 0;
    streaks.set(r.name, run);
    if (run >= SWITCH_STREAK) {
      keep(sqlite, memory, monitorId, r.region, { place: r.name, since: now });
      memory.seen.set(regionKey, now);
      moved.set(r.region, r.name);
    }
  }
  return moved;
}
