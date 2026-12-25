import type { ChClient } from "@/lib/clickhouse";

/**
 * A team's logs usage for Settings, Logs:
 * today's bytes as intake counts them against the daily cap, which is
 * errors.outcomes' accepted log_byte since midnight UTC by arrival, and
 * the last 30 days by app from errors.logs_volume.
 */

const DAY_MS = 24 * 60 * 60_000;
export const USAGE_DAYS = 30;

/** Midnight UTC of the day `now` is in. */
export function startOfUtcDay(now: number): number {
  return Math.floor(now / DAY_MS) * DAY_MS;
}

/** Bytes intake took today for some apps, as the daily cap counts them. */
export async function todayBytes(
  ch: ChClient,
  appNums: number[],
  now: number,
): Promise<number> {
  if (appNums.length === 0) return 0;
  const rows = await ch.query<{ b: string | number }>(
    `SELECT sum(quantity) AS b FROM errors.outcomes
     WHERE app_num IN {apps:Array(UInt32)}
       AND minute >= toDateTime({day:UInt32}, 'UTC')
       AND category = 'log_byte' AND outcome = 'accepted'`,
    { apps: appNums, day: Math.floor(startOfUtcDay(now) / 1000) },
  );
  return Number(rows[0]?.b ?? 0);
}

export interface AppUsage {
  appNum: number;
  lines: number;
  bytes: number;
}

/** Lines and bytes per app over the last USAGE_DAYS days, today among them, most bytes first. */
export async function usageByApp(
  ch: ChClient,
  appNums: number[],
  now: number,
): Promise<AppUsage[]> {
  if (appNums.length === 0) return [];
  const from = startOfUtcDay(now) - (USAGE_DAYS - 1) * DAY_MS;
  const rows = await ch.query<{
    app_num: number;
    l: string | number;
    b: string | number;
  }>(
    `SELECT app_num, sum(lines) AS l, sum(bytes) AS b FROM errors.logs_volume
     WHERE app_num IN {apps:Array(UInt32)}
       AND minute >= toDateTime({from:UInt32}, 'UTC')
     GROUP BY app_num`,
    { apps: appNums, from: Math.floor(from / 1000) },
  );
  return rows
    .map((r) => ({
      appNum: Number(r.app_num),
      lines: Number(r.l),
      bytes: Number(r.b),
    }))
    .sort((x, y) => y.bytes - x.bytes || x.appNum - y.appNum);
}
