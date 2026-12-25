import { inRegionOrder, regionOf, type Region } from "./regions";

/*
 * Response times as the page shows them: steady, and comparable between
 * places. Three things make raw readings jump from one to the next, and
 * each is taken out here:
 *
 * - Places read the same site at different speeds (one provider's network
 *   reaches a CDN by a longer road than another's). A region with a home place (home-places.ts)
 *   has its readings alone counted on the 24-hour range. Otherwise, and
 *   for a home that took over during the range or one standing in, each
 *   place's readings are put on the level of its region's fastest place,
 *   by how the two compared in the hours both read: the week before the
 *   range where the caller gives it (BASELINE_MS), else the range itself.
 * - One reading is one sample. On the 24-hour range each bar is the median
 *   of the eleven readings around it in its region; on longer ranges, the
 *   median of the hour or the day.
 * - A mean follows every spike. The headline is the median, and the
 *   spread is said as the 95th percentile.
 *
 * With several regions counted, each is its own line and the strip is
 * their mean, so a region weighs the same however many readings it took.
 */

/** One passed reading: when, where, and how long it took. */
export interface Reading {
  ts: number;
  location: string;
  ms: number;
  /**
   * Whether it counted toward response time when it was taken, where the
   * row says so; unset, the caller's rule for its place decides.
   */
  counted?: boolean;
}

/** A place's passed readings in an hour or a day: how many, their median and 95th percentile. */
export interface PlacePeriod {
  ts: number;
  location: string;
  n: number;
  p50: number;
  p95: number;
}

/** A range's buckets: `buckets` of `bucketMs` from `start`. */
export interface Grid {
  start: number;
  bucketMs: number;
  buckets: number;
}

export interface Figures {
  /** The median, or with several regions counted, the mean of their medians. */
  medianMs: number | null;
  /** 95 in 100 counted readings were at or under this. */
  p95Ms: number | null;
  /** The readings these are over. */
  n: number;
}

export interface RegionTimes {
  /** Per bucket, the region's response time, or null without a reading. */
  series: Array<number | null>;
  medianMs: number | null;
  /** The shared place (by code) the others are levelled to, when there were two or more. */
  speedPlace: string | null;
}

export interface ResponseTimes extends Figures {
  /** Per bucket: what the bar shows, and how many readings are behind it. */
  buckets: Array<{ ms: number | null; n: number }>;
  /** Every region with readings, from all its places, for the regions' own lines. */
  regions: Map<Region, RegionTimes>;
  /** Where the counted regions' times come from, as the strip levels them. */
  counted: Map<Region, { speedPlace: string | null }>;
}

/**
 * A 24-hour bar is the median of its region's readings around it: its
 * last one in the bar and this many either side, fewer at the live end.
 * On the owner's sites in production, eleven held consecutive bars to a
 * change of 2% at the median and 19% at the 90th percentile, against 9%
 * and 41% for the last five; centred, a slowdown shows where it began.
 */
export const ROLLING_AROUND = 5;
/**
 * How many buckets a region's last readings stand for it when it read
 * nothing newer, at least: longer where the region reads less often.
 */
const CARRY_BUCKETS = 3;

const HOUR_MS = 60 * 60 * 1000;

/**
 * How far back before a range the places are compared, for the short
 * ranges. Compared over the range itself, a place whose route changed
 * for more than half of it turned the comparison over: the fastest place
 * changed, every bar of the day was drawn again on another level, and
 * the change itself disappeared. Compared over the week before, a change
 * shows where it happened and is levelled once it has lasted.
 */
export const BASELINE_MS = 7 * 24 * HOUR_MS;
// The 7-day range and the week before it make 14 days, which is as long as
// place hours are kept (HOURLY_DAYS in src/lib/checks.ts) before they are
// added up into days: keep it so, or day rows join the week's hours.
/** Hours two places must both have read in the week before for it to compare them. */
const BASELINE_HOURS = 24;

/** The value at share `q` (0 to 1) of sorted numbers, by nearest rank. */
export function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil(q * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  return quantile(
    [...values].sort((a, b) => a - b),
    0.5,
  );
}

/** The standard normal's distribution function, to seven places (Abramowitz and Stegun 7.1.26). */
function normalShare(z: number): number {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf =
    1 -
    t *
      (0.254829592 +
        t *
          (-0.284496736 +
            t * (1.421413741 + t * (-1.453152027 + t * 1.061405429)))) *
      Math.exp(-x * x);
  return z >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}

/** How far the 95th percentile sits above the median, in standard deviations. */
const Z95 = 1.6448536;

