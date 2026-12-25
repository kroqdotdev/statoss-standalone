import type { Bucket } from "./queries";

/**
 * Merges `factor` neighbouring buckets into one, so a strip never has to
 * draw bars thinner than the screen can show. Its response time is the
 * middle one of the merged slots', each weighted by the readings behind it
 * (those that count toward response time, or every success for a bucket
 * that does not say), as the bars themselves are medians.
 */
export function mergeBuckets(buckets: Bucket[], factor: number): Bucket[] {
  if (factor <= 1) return buckets;
  const out: Bucket[] = [];
  for (let i = 0; i < buckets.length; i += factor) {
    const group = buckets.slice(i, i + factor);
    const total = group.reduce((n, b) => n + b.total, 0);
    const up = group.reduce((n, b) => n + b.up, 0);
    const timeouts = group.reduce((n, b) => n + b.timeouts, 0);
    const slow = group.reduce((n, b) => n + b.slow, 0);
    const maintenance = group.reduce((n, b) => n + b.maintenance, 0);
    const timed = group
      .filter((b) => b.latencyMs !== null)
      .map((b) => ({
        ms: b.latencyMs ?? 0,
        weight: Math.max(1, b.latencyN ?? b.up),
      }))
      .sort((a, b) => a.ms - b.ms);
    const readings = timed.reduce((n, t) => n + t.weight, 0);
    let seen = 0;
    const middle = timed.find((t) => (seen += t.weight) >= readings / 2);
    out.push({
      ts: group[0].ts,
      total,
      up,
      timeouts,
      slow,
      maintenance,
      latencyMs: middle ? middle.ms : null,
      latencyN: readings,
    });
  }
  return out;
}

/** Counts summed over merged buckets, grouped as mergeBuckets groups them. */
export function mergeCounts(values: number[], factor: number): number[] {
  const step = Math.max(1, factor);
  const out: number[] = [];
  for (let i = 0; i < values.length; i += step) {
    let sum = 0;
    for (let j = i; j < Math.min(i + step, values.length); j++)
      sum += values[j];
    out.push(sum);
  }
  return out;
}

/**
 * Location lines are told apart by their stroke, not by colour: every colour
 * on the strip already means something. Solid, dashed, dotted, dash-dot.
 */
export const LINE_DASHES = ["", "5 3", "1.5 3", "7 3 1.5 3"];

/**
 * A location's response time in each merged bucket: the mean of what it
 * read there, or null where it read nothing.
 */
export function mergeLine(
  line: { up: number[]; latencySum: number[] },
  factor: number,
): Array<number | null> {
  const step = Math.max(1, factor);
  const out: Array<number | null> = [];
  for (let i = 0; i < line.up.length; i += step) {
    let up = 0;
    let sum = 0;
    for (let j = i; j < Math.min(i + step, line.up.length); j++) {
      up += line.up[j];
      sum += line.latencySum[j];
    }
    out.push(up > 0 ? Math.round(sum / up) : null);
  }
  return out;
}

/**
 * The SVG path of a line through `values`, one unit per bucket, on a strip
 * `height` tall where `max` reaches the top. A run of more than `maxGap`
 * empty buckets breaks the line rather than bridging hours nobody read.
 */
export function linePath(
  values: Array<number | null>,
  max: number,
  height: number,
  maxGap = 3,
): string {
  const parts: string[] = [];
  let last = -Infinity;
  values.forEach((v, i) => {
    if (v === null) return;
    const y = height - Math.min(1, v / max) * height;
    parts.push(
      `${i - last > maxGap + 1 ? "M" : "L"}${i + 0.5} ${Number(y.toFixed(2))}`,
    );
    last = i;
  });
  return parts.join("");
}

/** The smallest merge factor that keeps each bar at least `minPx` wide. */
export function mergeFactorFor(
  count: number,
  widthPx: number,
  minPx = 3,
): number {
  if (widthPx <= 0) return 1;
  const maxBars = Math.max(1, Math.floor(widthPx / minPx));
  let factor = 1;
  while (Math.ceil(count / factor) > maxBars) factor += 1;
  // Prefer factors that divide the count, so the last bar is not a stub.
  while (factor < count && count % factor !== 0) factor += 1;
  return Math.min(factor, count);
}

/** Index of the first bucket with any checks, or -1. */
export function firstWithData(buckets: Bucket[]): number {
  return buckets.findIndex((b) => b.total > 0 || b.maintenance > 0);
}

/**
 * A strip's buckets as columns, for the trip to the browser. One object per
 * bucket repeats every key for each of a range's 288 or so slots, which is
 * most of what a status page sends; columns send each key once. The times
 * are a start and a step, since the slots are evenly spaced.
 */
export interface PackedBuckets {
  start: number;
  step: number;
  total: number[];
  up: number[];
  timeouts: number[];
  slow: number[];
  maintenance: number[];
  latencyMs: Array<number | null>;
  /** How many readings each mean is over; left out when no bucket says. */
  latencyN?: number[];
}

/** Packs evenly spaced buckets; anything else is passed through as it is. */
export function packBuckets(buckets: Bucket[]): PackedBuckets | Bucket[] {
  if (buckets.length < 2) return buckets;
  const step = buckets[1].ts - buckets[0].ts;
  for (let i = 2; i < buckets.length; i++)
    if (buckets[i].ts - buckets[i - 1].ts !== step) return buckets;
  return {
    start: buckets[0].ts,
    step,
    total: buckets.map((b) => b.total),
    up: buckets.map((b) => b.up),
    timeouts: buckets.map((b) => b.timeouts),
    slow: buckets.map((b) => b.slow),
    maintenance: buckets.map((b) => b.maintenance),
    latencyMs: buckets.map((b) => b.latencyMs),
    ...(buckets.some((b) => b.latencyN !== undefined)
      ? { latencyN: buckets.map((b) => b.latencyN ?? 0) }
      : {}),
  };
}

export function unpackBuckets(packed: PackedBuckets | Bucket[]): Bucket[] {
  if (Array.isArray(packed)) return packed;
  return packed.total.map((total, i) => ({
    ts: packed.start + i * packed.step,
    total,
    up: packed.up[i],
    timeouts: packed.timeouts[i],
    slow: packed.slow[i],
    maintenance: packed.maintenance[i],
    latencyMs: packed.latencyMs[i],
    ...(packed.latencyN ? { latencyN: packed.latencyN[i] } : {}),
  }));
}
