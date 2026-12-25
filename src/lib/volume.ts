/**
 * Volume charts, for Logs and Explore alike: the bucket a range is
 * counted in, and counts laid into buckets as the chart draws them. No
 * imports: both areas' server code, their client code and tests read it.
 */

const HOUR = 60 * 60_000;

/** Bucket sizes in seconds; each at most twice the one before. */
const STEPS = [
  1, 2, 3, 5, 10, 15, 30, 60, 120, 180, 300, 600, 900, 1800, 3600, 7200, 10800,
  21600, 43200, 86400,
];
const BUCKETS_MOST = 120;

/**
 * The bucket for a span: the smallest that keeps it to 120 buckets (so
 * there are more than 60), whole minutes from an hour up, so the
 * per-minute sums can answer. Past 120 days, a day.
 */
export function volumeStep(spanMs: number): number {
  for (const s of STEPS)
    if (Math.ceil(spanMs / (s * 1000)) <= BUCKETS_MOST)
      return s < 60 && spanMs >= HOUR ? 60 : s;
  return STEPS[STEPS.length - 1];
}

/** One stack of the chart: a level, highest first in a list of them. */
export interface VolumeSeries {
  key: string;
  label: string;
  /** A CSS colour. */
  color: string;
  /** The severity range its mark is drawn as. */
  like: string;
}

export interface VolumeData {
  /** The buckets' span: the range asked, widened to whole buckets. */
  from: string;
  to: string;
  /** Seconds a bucket covers. */
  interval: number;
  total: number;
  /** By series key. */
  levels: Record<string, number>;
  /** Oldest first, every bucket there, empty ones as zeros. */
  buckets: Array<{
    time: string;
    total: number;
    levels: Record<string, number>;
  }>;
}

/**
 * Counts by series and bucket start laid out as the chart reads them:
 * buckets of `step` seconds from the one `from` falls in to the one
 * `to` ends, every one there. A count outside them is left out.
 */
export function volumeOf(
  counts: ReadonlyArray<{ at: number; key: string; n: number }>,
  from: number,
  to: number,
  step: number,
): VolumeData {
  const stepMs = step * 1000;
  const lo = Math.floor(from / stepMs) * stepMs;
  const hi = Math.max(lo + stepMs, Math.ceil(to / stepMs) * stepMs);
  const buckets = Array.from(
    { length: Math.round((hi - lo) / stepMs) },
    (_, i) => ({
      time: new Date(lo + i * stepMs).toISOString(),
      total: 0,
      levels: {} as Record<string, number>,
    }),
  );
  const levels: Record<string, number> = {};
  let total = 0;
  for (const c of counts) {
    const bucket = buckets[Math.floor((c.at - lo) / stepMs)];
    if (!bucket || c.n <= 0) continue;
    bucket.levels[c.key] = (bucket.levels[c.key] ?? 0) + c.n;
    bucket.total += c.n;
    levels[c.key] = (levels[c.key] ?? 0) + c.n;
    total += c.n;
  }
  return {
    from: new Date(lo).toISOString(),
    to: new Date(hi).toISOString(),
    interval: step,
    total,
    levels,
    buckets,
  };
}
