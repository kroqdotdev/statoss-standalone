import { beforeEach, describe, expect, it } from "vitest";
import type { PlaceLine } from "./queries";
import { regionSeries, regionViews } from "./region-views";
import type { RegionTimes } from "./response-times";
import type { Region } from "./regions";
import { useTestPlaces } from "./test-places";

beforeEach(() => useTestPlaces());

/** A place's verdicts over two buckets. */
function line(
  location: string,
  up: [number, number],
  down = [0, 0],
  outage = [0, 0],
): PlaceLine {
  return { location, up, down, outage };
}

const LINES = [
  line("oslo", [5, 5]),
  line("berlin", [5, 4], [0, 1]),
  line("iad", [5, 5]),
  line("sjc", [1, 1]),
];

const TIMES = new Map<Region, RegionTimes>([
  [
    "europe",
    {
      series: [100, 104],
      medianMs: 102,
      speedPlace: "oslo",
    },
  ],
  [
    "north-america",
    {
      series: [400, null],
      medianMs: 400,
      speedPlace: null,
    },
  ],
]);

describe("regionViews", () => {
  it("adds up each region's places into its lane, with its response times", () => {
    const views = regionViews(LINES, TIMES);
    expect(views.map((v) => v.region)).toEqual(["europe", "north-america"]);
    const [europe, america] = views;
    expect(europe).toMatchObject({
      name: "Europe",
      places: ["Berlin, Germany", "Oslo, Norway"],
      up: [10, 9],
      down: [0, 1],
      latency: [100, 104],
      medianMs: 102,
      speedPlace: "Oslo, Norway",
    });
    expect(america).toMatchObject({
      short: "N. America",
      up: [6, 6],
      speedPlace: null,
    });
  });

  it("gives one region alone no lane: it is the strip", () => {
    expect(regionViews([line("oslo", [5, 5])], TIMES)).toEqual([]);
  });

  it("draws a lane without response times when there are none", () => {
    const [europe] = regionViews(LINES);
    expect(europe.latency).toEqual([null, null]);
    expect(europe.medianMs).toBeNull();
  });
});

describe("regionSeries", () => {
  it("takes the median of each run of buckets", () => {
    expect(regionSeries([100, 300, 200, null, null, null], 2)).toEqual([
      200,
      null,
    ]);
    expect(regionSeries([100, 120], 72)).toEqual([100, 120]);
  });
});