/**
 * A median of 0 ms, as a LAN ping or a cached lookup reads, taken as just
 * above it: readings are whole milliseconds, so 0 was under 1, and a
 * log-normal needs a median above 0 to carry the tail. Under half a
 * millisecond, so it still rounds to 0.
 */
const ZERO_MS = 0.4;

/**
 * The value under which a share `q` of the readings fall, from periods
 * that kept only their count, median and 95th percentile. Each period is
 * taken as log-normal through those two, the usual shape of response
 * times: most readings close to the median, a long tail above it. Exact
 * when the periods are alike; between them when they are not.
 */
export function periodQuantile(
  periods: Array<Pick<PlacePeriod, "n" | "p50" | "p95">>,
  q: number,
): number | null {
  const kept = periods
    .filter((p) => p.n > 0)
    .map((p) => {
      // A period that read 0 ms most of the time and 1 ms or more now and
      // then keeps its tail.
      const p50 = p.p50 <= 0 && p.p95 > ZERO_MS ? ZERO_MS : p.p50;
      return {
        n: p.n,
        p50,
        mu: Math.log(Math.max(p50, 1e-6)),
        sigma: p.p95 > p50 && p50 > 0 ? Math.log(p.p95 / p50) / Z95 : 0,
      };
    });
  if (kept.length === 0) return null;
  const total = kept.reduce((s, p) => s + p.n, 0);
  const under = (ms: number) => {
    const at = Math.log(Math.max(ms, 1e-6));
    let n = 0;
    for (const p of kept)
      n +=
        p.sigma === 0
          ? ms < p.p50
            ? 0
            : p.n
          : p.n * normalShare((at - p.mu) / p.sigma);
    return n / total;
  };
  // Between the fastest median and the slowest tail, well past its 95th.
  let lo = Math.min(...kept.map((p) => p.p50 * Math.exp(-4 * p.sigma)));
  let hi = Math.max(...kept.map((p) => p.p50 * Math.exp(4 * p.sigma)));
  if (under(lo) >= q) return lo;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (under(mid) >= q) hi = mid;
    else lo = mid;
  }
  return hi;
}

/**
 * Readings a shared place needs over the range before it is compared with
 * the others: a quarter of the busiest one's there, and at least three.
 */
function enough(n: number, most: number): boolean {
  return n >= Math.max(3, Math.ceil(most / 4));
}

interface Levels {
  /** What each place's readings are multiplied by; a place missing is left out. */
  factors: Map<string, number>;
  /** Each region's fastest shared place, where it had two or more to pick among. */
  fastest: Map<Region, string>;
  /** Each region's one shared place, where only one had readings enough. */
  only: Map<Region, string>;
}

/** Periods by place. */
function placesOf(periods: PlacePeriod[]): Map<string, PlacePeriod[]> {
  const byPlace = new Map<string, PlacePeriod[]>();
  for (const p of periods) {
    const list = byPlace.get(p.location);
    if (list) list.push(p);
    else byPlace.set(p.location, [p]);
  }
  return byPlace;
}

/**
 * How `mine` reads against `theirs` over the periods both have, as the
 * median of their medians' ratios: 0.8 is a fifth faster. Null with
 * fewer than `least` periods in common.
 */
function ratioOver(
  mine: PlacePeriod[] | undefined,
  theirs: PlacePeriod[] | undefined,
  least = 1,
): number | null {
  const base = new Map((theirs ?? []).map((p) => [p.ts, p.p50]));
  // A reading of 0 ms (a site on the same host) is taken as 1.
  const ratios = (mine ?? []).flatMap((p) => {
    const at = base.get(p.ts);
    return at === undefined ? [] : [Math.max(1, p.p50) / Math.max(1, at)];
  });
  return ratios.length < least ? null : median(ratios);
}

/**
 * Each place's factor, from its periods (hours, or days where the hours
 * are gone). In a region, the shared place with the most readings is the
 * yardstick: every other shared place is compared with it in the periods
 * both read, by the median of their medians' ratios, so a place that
 * joined late is compared over the time it was there. Those periods are
 * the `baseline`'s, the week before the range, where it holds a day of
 * hours each place read with the yardstick, and the range's own for the
 * whole region otherwise. The one that reads
 * fastest against the yardstick sets the level: the fastest of `homes`,
 * the places whose readings make the times (home-places.ts), where any of
 * them can be compared. A shared place with too few readings to compare is
 * left out, unless none has enough (a monitor just added), when all count
 * as they read, or it is one of `homes` with three or more: one that took
 * over during the range has few.
 */
