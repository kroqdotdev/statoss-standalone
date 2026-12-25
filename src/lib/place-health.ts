/**
 * A place that fails for nearly every monitor at once is the place at
 * fault, not the sites: its prober lost its network, its DNS, or its
 * clock. Left in, it would paint its region red for every page at once. It
 * is set aside for a while (its region falls back to its other places, or
 * goes unchecked) and the admins are told.
 *
 * It takes many monitors to tell: with a handful, one customer's sites all
 * failing from one region is an outage there, and says nothing about the
 * prober. And another place must see those monitors fine at the same time,
 * or the trouble is everyone's.
 */

/** How far back a place's readings are weighed. */
export const HEALTH_WINDOW_MS = 3 * 60_000;
/** How many monitors a place must have read in the window to be judged. */
export const HEALTH_MIN_MONITORS = 20;
/** The share of them failing that marks the place, and the share another place must stay under. */
export const HEALTH_FAIL_SHARE = 0.8;
/** How long a place stays set aside before it is tried again. */
export const SET_ASIDE_MS = 10 * 60_000;

export interface PlaceHealth {
  /** Per place, per monitor: its latest verdict there. */
  readings: Map<string, Map<string, { ts: number; ok: boolean }>>;
  /** Places set aside, until when. */
  aside: Map<string, number>;
}

export function newPlaceHealth(): PlaceHealth {
  return { readings: new Map(), aside: new Map() };
}

export function noteReading(
  health: PlaceHealth,
  place: string | null | undefined,
  monitorId: string,
  ok: boolean,
  ts: number,
): void {
  if (!place) return;
  let byMonitor = health.readings.get(place);
  if (!byMonitor) {
    byMonitor = new Map();
    health.readings.set(place, byMonitor);
  }
  byMonitor.set(monitorId, { ts, ok });
}

/**
 * The places to leave out now, and those newly set aside, for telling
 * the admins. `keep` is never set aside: this box, whose checks are the last
 * resort anyway.
 */
export function reviewPlaces(
  health: PlaceHealth,
  now: number,
  keep: string | null = null,
): { aside: Set<string>; newly: string[] } {
  const shares = new Map<string, { n: number; failed: number }>();
  for (const [place, byMonitor] of health.readings) {
    let n = 0;
    let failed = 0;
    for (const [monitorId, r] of byMonitor) {
      if (r.ts < now - HEALTH_WINDOW_MS) {
        byMonitor.delete(monitorId);
        continue;
      }
      n++;
      if (!r.ok) failed++;
    }
    if (n === 0) health.readings.delete(place);
    else shares.set(place, { n, failed });
  }
  const judged = [...shares].filter(([, s]) => s.n >= HEALTH_MIN_MONITORS);
  const newly: string[] = [];
  for (const [place, s] of judged) {
    if (place === keep || health.aside.has(place)) continue;
    if (s.failed / s.n < HEALTH_FAIL_SHARE) continue;
    const othersFine = judged.some(
      ([other, o]) =>
        other !== place && o.failed / o.n <= 1 - HEALTH_FAIL_SHARE,
    );
    if (!othersFine) continue;
    health.aside.set(place, now + SET_ASIDE_MS);
    // What it read before is not what it will read when it is back.
    health.readings.delete(place);
    newly.push(place);
  }
  for (const [place, until] of health.aside)
    if (until <= now) health.aside.delete(place);
  return { aside: new Set(health.aside.keys()), newly };
}
