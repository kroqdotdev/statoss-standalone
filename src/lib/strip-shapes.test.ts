import { describe, expect, it } from "vitest";
import type { Bucket } from "./queries";
import {
  CAP,
  MIN_BAR,
  MIN_MARK,
  MINI_STRIP,
  stripLayers,
} from "./strip-shapes";

function bucket(i: number, over: Partial<Bucket>): Bucket {
  return {
    ts: i,
    total: 10,
    up: 10,
    timeouts: 0,
    latencyMs: 100,
    maintenance: 0,
    ...over,
  } as Bucket;
}

/** Reads a path of rectangles back into [x, y, w, h] each, to two decimals. */
function rects(d: string): number[][] {
  const out: number[][] = [];
  const re = /([Mm])(-?[\d.]+) (-?[\d.]+)h(-?[\d.]+)v(-?[\d.]+)h(-?[\d.]+)z/g;
  let x = 0;
  let y = 0;
  for (const m of d.matchAll(re)) {
    const [dx, dy, w, h] = [m[2], m[3], m[4], m[5]].map(Number);
    x = m[1] === "M" ? dx : x + dx;
    y = m[1] === "M" ? dy : y + dy;
    expect(Number(m[6])).toBeCloseTo(-w);
    out.push([x, y, w, h].map((v) => Math.round(v * 100) / 100));
  }
  expect(d.replace(re, "")).toBe("");
  return out;
}

describe("strip shapes", () => {
  it("colours a bar slow when half its checks were, drawn under the line or not", () => {
    const layers = stripLayers(
      [
        bucket(0, { latencyMs: 300, slow: 5 }),
        bucket(1, { latencyMs: 300, slow: 4 }),
      ],
      800,
      500,
      false,
    );
    expect(rects(layers.slowBars)).toEqual([[0.12, 62.5, 0.76, 37.5]]);
    expect(rects(layers.bars)).toEqual([[1.12, 62.5, 0.76, 37.5]]);
  });

  it("draws bars, top edges and failure marks where the rectangles were", () => {
    const layers = stripLayers(
      [
        bucket(0, { latencyMs: 200 }),
        bucket(1, { latencyMs: 700 }),
        bucket(2, { total: 0, up: 0, latencyMs: null, maintenance: 3 }),
        bucket(3, { total: 10, up: 7, timeouts: 3, latencyMs: 100 }),
        bucket(4, { total: 4, up: 0, timeouts: 1, latencyMs: null }),
        bucket(5, { total: 0, up: 0, latencyMs: null }),
      ],
      800,
      500,
      true,
    );
    expect(rects(layers.bars)).toEqual([
      [0.12, 75, 0.76, 25],
      [3.12, 87.5, 0.76, 12.5],
    ]);
    expect(rects(layers.slowBars)).toEqual([[1.12, 12.5, 0.76, 87.5]]);
    expect(rects(layers.caps)).toEqual([
      [0.12, 75, 0.76, CAP],
      [3.12, 87.5, 0.76, CAP],
    ]);
    expect(rects(layers.slowCaps)).toEqual([[1.12, 12.5, 0.76, CAP]]);
    expect(rects(layers.maintenance)).toEqual([
      [2.12, 100 - MIN_BAR * 2, 0.76, MIN_BAR * 2],
    ]);
    // Three timeouts of ten hang 30 down; a bucket with nothing up fills
    // its column, in the failure colour since not all were timeouts.
    expect(rects(layers.timeouts)).toEqual([[3.12, 0, 0.76, 30]]);
    expect(rects(layers.fails)).toEqual([[4.12, 0, 0.76, 100]]);
  });

  it("keeps small readings visible and leaves the top edges off under location lines", () => {
    const layers = stripLayers(
      [
        bucket(0, { latencyMs: 1 }),
        bucket(1, { total: 1000, up: 999, timeouts: 1 }),
      ],
      1000,
      null,
      false,
    );
    expect(rects(layers.bars)[0]).toEqual([0.12, 100 - MIN_BAR, 0.76, MIN_BAR]);
    expect(rects(layers.timeouts)).toEqual([[1.12, 0, 0.76, MIN_MARK]]);
    expect(layers.caps).toBe("");
  });

  it("draws the dashboard's small strip with its own sizes and no maintenance stubs", () => {
    const layers = stripLayers(
      [
        bucket(0, { latencyMs: null }),
        bucket(1, { total: 100, up: 99, timeouts: 0 }),
        bucket(2, { total: 0, up: 0, latencyMs: null, maintenance: 2 }),
      ],
      100,
      null,
      true,
      MINI_STRIP,
    );
    expect(rects(layers.bars)[0]).toEqual([0.12, 88, 0.76, 12]);
    expect(rects(layers.caps)[0]).toEqual([0.12, 88, 0.76, 4]);
    expect(rects(layers.fails)).toEqual([[1.12, 0, 0.76, 14]]);
    expect(layers.maintenance).toBe("");
  });

  it("writes short numbers", () => {
    const d = stripLayers(
      [bucket(0, { latencyMs: 333 })],
      999,
      null,
      false,
    ).bars;
    expect(d).toBe("M.12 66.67h.76v33.33h-.76z");
  });
});
