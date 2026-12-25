/**
 * The limits on errors and messages, all answered with 429 and the
 * headers Sentry's SDKs back off on: a token bucket per key from its
 * rate_per_minute and one per app at APP_RATE_PER_MINUTE (so many keys
 * do not add up to more), the team's monthly_quota for the calendar month
 * (UTC), and the share of that quota one app may use (app_quota_share).
 * Zero means no limit for the key's rate and the team's quota.
 */

/**
 * Events a minute one app may send over all its keys, as many as the most a
 * key may be given (KEY_RATE_MAX in src/lib/dsn-protection.ts, which
 * intake cannot import; a test keeps the two equal).
 */
export const APP_RATE_PER_MINUTE = 1_200;

/** Seconds an SDK waits after a rate limit. */
export const RATE_RETRY_S = 60;
/** At most this long after the quota runs out, so a raised quota is seen. */
export const QUOTA_RETRY_MAX_S = 3600;

export interface Refusal {
  /** Sentry's scope words: `key` for the key's rate, `project` for the app's share, `organization`. */
  scope: "key" | "project" | "organization";
  /** Errors: rate_limited, usage_exceeded, app_quota; logs (logs.ts): rate, daily_cap, busy. */
  reason:
    | "rate_limited"
    | "usage_exceeded"
    | "app_quota"
    | "rate"
    | "daily_cap"
    | "busy";
  retryAfter: number;
}

interface Bucket {
  tokens: number;
  at: number;
}

/**
 * A bucket per name, holding up to a minute's worth of tokens and refilled
 * smoothly, so an app may burst its whole minute at once and then sends
 * at its rate.
 */
export class Buckets {
  private buckets = new Map<string, Bucket>();

  /** The bucket as it stands at `now`: made full if new, else refilled. */
  private fill(name: string, perMinute: number, now: number): Bucket {
    let bucket = this.buckets.get(name);
    if (!bucket) {
      bucket = { tokens: perMinute, at: now };
      this.buckets.set(name, bucket);
    } else {
      bucket.tokens = Math.min(
        perMinute,
        bucket.tokens + ((now - bucket.at) * perMinute) / 60_000,
      );
      bucket.at = now;
    }
    return bucket;
  }

  take(name: string, perMinute: number, now: number): boolean {
    if (perMinute <= 0) return true;
    const bucket = this.fill(name, perMinute, now);
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  /**
   * One token from each of these buckets, or from none: the index of the
   * first bucket without one when there is not, else -1. A bucket with
   * 0 a minute has no limit and gives nothing to take.
   */
  takeEach(
    buckets: readonly { name: string; perMinute: number }[],
    now: number,
  ): number {
    const held = buckets.map((b) =>
      b.perMinute > 0 ? this.fill(b.name, b.perMinute, now) : null,
    );
    const short = held.findIndex(
      (bucket) => bucket !== null && bucket.tokens < 1,
    );
    if (short >= 0) return short;
    for (const bucket of held) if (bucket) bucket.tokens -= 1;
    return -1;
  }

  /**
   * Takes `n` tokens at once, or none: the seconds until there would be
   * enough when there are not, else 0.
   */
  takeMany(name: string, perMinute: number, n: number, now: number): number {
    if (perMinute <= 0 || n <= 0) return 0;
    const bucket = this.fill(name, perMinute, now);
    if (bucket.tokens < n)
      return Math.max(
        1,
        Math.ceil(((Math.min(n, perMinute) - bucket.tokens) * 60) / perMinute),
      );
    bucket.tokens -= n;
    return 0;
  }

  /** Gives back tokens taken for lines that were not kept after all. */
  giveBack(name: string, perMinute: number, n: number): void {
    const bucket = this.buckets.get(name);
    if (bucket) bucket.tokens = Math.min(perMinute, bucket.tokens + n);
  }

  /** Forgets buckets that have been full a while; they start full again. */
  prune(now: number): void {
    for (const [name, bucket] of this.buckets)
      if (now - bucket.at > 5 * 60_000) this.buckets.delete(name);
  }

  get size(): number {
    return this.buckets.size;
  }
}

/** "2026-10" for a time in October 2026, UTC. */
export function monthOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 7);
}

