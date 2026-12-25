import { beforeEach, describe, expect, it } from "vitest";
import {
  hoursOf,
  median,
  periodQuantile,
  quantile,
  rawResponseTimes,
  rollupResponseTimes,
  windowFigures,
  type PlacePeriod,
  type Reading,
} from "./response-times";
import { useTestPlaces } from "./test-places";

beforeEach(() => useTestPlaces());

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.UTC(2026, 8, 30, 0);
/** A day of five-minute bars, as the 24-hour range has them. */
const DAY_GRID = { start: START, bucketMs: 5 * MINUTE, buckets: 288 };
const everywhere = () => true;

/** A reading every `every` minutes from `place`, from `from` for `count` of them. */
function readings(
  place: string,
  ms: number | ((i: number) => number),
  { from = START, every = 3, count = 480 } = {},
): Reading[] {
  return Array.from({ length: count }, (_, i) => ({
    ts: from + i * every * MINUTE,
    location: place,
    ms: typeof ms === "number" ? ms : ms(i),
  }));
}

describe("medians and percentiles", () => {
  it("takes the nearest rank", () => {
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2);
    expect(quantile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 0.95)).toBe(100);
    expect(median([300, 100, 200])).toBe(200);
    expect(median([])).toBeNull();
  });

  it("gives alike periods their own median and 95th percentile", () => {
    const periods = [
      { n: 60, p50: 100, p95: 180 },
      { n: 60, p50: 100, p95: 180 },
    ];
    expect(periodQuantile(periods, 0.5)).toBeCloseTo(100, 1);
    expect(periodQuantile(periods, 0.95)).toBeCloseTo(180, 1);
  });

  it("keeps the tail of a period whose median was 0 ms", () => {
    const lan = [{ n: 60, p50: 0, p95: 3 }];
    expect(Math.round(periodQuantile(lan, 0.5) ?? -1)).toBe(0);
    expect(periodQuantile(lan, 0.95)).toBeCloseTo(3, 1);
    // All 0 ms: nothing to keep, and the answer is still 0.
    expect(periodQuantile([{ n: 60, p50: 0, p95: 0 }], 0.95)).toBe(0);
  });

  it("puts unlike periods' median between theirs, nearer the one with more readings", () => {
    const mid = periodQuantile(
      [
        { n: 90, p50: 100, p95: 150 },
        { n: 30, p50: 200, p95: 300 },
      ],
      0.5,
    );
    expect(mid).toBeGreaterThan(100);
    expect(mid).toBeLessThan(150);
    expect(periodQuantile([], 0.5)).toBeNull();
  });

  it("groups readings into each place's hours", () => {
    const hours = hoursOf([
      { ts: START, location: "oslo", ms: 100 },
      { ts: START + MINUTE, location: "oslo", ms: 300 },
      { ts: START + 2 * MINUTE, location: "oslo", ms: 200 },
      { ts: START + HOUR, location: "oslo", ms: 50 },
    ]);
    expect(hours).toEqual([
      { ts: START, location: "oslo", n: 3, p50: 200, p95: 300 },
      { ts: START + HOUR, location: "oslo", n: 1, p50: 50, p95: 50 },
    ]);
  });
});

