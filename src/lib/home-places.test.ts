import { beforeEach, describe, expect, it } from "vitest";
import {
  getHomePlaces,
  insertCheck,
  insertRegionCheck,
  passedReadings,
  recentReadingsAt,
} from "./checks";
import {
  HOME_ABSENT_MS,
  homesFor,
  namedHomes,
  newHomeMemory,
  noteHomeReadings,
  placeOnTurn,
  type HomeNow,
  type HomeReading,
} from "./home-places";
import type { Region } from "./regions";
import { testDb } from "./test-db";
import { useTestPlaces } from "./test-places";

beforeEach(() => useTestPlaces());

const HOUR = 60 * 60_000;
// This box is Berlin; Oslo and Lisbon share Europe with it.
const EUROPE = {
  region: "europe" as Region,
  places: [null, "oslo", "lisbon"],
};
const NONE = new Map<Region, string>();

function seed(
  sqlite: ReturnType<typeof testDb>["sqlite"],
  location: string,
  ms: number,
  count: number,
  from: number,
) {
  for (let i = 0; i < count; i++)
    insertCheck(sqlite, {
      monitorId: "m1",
      ts: from + i * 60_000 + location.length,
      ok: 1,
      statusCode: 200,
      latencyMs: ms,
      error: null,
      location,
    });
}

const reading = (name: string, ms: number | null, ok = true): HomeReading => ({
  region: "europe",
  name,
  ok,
  ms,
});

describe("turns with a home place", () => {
  const home = (fixed: boolean): HomeNow => ({
    at: null,
    name: "berlin",
    fixed,
    home: "berlin",
  });

  it("gives the home five turns in six and the others the sixth in turn", () => {
    const turns = Array.from({ length: 12 }, (_, k) =>
      placeOnTurn(EUROPE.places, home(false), k),
    );
    expect(turns.filter((at) => at === null)).toHaveLength(10);
    expect(turns[5]).toBe("oslo");
    expect(turns[11]).toBe("lisbon");
  });

  it("gives a home the owner named every turn", () => {
    const turns = Array.from({ length: 12 }, (_, k) =>
      placeOnTurn(EUROPE.places, home(true), k),
    );
    expect(new Set(turns)).toEqual(new Set([null]));
  });

  it("takes the places in turn without a home", () => {
    expect(
      [0, 1, 2, 3].map((k) => placeOnTurn(EUROPE.places, undefined, k)),
    ).toEqual([null, "oslo", "lisbon", null]);
  });

  it("reads one named place per region, the first", () => {
    expect([...namedHomes(["oslo", "lisbon", "iad"])]).toEqual([
      ["europe", "oslo"],
      ["north-america", "iad"],
    ]);
    expect(namedHomes(null).size).toBe(0);
    expect(namedHomes([]).size).toBe(0);
  });
});