function levels(
  periods: PlacePeriod[],
  baseline: PlacePeriod[] = [],
  homes: ReadonlySet<string> = new Set(),
): Levels {
  const byPlace = placesOf(periods);
  const before = placesOf(baseline);
  const byRegion = new Map<Region, string[]>();
  for (const place of byPlace.keys()) {
    const region = regionOf(place);
    byRegion.set(region, [...(byRegion.get(region) ?? []), place]);
  }
  const factors = new Map<string, number>();
  const fastest = new Map<Region, string>();
  const only = new Map<Region, string>();
  const counts = new Map(
    [...byPlace].map(([place, list]) => [
      place,
      list.reduce((s, p) => s + p.n, 0),
    ]),
  );
  const count = (place: string) => counts.get(place) ?? 0;
  const overall = (place: string) =>
    periodQuantile(byPlace.get(place) ?? [], 0.5) ?? 0;
  for (const [region, pool] of byRegion) {
    if (pool.length === 0) continue;
    const most = Math.max(...pool.map(count));
    const judged = pool.filter(
      (p) => enough(count(p), most) || (homes.has(p) && count(p) >= 3),
    );
    if (judged.length < 2) {
      if (judged.length === 1) only.set(region, judged[0]);
      for (const place of judged.length === 1 ? judged : pool)
        factors.set(place, 1);
      continue;
    }
    const yardstick = judged.reduce((a, b) =>
      count(b) > count(a) || (count(b) === count(a) && b < a) ? b : a,
    );
    // How each place reads against the yardstick: 0.8 is a fifth faster.
    // From the week before only when it compares every place: ratios from
    // two periods do not mix, since the yardstick may read differently
    // in each, and a place new this week would be put on a level no place
    // reads at.
    const others = judged.filter((place) => place !== yardstick);
    const fromWeek = others.map((place) =>
      ratioOver(before.get(place), before.get(yardstick), BASELINE_HOURS),
    );
    const weekly = fromWeek.every((ratio) => ratio !== null);
    const against = new Map<string, number>([[yardstick, 1]]);
    others.forEach((place, i) =>
      against.set(
        place,
        (weekly ? fromWeek[i] : null) ??
          ratioOver(byPlace.get(place), byPlace.get(yardstick)) ??
          Math.max(1, overall(place)) / Math.max(1, overall(yardstick)),
      ),
    );
    const leading = judged.filter((p) => homes.has(p));
    const best = (leading.length > 0 ? leading : judged).reduce((a, b) => {
      const ra = against.get(a) ?? 1;
      const rb = against.get(b) ?? 1;
      return rb < ra || (rb === ra && b < a) ? b : a;
    });
    fastest.set(region, best);
    const level = against.get(best) ?? 1;
    for (const place of judged)
      factors.set(place, level / (against.get(place) ?? 1));
  }
  return { factors, fastest, only };
}

/** Readings grouped into each place's hours, as the rollups keep them. */
export function hoursOf(readings: Reading[]): PlacePeriod[] {
  const groups = new Map<string, number[]>();
  for (const r of readings) {
    const key = `${Math.floor(r.ts / HOUR_MS) * HOUR_MS}\0${r.location}`;
    const list = groups.get(key);
    if (list) list.push(r.ms);
    else groups.set(key, [r.ms]);
  }
  return [...groups].map(([key, values]) => {
    const [ts, location] = key.split("\0");
    const sorted = values.sort((a, b) => a - b);
    return {
      ts: Number(ts),
      location,
      n: sorted.length,
      p50: quantile(sorted, 0.5),
      p95: quantile(sorted, 0.95),
    };
  });
}

function round(v: number | null): number | null {
  return v === null ? null : Math.round(v);
}

function bucketOf(grid: Grid, ts: number): number {
  return Math.floor((ts - grid.start) / grid.bucketMs);
}

/**
 * Readings levelled and split by region, oldest first: those `draw` keeps,
 * levelled by how every one of `readings` compares the places, to the
 * fastest of the places drawn.
 */
function levelReadings(
  readings: Reading[],
  baseline?: PlacePeriod[],
  draw?: (r: Reading) => boolean,
): {
  byRegion: Map<Region, Reading[]>;
  levels: Levels;
} {
  const drawn = draw ? readings.filter(draw) : readings;
  const found = levels(
    hoursOf(readings),
    baseline,
    draw ? new Set(drawn.map((r) => r.location)) : undefined,
  );
  const byRegion = new Map<Region, Reading[]>();
  for (const r of drawn) {
    const factor = found.factors.get(r.location);
    if (factor === undefined) continue;
    const region = regionOf(r.location);
    const list = byRegion.get(region);
    const levelled = { ...r, ms: r.ms * factor };
    if (list) list.push(levelled);
    else byRegion.set(region, [levelled]);
  }
  for (const list of byRegion.values()) list.sort((a, b) => a.ts - b.ts);
  return { byRegion, levels: found };
}