describe("a region levelled to its fastest shared place", () => {
  it("puts Berlin and Lisbon on Oslo's level when Oslo reads the site fastest", () => {
    const times = rawResponseTimes(
      [
        ...readings("oslo", 100),
        ...readings("berlin", 200, { from: START + MINUTE }),
        ...readings("lisbon", 120, { from: START + 2 * MINUTE }),
      ],
      DAY_GRID,
      everywhere,
    );
    expect(times.medianMs).toBe(100);
    expect(times.p95Ms).toBe(100);
    expect(times.buckets.every((b) => b.ms === 100)).toBe(true);
    expect(times.counted.get("europe")).toEqual({
      speedPlace: "oslo",
    });
    expect(times.regions.get("europe")?.speedPlace).toBe("oslo");
  });

  it("compares places over the hours both read, so one that joined late is not judged on a quieter morning", () => {
    // Oslo and Berlin read all day; Lisbon joins at noon, when
    // everything is half again as slow, and reads a little faster than
    // Oslo from then on.
    const noon = START + 12 * HOUR;
    const slower = (ts: number, ms: number) => (ts >= noon ? ms * 1.5 : ms);
    const all = [
      ...readings("oslo", 100),
      ...readings("berlin", 200, { from: START + MINUTE }),
    ].map((r) => ({ ...r, ms: slower(r.ts, r.ms) }));
    all.push(
      ...readings("lisbon", 140, { from: noon + 2 * MINUTE, count: 240 }),
    );
    const times = rawResponseTimes(all, DAY_GRID, everywhere);
    // On whole-day medians Oslo (100) would beat Lisbon (140).
    expect(times.regions.get("europe")?.speedPlace).toBe("lisbon");
  });

  describe("compared over the week before", () => {
    /** A place's hours over the week before the day, all reading `p50`. */
    function weekBefore(place: string, p50: number, count = 168) {
      return Array.from({ length: count }, (_, i) => ({
        ts: START - (i + 1) * HOUR,
        location: place,
        n: 20,
        p50,
        p95: p50,
      }));
    }
    const week = (count = 168) => [
      ...weekBefore("oslo", 200, count),
      ...weekBefore("berlin", 160, count),
      ...weekBefore("lisbon", 240, count),
    ];
    // Berlin reads 160 against Oslo's 200 and Lisbon's 240,
    // until its route doubles its time ten hours into the day, for the
    // fourteen hours left. The site itself does not change.
    const day = [
      ...readings("oslo", 200),
      ...readings("berlin", (i) => (i < 200 ? 160 : 320), {
        from: START + MINUTE,
      }),
      ...readings("lisbon", 240, { from: START + 2 * MINUTE }),
    ];

    it("keeps a day on its level when one place's route changes for most of it", () => {
      const times = rawResponseTimes(day, DAY_GRID, everywhere, week());
      expect(times.counted.get("europe")?.speedPlace).toBe("berlin");
      expect(times.medianMs).toBe(160);
      expect(times.buckets.every((b) => b.ms === 160)).toBe(true);
      // Compared over the day itself, the comparison turns over once the
      // change has lasted half the day: Oslo becomes the fastest, and the
      // whole day, its morning included, is drawn again at 200.
      const turned = rawResponseTimes(day, DAY_GRID, everywhere);
      expect(turned.counted.get("europe")?.speedPlace).toBe("oslo");
      expect(turned.buckets[12].ms).toBe(200);
    });

    it("compares over the day itself when the week before has under a day both read", () => {
      const times = rawResponseTimes(day, DAY_GRID, everywhere, week(23));
      expect(times.counted.get("europe")?.speedPlace).toBe("oslo");
      expect(times.buckets[12].ms).toBe(200);
    });

    it("compares the whole region over the day itself when one place was not there the week before", () => {
      // Berlin, the yardstick, halves its time today; Oslo is new.
      const baseline = [
        ...weekBefore("berlin", 100),
        ...weekBefore("lisbon", 80),
      ];
      const today = [
        ...readings("berlin", 50),
        ...readings("lisbon", 80, { from: START + MINUTE }),
        ...readings("oslo", 70, { from: START + 2 * MINUTE }),
      ];
      const times = rawResponseTimes(today, DAY_GRID, everywhere, baseline);
      // Mixed, Lisbon's weekly ratio and Oslo's daily one would put
      // the region at 40 ms, under anything any place read.
      expect(times.medianMs).toBe(50);
      expect(times.counted.get("europe")?.speedPlace).toBe("berlin");
    });

    it("gives the window's figures and the rollups the same comparison", () => {
      expect(
        windowFigures(
          day,
          everywhere,
          START,
          START + DAY_GRID.buckets * 5 * MINUTE,
          week(),
        ).medianMs,
      ).toBe(160);
      const hour = (location: string, p50: number) => ({
        ts: START,
        location,
        n: 20,
        p50,
        p95: p50,
      });
      const times = rollupResponseTimes(
        [hour("oslo", 200), hour("berlin", 320), hour("lisbon", 240)],
        { start: START, bucketMs: HOUR, buckets: 1 },
        everywhere,
        week(),
      );
      expect(times.counted.get("europe")?.speedPlace).toBe("berlin");
      expect(times.medianMs).toBe(160);
    });
  });

  it("counts a region too young to compare as it reads", () => {
    const times = rawResponseTimes(
      [
        { ts: START, location: "oslo", ms: 100 },
        { ts: START + MINUTE, location: "berlin", ms: 200 },
        { ts: START + 2 * MINUTE, location: "berlin", ms: 200 },
      ],
      DAY_GRID,
      everywhere,
    );
    expect(times.regions.get("europe")?.speedPlace).toBeNull();
    // Not levelled to Oslo's hundred.
    expect(times.medianMs).toBe(200);
    expect(times.buckets[0].ms).toBe(200);
  });
});