describe("picking and moving the home place", () => {
  it("starts at the place that read the site fastest lately, and keeps it", () => {
    const { sqlite } = testDb();
    const now = 10 * HOUR;
    seed(sqlite, "berlin", 120, 11, now - HOUR);
    seed(sqlite, "oslo", 90, 4, now - HOUR);
    seed(sqlite, "lisbon", 150, 4, now - HOUR);
    const homes = homesFor(
      sqlite,
      newHomeMemory(),
      "m1",
      [EUROPE],
      NONE,
      "berlin",
      now,
    );
    expect(homes.get("europe")).toEqual({
      at: "oslo",
      name: "oslo",
      fixed: false,
      home: "oslo",
    });
    expect(getHomePlaces(sqlite, "m1").get("europe")).toEqual({
      place: "oslo",
      since: now,
    });
    // A restart reads it back rather than picking again.
    seed(sqlite, "lisbon", 50, 11, now);
    const again = homesFor(
      sqlite,
      newHomeMemory(),
      "m1",
      [EUROPE],
      NONE,
      "berlin",
      now + HOUR,
    );
    expect(again.get("europe")?.name).toBe("oslo");
  });

  it("starts at this box when no place has read enough", () => {
    const { sqlite } = testDb();
    const homes = homesFor(
      sqlite,
      newHomeMemory(),
      "m1",
      [EUROPE],
      NONE,
      "berlin",
      HOUR,
    );
    expect(homes.get("europe")?.at).toBeNull();
    expect(homes.get("europe")?.name).toBe("berlin");
  });

  it("leaves a region with one place without a home", () => {
    const { sqlite } = testDb();
    const homes = homesFor(
      sqlite,
      newHomeMemory(),
      "m1",
      [{ region: "north-america", places: ["iad"] }],
      NONE,
      "berlin",
      HOUR,
    );
    expect(homes.size).toBe(0);
  });

  function started() {
    const { sqlite } = testDb();
    const memory = newHomeMemory();
    const now = 10 * HOUR;
    seed(sqlite, "berlin", 100, 11, now - HOUR);
    const homes = homesFor(sqlite, memory, "m1", [EUROPE], NONE, "berlin", now);
    const note = (...readings: HomeReading[]) =>
      noteHomeReadings(sqlite, memory, "m1", homes, readings, now);
    return { sqlite, memory, homes, note, now };
  }

  it("moves to a place after three readings in a row 10% or more under the home's median", () => {
    const { sqlite, note } = started();
    expect(note(reading("oslo", 90)).size).toBe(0);
    // The home's own readings in between do not break the run.
    expect(note(reading("berlin", 100)).size).toBe(0);
    expect(note(reading("oslo", 85)).size).toBe(0);
    expect([...note(reading("oslo", 89))]).toEqual([["europe", "oslo"]]);
    expect(getHomePlaces(sqlite, "m1").get("europe")?.place).toBe("oslo");
  });

  it("does not move on two in a row, on readings under 10% faster, or on a failure", () => {
    const { sqlite, note } = started();
    note(reading("oslo", 80), reading("oslo", 80));
    // 91 is 9% under: not faster, so the run starts over.
    note(reading("oslo", 91));
    note(reading("oslo", 80), reading("oslo", 80));
    note(reading("oslo", null, false));
    note(reading("oslo", 80), reading("oslo", 80));
    // Another place's run is its own.
    note(reading("lisbon", 70));
    expect(getHomePlaces(sqlite, "m1").get("europe")?.place).toBe("berlin");
  });

  it("ignores a passed reading that kept no time", () => {
    const { sqlite, note } = started();
    note(reading("oslo", 80), reading("oslo", 80));
    note(reading("oslo", null));
    note(reading("oslo", 80));
    expect(getHomePlaces(sqlite, "m1").get("europe")?.place).toBe("oslo");
  });

  it("lets the fastest other place stand in while the home is offline, and take over after a while", () => {
    const { sqlite } = testDb();
    const memory = newHomeMemory();
    const now = 10 * HOUR;
    seed(sqlite, "oslo", 80, 11, now - HOUR);
    seed(sqlite, "berlin", 100, 11, now - HOUR);
    seed(sqlite, "lisbon", 120, 11, now - HOUR);
    homesFor(sqlite, memory, "m1", [EUROPE], NONE, "berlin", now);
    const without = {
      region: "europe" as Region,
      places: [null, "lisbon"],
    };
    const away = homesFor(
      sqlite,
      memory,
      "m1",
      [without],
      NONE,
      "berlin",
      now + 60_000,
    );
    expect(away.get("europe")).toEqual({
      at: null,
      name: "berlin",
      fixed: false,
      home: "oslo",
    });
    expect(getHomePlaces(sqlite, "m1").get("europe")?.place).toBe("oslo");
    const gone = homesFor(
      sqlite,
      memory,
      "m1",
      [without],
      NONE,
      "berlin",
      now + 60_000 + HOME_ABSENT_MS,
    );
    expect(gone.get("europe")?.home).toBe("berlin");
    expect(getHomePlaces(sqlite, "m1").get("europe")?.place).toBe("berlin");
  });

  it("runs every turn from a place the owner named, and never moves it", () => {
    const { sqlite } = testDb();
    const memory = newHomeMemory();
    const now = 10 * HOUR;
    seed(sqlite, "oslo", 50, 11, now - HOUR);
    seed(sqlite, "lisbon", 200, 11, now - HOUR);
    const named = new Map<Region, string>([["europe", "lisbon"]]);
    const homes = homesFor(
      sqlite,
      memory,
      "m1",
      [EUROPE],
      named,
      "berlin",
      now,
    );
    expect(homes.get("europe")).toEqual({
      at: "lisbon",
      name: "lisbon",
      fixed: true,
      home: "lisbon",
    });
    const moved = noteHomeReadings(
      sqlite,
      memory,
      "m1",
      homes,
      [reading("oslo", 50), reading("oslo", 50), reading("oslo", 50)],
      now,
    );
    expect(moved.size).toBe(0);
    expect(getHomePlaces(sqlite, "m1").size).toBe(0);
    // Offline, the fastest of the others runs its turns, still every one.
    const away = homesFor(
      sqlite,
      memory,
      "m1",
      [{ region: "europe", places: [null, "oslo"] }],
      named,
      "berlin",
      now,
    );
    expect(away.get("europe")).toEqual({
      at: "oslo",
      name: "oslo",
      fixed: true,
      home: "lisbon",
    });
  });
});