/** Periods levelled and split by region, to the fastest of `homes` where it can. */
function levelPeriods(
  periods: PlacePeriod[],
  baseline?: PlacePeriod[],
  homes?: ReadonlySet<string>,
): {
  byRegion: Map<Region, PlacePeriod[]>;
  levels: Levels;
} {
  const found = levels(periods, baseline, homes);
  const byRegion = new Map<Region, PlacePeriod[]>();
  for (const p of periods) {
    const factor = found.factors.get(p.location);
    if (factor === undefined) continue;
    const region = regionOf(p.location);
    const levelled = { ...p, p50: p.p50 * factor, p95: p.p95 * factor };
    const list = byRegion.get(region);
    if (list) list.push(levelled);
    else byRegion.set(region, [levelled]);
  }
  return { byRegion, levels: found };
}

/**
 * A region's bars from its readings: the median of the readings around
 * each bucket's last one (ROLLING_AROUND). A bucket it read nothing in
 * keeps the value its last readings give for a few buckets, or for two
 * and a half of its usual gaps between readings where that is longer, so
 * a region between turns does not drop out of the strip.
 */
function rollingSeries(list: Reading[], grid: Grid): Array<number | null> {
  const series = new Array<number | null>(grid.buckets).fill(null);
  const gaps = list.slice(1).map((r, k) => r.ts - list[k].ts);
  const carry = Math.max(
    (CARRY_BUCKETS + 1) * grid.bucketMs,
    2.5 * (median(gaps) ?? 0),
  );
  let i = -1;
  for (let b = 0; b < grid.buckets; b++) {
    const end = grid.start + (b + 1) * grid.bucketMs;
    while (i + 1 < list.length && list[i + 1].ts < end) i++;
    if (i < 0 || end - list[i].ts > carry) continue;
    const window = list
      .slice(Math.max(0, i - ROLLING_AROUND), i + ROLLING_AROUND + 1)
      .map((r) => r.ms);
    series[b] = round(median(window));
  }
  return series;
}

/** A region's bars from its periods: each bucket's median. */
function periodSeries(list: PlacePeriod[], grid: Grid): Array<number | null> {
  const per: PlacePeriod[][] = Array.from({ length: grid.buckets }, () => []);
  for (const p of list) {
    const b = bucketOf(grid, p.ts);
    if (b >= 0 && b < grid.buckets) per[b].push(p);
  }
  return per.map((items) => round(periodQuantile(items, 0.5)));
}

/** The strip's bars: per bucket, the mean of the counted regions that have one. */
function combine(
  grid: Grid,
  series: Array<Array<number | null>>,
): Array<number | null> {
  return Array.from({ length: grid.buckets }, (_, i) => {
    const values = series
      .map((s) => s[i])
      .filter((v): v is number => v !== null);
    return values.length === 0
      ? null
      : Math.round(values.reduce((a, b) => a + b, 0) / values.length);
  });
}

function meanOf(values: Array<number | null>): number | null {
  const kept = values.filter((v): v is number => v !== null);
  return kept.length === 0
    ? null
    : Math.round(kept.reduce((a, b) => a + b, 0) / kept.length);
}

/**
 * Where each region's drawn times come from: the place they are on the
 * level of, or the one alone when only one had readings enough.
 */
function where(
  levels: Levels,
  byRegion: Map<Region, Array<{ location: string }>>,
): Map<Region, { speedPlace: string | null }> {
  const out = new Map<Region, { speedPlace: string | null }>();
  for (const region of inRegionOrder(byRegion.keys())) {
    const list = byRegion.get(region);
    if (!list) continue;
    const drawn = new Set(list.map((r) => r.location));
    const speed = levels.fastest.get(region) ?? levels.only.get(region);
    out.set(region, {
      speedPlace: speed !== undefined && drawn.has(speed) ? speed : null,
    });
  }
  return out;
}

/** The figures over [since, until) from levelled readings, region by region. */
function readingFigures(
  byRegion: Map<Region, Reading[]>,
  since: number,
  until: number,
): Figures {
  const all: number[] = [];
  const medians: Array<number | null> = [];
  for (const list of byRegion.values()) {
    const values = list
      .filter((r) => r.ts >= since && r.ts < until)
      .map((r) => r.ms);
    if (values.length === 0) continue;
    medians.push(median(values));
    all.push(...values);
  }
  all.sort((a, b) => a - b);
  return {
    medianMs: meanOf(medians),
    p95Ms: all.length === 0 ? null : Math.round(quantile(all, 0.95)),
    n: all.length,
  };
}