describe("steady bars", () => {
  it("draws 150, 350, 210 and 90 in turn as the median of the readings around each bar", () => {
    const cycle = [150, 350, 210, 90];
    const times = rawResponseTimes(
      readings("oslo", (i) => cycle[i % 4], { every: 1, count: 1440 }),
      DAY_GRID,
      everywhere,
    );
    const bars = times.buckets.flatMap((b) => b.ms ?? []);
    expect(bars).toHaveLength(288);
    expect(bars.every((ms) => ms === 150 || ms === 210)).toBe(true);
    expect(times.medianMs).toBe(150);
    expect(times.p95Ms).toBe(350);
  });

  it("keeps a region's last readings for a few bars when it has none newer", () => {
    const times = rawResponseTimes(
      readings("oslo", 100, { every: 10, count: 144 }),
      DAY_GRID,
      everywhere,
    );
    expect(times.buckets.every((b) => b.ms === 100)).toBe(true);
    // Only the bars with a reading of their own carry its weight.
    expect(times.buckets.filter((b) => b.n > 0)).toHaveLength(144);
    const quiet = rawResponseTimes(
      readings("oslo", 100, { count: 1 }),
      DAY_GRID,
      everywhere,
    );
    expect(quiet.buckets.slice(0, 5).map((b) => b.ms)).toEqual([
      100,
      100,
      100,
      100,
      null,
    ]);
  });

  it("keeps a region that reads every half hour on the strip between its readings", () => {
    const times = rawResponseTimes(
      readings("oslo", 100, { every: 30, count: 48 }),
      DAY_GRID,
      everywhere,
    );
    expect(times.buckets.every((b) => b.ms === 100)).toBe(true);
  });

  it("takes a reading of 0 ms as 1 when comparing places", () => {
    const times = rawResponseTimes(
      [
        ...readings("oslo", 0),
        ...readings("berlin", 40, { from: START + MINUTE }),
      ],
      DAY_GRID,
      everywhere,
    );
    expect(times.regions.get("europe")?.speedPlace).toBe("oslo");
    expect(times.medianMs).toBeLessThanOrEqual(1);
    expect(times.p95Ms).toBeLessThanOrEqual(1);
  });

  it("counts a reading as it counted when it was taken, where it says", () => {
    const times = rawResponseTimes(
      [
        ...readings("oslo", 100),
        {
          ts: START + 30 * MINUTE,
          location: "oslo",
          ms: 900,
          counted: false,
        },
        { ts: START + 31 * MINUTE, location: "iad", ms: 300, counted: true },
      ],
      DAY_GRID,
      (l) => l !== "iad",
    );
    // Oslo's 480 and Ashburn's one; the 900 did not count.
    expect(times.n).toBe(481);
    expect(times.medianMs).toBe(200);
    expect([...times.counted.keys()]).toEqual(["europe", "north-america"]);
  });

  it("draws a region's home place alone and names it", () => {
    // Berlin is home, read every 3 minutes; Oslo and Lisbon
    // take a turn now and then and do not count.
    const times = rawResponseTimes(
      [
        ...readings("berlin", 120).map((r) => ({ ...r, counted: true })),
        ...readings("oslo", 300, { every: 36, count: 40 }).map((r) => ({
          ...r,
          counted: false,
        })),
        ...readings("lisbon", 60, { every: 36, count: 40 }).map((r) => ({
          ...r,
          counted: false,
        })),
      ],
      DAY_GRID,
      everywhere,
    );
    expect(times.medianMs).toBe(120);
    expect(times.n).toBe(480);
    expect(times.counted.get("europe")).toEqual({
      speedPlace: "berlin",
    });
  });

  it("draws a home that took over during the range at once, levelled with the one before", () => {
    // Oslo read at 80 against Berlin's 120 all day, and took over
    // for the last two hours.
    const switchAt = START + 22 * HOUR;
    const all: Reading[] = [
      ...readings("berlin", 120, { count: 480 }).map((r) => ({
        ...r,
        counted: r.ts < switchAt,
      })),
      ...readings("oslo", 80, {
        from: START + MINUTE,
        every: 36,
        count: 40,
      })
        .filter((r) => r.ts < switchAt)
        .map((r) => ({ ...r, counted: false })),
      ...readings("oslo", 80, { from: switchAt + MINUTE, count: 40 }).map(
        (r) => ({ ...r, counted: true }),
      ),
    ];
    const times = rawResponseTimes(all, DAY_GRID, everywhere);
    // The last bar has Oslo's readings, not none.
    expect(times.buckets[287].ms).toBe(80);
    // The morning is put on Oslo's level, so the switch is no step.
    expect(times.buckets[10].ms).toBe(80);
    expect(times.counted.get("europe")?.speedPlace).toBe("oslo");
  });

  it("levels to a named home that reads slower than a place asked now and then", () => {
    // Berlin is named; Oslo, faster, read every tenth minute on
    // second looks and does not count.
    const times = rawResponseTimes(
      [
        ...readings("berlin", 150).map((r) => ({ ...r, counted: true })),
        ...readings("oslo", 100, {
          from: START + MINUTE,
          every: 10,
          count: 144,
        }).map((r) => ({ ...r, counted: false })),
      ],
      DAY_GRID,
      everywhere,
    );
    expect(times.medianMs).toBe(150);
    expect(times.counted.get("europe")?.speedPlace).toBe("berlin");
  });

  it("gives the strip the mean of its counted regions, each weighed the same", () => {
    const all = [
      ...readings("oslo", 100),
      ...readings("iad", 300, { every: 1, count: 1440 }),
    ];
    const times = rawResponseTimes(all, DAY_GRID, everywhere);
    expect(times.buckets[10].ms).toBe(200);
    expect(times.medianMs).toBe(200);
    // The spread is every counted reading's.
    expect(times.p95Ms).toBe(300);
    const europe = rawResponseTimes(all, DAY_GRID, (l) => l !== "iad");
    expect(europe.medianMs).toBe(100);
    // The regions' own lines use every place either way.
    expect(europe.regions.get("north-america")?.medianMs).toBe(300);
    expect([...europe.counted.keys()]).toEqual(["europe"]);
  });

  it("gives a window's figures from the same levelled readings", () => {
    const all = [
      ...readings("oslo", 100),
      ...readings("berlin", 200, { from: START + MINUTE }),
    ];
    expect(
      windowFigures(all, everywhere, START + 12 * HOUR, START + 24 * HOUR),
    ).toEqual({ medianMs: 100, p95Ms: 100, n: 480 });
  });
});

describe("ranges read from the rollups", () => {
  const WEEK = { start: START, bucketMs: HOUR, buckets: 168 };
  function hours(
    place: string,
    p50: number,
    p95: number,
    count = 168,
  ): PlacePeriod[] {
    return Array.from({ length: count }, (_, i) => ({
      ts: START + i * HOUR,
      location: place,
      n: 20,
      p50,
      p95,
    }));
  }

  it("levels each place's hours and gives each bar its hour's median", () => {
    const times = rollupResponseTimes(
      [
        ...hours("oslo", 100, 150),
        ...hours("berlin", 200, 300),
        ...hours("iad", 400, 500),
      ],
      WEEK,
      (l) => l !== "iad",
    );
    expect(times.buckets[0]).toEqual({ ms: 100, n: 40 });
    expect(times.medianMs).toBe(100);
    expect(times.p95Ms).toBe(150);
    expect(times.n).toBe(168 * 40);
    expect(times.regions.get("north-america")?.medianMs).toBe(400);
    expect(times.counted.get("europe")?.speedPlace).toBe("oslo");
  });
});
