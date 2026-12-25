/** Per category (or "all"), the time in ms until which nothing is sent. */
export type RateLimits = Record<string, number>;

const DEFAULT_RETRY_MS = 60_000;

export function parseRetryAfter(header: string, now: number): number {
  const seconds = parseInt(header, 10);
  if (!Number.isNaN(seconds)) return seconds * 1000;
  const date = Date.parse(header);
  if (!Number.isNaN(date)) return date - now;
  return DEFAULT_RETRY_MS;
}

/**
 * Applies a response's limits as Sentry's SDKs do. X-Sentry-Rate-Limits
 * entries are "seconds:categories:scope:reason", categories split by ";" and
 * empty for all. Its scope (key, project, organization) and reason (such as
 * usage_exceeded) do not change what the client does: wait, then try again.
 */
export function updateRateLimits(
  limits: RateLimits,
  status: number,
  rateLimitHeader: string | null | undefined,
  retryAfterHeader: string | null | undefined,
  now: number,
): RateLimits {
  const next = { ...limits };
  if (rateLimitHeader) {
    for (const entry of rateLimitHeader.trim().split(",")) {
      const [retryAfter, categories] = entry.trim().split(":", 2);
      const seconds = parseInt(retryAfter, 10);
      const until = now + (Number.isNaN(seconds) ? 60 : seconds) * 1000;
      if (!categories) {
        next.all = until;
      } else {
        for (const category of categories.split(";")) {
          if (category) next[category] = until;
        }
      }
    }
  } else if (retryAfterHeader) {
    next.all = now + parseRetryAfter(retryAfterHeader, now);
  } else if (status === 429) {
    next.all = now + DEFAULT_RETRY_MS;
  }
  return next;
}

export function isRateLimited(
  limits: RateLimits,
  category: string,
  now: number,
): boolean {
  return (limits[category] || limits.all || 0) > now;
}
