import type { IssueThrottle } from "@/db/schema";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** A time an issue was told of before, by the release of the events that did it. */
export interface Fire {
  release: string;
  firedAt: number;
}

/**
 * Whether a throttle holds an issue back, by what was sent for it before:
 * once per release (once a day for events without one), or at most every
 * so many minutes. Issue alert rules and the issue emails both use it.
 */
export function throttled(
  throttle: IssueThrottle,
  fires: Fire[],
  release: string,
  now: number,
): boolean {
  if (throttle === "release")
    return release === ""
      ? fires.some((f) => f.release === "" && f.firedAt > now - DAY_MS)
      : fires.some((f) => f.release === release);
  const ms = Number(throttle) * MINUTE_MS;
  return fires.some((f) => f.firedAt > now - ms);
}
