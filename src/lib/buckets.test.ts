import { describe, expect, it } from "vitest";
import {
  firstWithData,
  linePath,
  mergeBuckets,
  mergeFactorFor,
  mergeLine,
  packBuckets,
  unpackBuckets,
} from "./buckets";
import type { Bucket } from "./queries";

const b = (
  ts: number,
  total: number,
  up: number,
  latencyMs: number | null,
  timeouts = 0,
) => ({
  ts,
  total,
  up,
  timeouts,
  slow: 0,
  maintenance: 0,
  latencyMs,
});

describe("mergeBuckets", () => {
  it("sums counts and takes the middle latency by successful checks", () => {
    const merged = mergeBuckets(
      [b(0, 5, 5, 100), b(1, 5, 3, 300, 2), b(2, 0, 0, null), b(3, 5, 5, 200)],
      2,
    );
    // Five readings at 100 and three at 300: the middle one is 100.
    expect(merged).toEqual([
      { ...b(0, 10, 8, 100, 2), latencyN: 8 },
      { ...b(2, 5, 5, 200), latencyN: 5 },
    ]);
  });

  it("weighs each bucket's median by the readings it is over", () => {
    const merged = mergeBuckets(
      [
        { ...b(0, 5, 5, 100), latencyN: 1 },
        { ...b(1, 5, 5, 300), latencyN: 3 },
      ],
      2,
    );
    expect(merged[0]).toMatchObject({ up: 10, latencyMs: 300, latencyN: 4 });
  });

  it("returns the input for a factor of one", () => {
    const input = [b(0, 1, 1, 10)];
    expect(mergeBuckets(input, 1)).toBe(input);
  });
});

describe("mergeFactorFor", () => {
  it("keeps bars at least three pixels wide with a factor that divides the count", () => {
    expect(mergeFactorFor(288, 1000)).toBe(1);
    expect(mergeFactorFor(288, 600)).toBe(2);
    expect(mergeFactorFor(288, 340)).toBe(3);
    expect(mergeFactorFor(168, 340)).toBe(2);
    expect(mergeFactorFor(90, 200)).toBe(2);
  });
});

describe("firstWithData", () => {
  it("finds the first bucket with checks", () => {
    expect(firstWithData([b(0, 0, 0, null), b(1, 2, 2, 5)])).toBe(1);
    expect(firstWithData([b(0, 0, 0, null)])).toBe(-1);
  });
});

describe("location lines", () => {
  it("merges a line like the bars, by the checks behind each reading", () => {
    const line = { up: [1, 3, 0, 0], latencySum: [100, 120, 0, 0] };
    expect(mergeLine(line, 1)).toEqual([100, 40, null, null]);
    expect(mergeLine(line, 2)).toEqual([55, null]);
  });

  it("draws through short gaps and breaks over long ones", () => {
    expect(linePath([50, null, 100], 100, 100)).toBe("M0.5 50L2.5 0");
    expect(linePath([50, null, null, null, null, 100], 100, 100)).toBe(
      "M0.5 50M5.5 0",
    );
    // A reading over the scale stays on the strip.
    expect(linePath([300], 100, 100)).toBe("M0.5 0");
  });
});

describe("strip furniture", () => {
  it("places axis ticks by time, whatever the buckets", async () => {
    const { axisTicks } = await import("../components/status/CheckStrip");
    const start = Date.UTC(2026, 8, 22, 3, 20);
    const bucketMs = 20 * 60_000;
    const buckets = Array.from({ length: 72 }, (_, i) => ({
      ts: start + i * bucketMs,
      total: 1,
      up: 1,
      timeouts: 0,
      slow: 0,
      maintenance: 0,
      latencyMs: 10,
    }));
    const ticks = axisTicks(buckets, bucketMs, "24h", "UTC");
    expect(ticks.map((t) => t.label)).toEqual([
      "06:00",
      "12:00",
      "18:00",
      "00:00",
    ]);
    expect(ticks[0].at).toBeCloseTo(
      (2 * 3600_000 + 40 * 60_000) / (24 * 3600_000),
      5,
    );
  });

  it("marks each Monday on the 30 days", async () => {
    const { axisTicks } = await import("../components/status/CheckStrip");
    // 30 UTC days from Sunday 11 Oct 2026.
    const start = Date.UTC(2026, 9, 11);
    const buckets = Array.from({ length: 30 }, (_, i) => ({
      ts: start + i * 86_400_000,
      total: 1,
      up: 1,
      timeouts: 0,
      slow: 0,
      maintenance: 0,
      latencyMs: 10,
    }));
    const ticks = axisTicks(buckets, 86_400_000, "30d", "UTC");
    expect(ticks.map((t) => t.label)).toEqual([
      "12 Oct",
      "19 Oct",
      "26 Oct",
      "2 Nov",
    ]);
    expect(ticks[0].at).toBeCloseTo(1 / 30, 5);
  });

  it("merges deploy tags that would overlap and flips one at the right edge", async () => {
    const { tagRuns } = await import("../components/status/CheckStrip");
    const tags = tagRuns(
      [
        { id: "a", ts: 1, version: "v1.8.1", left: 0.5 },
        { id: "b", ts: 2, version: "v1.8.2", left: 0.52 },
        { id: "c", ts: 3, version: "v1.8.3", left: 0.97 },
      ],
      900,
    );
    expect(tags.map((t) => [t.label, t.flip])).toEqual([
      ["v1.8.1, v1.8.2", false],
      ["v1.8.3", true],
    ]);
  });

  it("merges a tag flipped at the right edge into the one it would cover", async () => {
    const { tagRuns } = await import("../components/status/CheckStrip");
    // 780 px and 870 px on a 900 px strip: far enough apart as markers,
    // but the second tag, flipped left of its marker, lands on the first.
    const tags = tagRuns(
      [
        { id: "a", ts: 1, version: "v1.8.1", left: 780 / 900 },
        { id: "b", ts: 2, version: "v1.8.2", left: 870 / 900 },
      ],
      900,
    );
    expect(tags.map((t) => [t.label, t.flip])).toEqual([
      ["v1.8.1, v1.8.2", false],
    ]);
  });
});