export function monthStart(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

export function secondsToMonthEnd(ms: number): number {
  const d = new Date(ms);
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  return Math.max(1, Math.ceil((next - ms) / 1000));
}

/**
 * Errors and messages accepted this calendar month (UTC), per team, against
 * the monthly quota. Counted here as they are accepted, and raised to what errors.outcomes says on each reload,
 * which covers a restart without losing what was counted since the last
 * flush.
 */
export class Quotas {
  private month = "";
  private used = new Map<string, number>();

  private roll(now: number): void {
    const month = monthOf(now);
    if (month !== this.month) {
      this.month = month;
      this.used.clear();
    }
  }

  allows(team: string, quota: number, now: number): boolean {
    if (quota <= 0) return true;
    this.roll(now);
    return (this.used.get(team) ?? 0) < quota;
  }

  count(team: string, now: number, n = 1): void {
    this.roll(now);
    this.used.set(team, (this.used.get(team) ?? 0) + n);
  }

  usedBy(team: string, now: number): number {
    this.roll(now);
    return this.used.get(team) ?? 0;
  }

  /** The month's counts as stored, for the month they were read in. */
  load(counts: Map<string, number>, readAt: number): void {
    // Counts read just before a month ended are last month's.
    if (this.month && monthOf(readAt) < this.month) return;
    this.roll(readAt);
    for (const [team, n] of counts)
      this.used.set(team, Math.max(this.used.get(team) ?? 0, n));
  }
}

/** Seconds a team over a monthly limit waits: the month's end, an hour at most. */
export function monthCapRetry(now: number): number {
  return Math.min(secondsToMonthEnd(now), QUOTA_RETRY_MAX_S);
}

export function quotaRefusal(now: number): Refusal {
  return {
    scope: "organization",
    reason: "usage_exceeded",
    retryAfter: monthCapRetry(now),
  };
}

/**
 * What an app may use of its team's month: the team's quota times the
 * app's share. 0 when the app has no cap of its own (a team without a
 * quota, or a share of 100 or more, which is the team's quota itself);
 * else at least 1.
 */
export function appCap(monthlyQuota: number, appShare: number): number {
  if (monthlyQuota <= 0 || appShare <= 0 || appShare >= 100) return 0;
  return Math.max(1, Math.floor((monthlyQuota * appShare) / 100));
}

/** The app is past its share of the team's month: until the month's end, an hour at most. */
export function appQuotaRefusal(now: number): Refusal {
  return {
    scope: "project",
    reason: "app_quota",
    retryAfter: monthCapRetry(now),
  };
}

export function rateRefusal(): Refusal {
  return { scope: "key", reason: "rate_limited", retryAfter: RATE_RETRY_S };
}

/** The app is past its events a minute over all its keys. */
export function appRateRefusal(): Refusal {
  return { scope: "project", reason: "rate_limited", retryAfter: RATE_RETRY_S };
}

/**
 * X-Sentry-Rate-Limits: `<seconds>:<categories>:<scope>:<reason>`, one
 * per refusal, comma separated.
 */
export function rateLimitsHeader(
  refusals: { categories: string[]; refusal: Refusal }[],
): string {
  return refusals
    .map(
      ({ categories, refusal }) =>
        `${refusal.retryAfter}:${categories.join(";")}:${refusal.scope}:${refusal.reason}`,
    )
    .join(", ");
}

/** "2026-10-08" for a time on 8 October 2026, UTC. */
export function dayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function dayStart(ms: number): number {
  return Math.floor(ms / 86_400_000) * 86_400_000;
}

export function secondsToMidnight(ms: number): number {
  return Math.max(1, Math.ceil((dayStart(ms) + 86_400_000 - ms) / 1000));
}

/**
 * Log bytes taken today (UTC, by arrival), per team, against the team's
 * daily cap: counted here as lines are taken, and raised to what
 * errors.outcomes says (accepted log_byte) on each reload, as the monthly
 * quotas are.
 */
export class DailyBytes {
  private day = "";
  private used = new Map<string, number>();
  /** Yesterday's, for requests received before midnight and handled after. */
  private prevDay = "";
  private prev = new Map<string, number>();

  /**
   * The counts of the day `at` falls on. Days only move forward: a
   * request received before midnight but handled after one received
   * after it counts under its own day, and never clears today's.
   */
  private counts(at: number): Map<string, number> | null {
    const day = dayOf(at);
    if (day > this.day) {
      if (this.day) {
        this.prevDay = this.day;
        this.prev = this.used;
      }
      this.day = day;
      this.used = new Map();
    }
    if (day === this.day) return this.used;
    if (day === this.prevDay) return this.prev;
    return null;
  }

  /** True while the team is under its cap on the day `now` falls on; 0 is no cap. */
  allows(team: string, cap: number, now: number): boolean {
    if (cap <= 0) return true;
    const counts = this.counts(now);
    return !counts || (counts.get(team) ?? 0) < cap;
  }

  add(team: string, bytes: number, now: number): void {
    const counts = this.counts(now);
    counts?.set(team, (counts.get(team) ?? 0) + bytes);
  }

  usedBy(team: string, now: number): number {
    return this.counts(now)?.get(team) ?? 0;
  }

  /** The day's bytes as stored, for the day they were read on. */
  load(counts: Map<string, number>, readAt: number): void {
    const day = this.counts(readAt);
    if (!day) return;
    for (const [team, n] of counts)
      day.set(team, Math.max(day.get(team) ?? 0, n));
  }
}

/** At most this long after the cap is reached, so a raised cap is seen. */
export const DAILY_RETRY_MAX_S = 3600;

export function dailyCapRetry(now: number): number {
  return Math.min(secondsToMidnight(now), DAILY_RETRY_MAX_S);
}
