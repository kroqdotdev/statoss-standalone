const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export type RangeKey = "24h" | "7d" | "30d" | "90d" | "1y";

export interface RangeSpec {
  key: RangeKey;
  /** Label for the range switcher, e.g. "24 hours". */
  label: string;
  /** Sentence fragment, e.g. "the last 24 hours". */
  phrase: string;
  bucketMs: number;
  buckets: number;
  /** How far back the range looks, for matching against the server's retention. */
  days: number;
}

export const RANGES: Record<RangeKey, RangeSpec> = {
  "24h": {
    key: "24h",
    label: "24 hours",
    phrase: "the last 24 hours",
    bucketMs: 5 * 60 * 1000,
    buckets: 288,
    days: 1,
  },
  "7d": {
    key: "7d",
    label: "7 days",
    phrase: "the last 7 days",
    bucketMs: HOUR_MS,
    buckets: 168,
    days: 7,
  },
  "30d": {
    key: "30d",
    label: "30 days",
    phrase: "the last 30 days",
    // Days, not hours: the hourly rollups go after 14 days.
    bucketMs: DAY_MS,
    buckets: 30,
    days: 30,
  },
  "90d": {
    key: "90d",
    label: "90 days",
    phrase: "the last 90 days",
    bucketMs: DAY_MS,
    buckets: 90,
    days: 90,
  },
  "1y": {
    key: "1y",
    label: "1 year",
    phrase: "the last year",
    bucketMs: DAY_MS,
    buckets: 365,
    days: 365,
  },
};

/** Ranges with buckets of an hour or more are read from the rollups. */
export function readsFromRollups(spec: RangeSpec): boolean {
  return spec.bucketMs >= HOUR_MS;
}

export const DEFAULT_RANGE: RangeKey = "24h";

/** Whether a value names a range: "24h", not "toString". */
export function isRange(value: unknown): value is RangeKey {
  return typeof value === "string" && Object.hasOwn(RANGES, value);
}

export function parseRange(value: unknown): RangeKey {
  return isRange(value) ? value : DEFAULT_RANGE;
}

/** The ranges the server's retention can fill, longest last. */
export function rangesWithin(retentionDays: number): RangeSpec[] {
  return Object.values(RANGES).filter((spec) => spec.days <= retentionDays);
}

/**
 * A range the server keeps enough history for. Asking a page on 7 days of
 * history for 90 days gets the 7-day view instead of 83 empty days.
 */
export function clampRange(range: RangeKey, retentionDays: number): RangeKey {
  if (RANGES[range].days <= retentionDays) return range;
  const allowed = rangesWithin(retentionDays);
  return allowed.length > 0 ? allowed[allowed.length - 1].key : DEFAULT_RANGE;
}