describe("deploy lines", () => {
  it("ranks a release by how much it changed", async () => {
    const { releaseRank } = await import("../components/status/CheckStrip");
    expect(releaseRank("v2.0.0")).toBe(3);
    expect(releaseRank("v1.2.0 Named releases")).toBe(2);
    expect(releaseRank("1.2.3")).toBe(1);
    expect(releaseRank("v1.2.10")).toBe(1);
    expect(releaseRank("a1b2c3d")).toBe(0);
    expect(releaseRank("2026.09.25")).toBe(1);
  });

  it("keeps one of a run: the biggest release, and the latest among equals", async () => {
    const { thinMarkers } = await import("../components/status/CheckStrip");
    const M = 60_000;
    const at = (min: number, version: string) => ({ ts: min * M, version });
    const kept = thinMarkers(
      [
        at(0, "v1.1.9"),
        at(10, "v1.2.0"),
        at(20, "v1.2.1"),
        at(40, "v1.2.2"),
        // A run of patches only: the latest.
        at(120, "v1.2.3"),
        at(130, "v1.2.4"),
        // On its own.
        at(300, "v1.2.5"),
      ],
      45 * M,
    );
    expect(kept.map((m) => m.version)).toEqual(["v1.2.0", "v1.2.4", "v1.2.5"]);
    // A run is measured from its first deploy, so a steady stream is not one line.
    const stream = thinMarkers(
      Array.from({ length: 10 }, (_, i) => at(i * 30, `v1.3.${i + 1}`)),
      45 * M,
    );
    expect(stream.map((m) => m.version)).toEqual([
      "v1.3.2",
      "v1.3.4",
      "v1.3.6",
      "v1.3.8",
      "v1.3.10",
    ]);
  });
});

describe("a component's bar in words", () => {
  it("names the worst of a merged bar", async () => {
    const { stateWords } = await import("../components/status/CheckStrip");
    const b = {
      ts: 0,
      total: 5,
      up: 4,
      timeouts: 0,
      slow: 0,
      maintenance: 0,
      latencyMs: null,
    };
    expect(stateWords(b)).toBe("down");
    expect(stateWords({ ...b, up: 5, slow: 2 })).toBe("degraded");
    expect(stateWords({ ...b, up: 5 })).toBe("operational");
    expect(stateWords({ ...b, total: 0, up: 0 })).toBe("no record");
  });
});

describe("a component's strip with its incidents", () => {
  it("draws a spell an incident named as down or degraded", async () => {
    const { withIncidentStates } =
      await import("../components/status/CheckStrip");
    const H = 3_600_000;
    const up = {
      total: 1,
      up: 1,
      timeouts: 0,
      slow: 0,
      maintenance: 0,
      latencyMs: null,
    };
    const buckets = Array.from({ length: 6 }, (_, i) => ({ ts: i * H, ...up }));
    const inc = (
      from: number,
      to: number | null,
      impact: "degraded" | "major" | "none",
    ) => ({
      id: `${from}`,
      title: "x",
      from,
      to,
      href: "#",
      impact,
    });
    const out = withIncidentStates(
      buckets,
      H,
      [
        inc(H, 2 * H, "major"),
        inc(3 * H + 1, null, "degraded"),
        inc(0, null, "none"),
      ],
      5 * H + 10,
    );
    const kinds = out.map((b) =>
      b.up === 0 ? "down" : b.slow > 0 ? "slow" : "up",
    );
    expect(kinds).toEqual(["up", "down", "up", "slow", "slow", "slow"]);
  });
});

describe("packBuckets", () => {
  const series: Bucket[] = Array.from({ length: 288 }, (_, i) => ({
    ts: 1_790_000_000_000 + i * 300_000,
    total: i % 7 === 0 ? 0 : 5,
    up: i % 7 === 0 ? 0 : i % 11 === 0 ? 3 : 5,
    timeouts: i % 11 === 0 ? 2 : 0,
    slow: i % 13 === 0 ? 1 : 0,
    maintenance: i % 17 === 0 ? 5 : 0,
    latencyMs: i % 7 === 0 ? null : 100 + (i % 9) + 0.25,
  }));

  it("round-trips a range's buckets", () => {
    expect(unpackBuckets(packBuckets(series))).toEqual(series);
    const counted = series.map((b, i) => ({ ...b, latencyN: i % 3 }));
    expect(unpackBuckets(packBuckets(counted))).toEqual(counted);
  });

  it("is a fraction of the size once serialised", () => {
    const packed = JSON.stringify(packBuckets(series)).length;
    expect(packed).toBeLessThan(JSON.stringify(series).length / 3);
  });

  it("passes uneven or tiny series through untouched", () => {
    const uneven = [series[0], series[1], series[3]];
    expect(packBuckets(uneven)).toBe(uneven);
    expect(packBuckets([series[0]])).toEqual([series[0]]);
    expect(unpackBuckets(packBuckets([]))).toEqual([]);
  });
});