/**
 * The counted readings' figures over [since, until), levelled over all of
 * `readings`, or by the `baseline` week before where it compares the
 * places: the 24 hours the API, status.json and the dashboard give.
 */
export function windowFigures(
  readings: Reading[],
  counts: (location: string) => boolean,
  since: number,
  until: number,
  baseline?: PlacePeriod[],
): Figures {
  const { byRegion } = levelReadings(
    readings.filter((r) => r.counted === true || counts(r.location)),
    baseline,
    (r) => r.counted ?? counts(r.location),
  );
  return readingFigures(byRegion, since, until);
}

/**
 * Response times over a range read from the raw checks. `readings` may
 * start before the grid, so its first bars have readings to take a median
 * of. `counts` picks the places whose readings make the strip, its median
 * and its spread, for a reading that does not say itself whether it
 * counted; the regions' own lines use every place. `baseline`, each
 * place's hours in the week before, compares the places where it can.
 */
export function rawResponseTimes(
  readings: Reading[],
  grid: Grid,
  counts: (location: string) => boolean,
  baseline?: PlacePeriod[],
): ResponseTimes {
  const end = grid.start + grid.buckets * grid.bucketMs;
  const all = levelReadings(readings, baseline);
  const regions = new Map<Region, RegionTimes>();
  for (const region of inRegionOrder(all.byRegion.keys())) {
    const list = all.byRegion.get(region);
    if (!list || !list.some((r) => r.ts >= grid.start && r.ts < end)) continue;
    regions.set(region, {
      series: rollingSeries(list, grid),
      medianMs: readingFigures(new Map([[region, list]]), grid.start, end)
        .medianMs,
      speedPlace: all.levels.fastest.get(region) ?? null,
    });
  }
  const mine = levelReadings(
    readings.filter((r) => r.counted === true || counts(r.location)),
    baseline,
    (r) => r.counted ?? counts(r.location),
  );
  const n = new Array<number>(grid.buckets).fill(0);
  for (const list of mine.byRegion.values())
    for (const r of list) {
      const b = bucketOf(grid, r.ts);
      if (b >= 0 && b < grid.buckets) n[b]++;
    }
  const strip = combine(
    grid,
    [...mine.byRegion.values()].map((list) => rollingSeries(list, grid)),
  );
  return {
    buckets: strip.map((ms, i) => ({ ms, n: n[i] })),
    ...readingFigures(mine.byRegion, grid.start, end),
    regions,
    counted: where(mine.levels, mine.byRegion),
  };
}

/**
 * Response times over a range read from the rollups: each place's hours,
 * or days once the hours are added up, levelled the same way, to the home
 * places in `homes` where they can be compared; a bar is the median of its
 * bucket.
 */
export function rollupResponseTimes(
  periods: PlacePeriod[],
  grid: Grid,
  counts: (location: string) => boolean,
  baseline?: PlacePeriod[],
  homes?: ReadonlySet<string>,
): ResponseTimes {
  const all = levelPeriods(periods, baseline, homes);
  const regions = new Map<Region, RegionTimes>();
  for (const region of inRegionOrder(all.byRegion.keys())) {
    const list = all.byRegion.get(region);
    if (!list || list.length === 0) continue;
    regions.set(region, {
      series: periodSeries(list, grid),
      medianMs: round(periodQuantile(list, 0.5)),
      speedPlace: all.levels.fastest.get(region) ?? null,
    });
  }
  const mine = levelPeriods(
    periods.filter((p) => counts(p.location)),
    baseline,
    homes,
  );
  const n = new Array<number>(grid.buckets).fill(0);
  const every: PlacePeriod[] = [];
  const medians: Array<number | null> = [];
  for (const list of mine.byRegion.values()) {
    for (const p of list) {
      const b = bucketOf(grid, p.ts);
      if (b >= 0 && b < grid.buckets) n[b] += p.n;
    }
    every.push(...list);
    medians.push(periodQuantile(list, 0.5));
  }
  const strip = combine(
    grid,
    [...mine.byRegion.values()].map((list) => periodSeries(list, grid)),
  );
  return {
    buckets: strip.map((ms, i) => ({ ms, n: n[i] })),
    medianMs: meanOf(medians),
    p95Ms: round(periodQuantile(every, 0.95)),
    n: every.reduce((s, p) => s + p.n, 0),
    regions,
    counted: where(mine.levels, mine.byRegion),
  };
}