describe("standing in and the readings behind it", () => {
  it("keeps the same place standing in while the home is offline", () => {
    const { sqlite } = testDb();
    const memory = newHomeMemory();
    const now = 10 * HOUR;
    seed(sqlite, "oslo", 80, 11, now - HOUR);
    seed(sqlite, "berlin", 100, 11, now - HOUR);
    seed(sqlite, "lisbon", 101, 11, now - HOUR);
    homesFor(sqlite, memory, "m1", [EUROPE], NONE, "berlin", now);
    const without = {
      region: "europe" as Region,
      places: [null, "lisbon"],
    };
    const first = homesFor(
      sqlite,
      memory,
      "m1",
      [without],
      NONE,
      "berlin",
      now + 60_000,
    );
    expect(first.get("europe")?.name).toBe("berlin");
    // Lisbon reads a little faster now: Berlin still stands in.
    noteHomeReadings(
      sqlite,
      memory,
      "m1",
      first,
      Array.from({ length: 11 }, () => reading("lisbon", 90)),
      now + 60_000,
    );
    const later = homesFor(
      sqlite,
      memory,
      "m1",
      [without],
      NONE,
      "berlin",
      now + 120_000,
    );
    expect(later.get("europe")?.name).toBe("berlin");
  });

  it("gives a place that failed no credit for the time of the place that got through", () => {
    const { sqlite } = testDb();
    insertCheck(sqlite, {
      monitorId: "m1",
      ts: HOUR,
      ok: 1,
      statusCode: 200,
      latencyMs: 40,
      error: null,
      location: "lisbon",
      remoteOk: 1,
      remoteLatencyMs: 40,
      remoteLocation: "oslo",
      firstError: "timeout",
    });
    // The same in another region's row of a run.
    insertRegionCheck(sqlite, {
      monitorId: "m1",
      ts: 2 * HOUR,
      region: "europe",
      location: "lisbon",
      ok: 1,
      statusCode: 200,
      latencyMs: 45,
      error: null,
      remoteOk: 1,
      remoteLatencyMs: 45,
      remoteLocation: "oslo",
    });
    expect(recentReadingsAt(sqlite, "m1", "lisbon", 0, 11)).toEqual([]);
    expect(recentReadingsAt(sqlite, "m1", "oslo", 0, 11)).toEqual([45, 40]);
  });

  it("keeps another region's reading from a place off its turn out of response time", () => {
    const { sqlite } = testDb();
    insertCheck(sqlite, {
      monitorId: "m1",
      ts: HOUR,
      ok: 0,
      statusCode: 500,
      latencyMs: 30,
      error: "unexpected status 500",
      location: "iad",
    });
    for (const [region, location, counted] of [
      ["europe", "lisbon", 0],
      ["asia", "sin", undefined],
    ] as const)
      insertRegionCheck(sqlite, {
        monitorId: "m1",
        ts: HOUR,
        region,
        location,
        ok: 1,
        statusCode: 200,
        latencyMs: 60,
        error: null,
        latencyCounted: counted,
      });
    const read = passedReadings(sqlite, "m1", 0, 2 * HOUR);
    expect(read.find((r) => r.location === "lisbon")?.counted).toBe(false);
    // A row from before home places says nothing: its region decides.
    expect(read.find((r) => r.location === "sin")?.counted).toBeUndefined();
  });
});
