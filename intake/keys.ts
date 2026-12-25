import type { Store } from "./clickhouse.ts";
import { readOrigins } from "./origins.ts";

/**
 * The live keys, from the snapshots the app writes into ClickHouse (its
 * src/lib/errors-sync.ts). Intake reads the
 * newest snapshot's row every 2 seconds and, when it changed, that
 * snapshot's keys. Until one has loaded intake cannot tell a good key from
 * a bad one; a snapshot with no rows means no key is valid.
 */

export interface AppKey {
  key: string;
  appNum: number;
  appId: string;
  teamId: string;
  /** Errors and messages a month for the team; 0 for no limit. */
  monthlyQuota: number;
  retentionDays: number;
  /**
   * Events a minute this key may send; 0 for no limit. The app pushes
   * the key's own (10 to 1,200).
   */
  ratePerMinute: number;
  /**
   * The websites the key may be used from (origins.ts): host names, lower
   * case, with an optional leading `*.`. Empty for any, as rows without the
   * column are.
   */
  allowedOrigins: string[];
  /**
   * The share of the team's monthly quota this key's app may use, in
   * percent; 100 (or 0) for no cap of its own, as rows without the
   * column carry.
   */
  appShare: number;
  /** The team has logs: lines are taken from this key. */
  logsOn: boolean;
  /** Log bytes a day for the team; 0 for no cap. */
  logsDailyBytes: number;
  logsRetentionDays: number;
}

/**
 * How often the newest snapshot is looked for: a key's new allowed
 * websites or rate holds within a few seconds of the app's push. The
 * look is one row of a small table.
 */
export const KEYS_EVERY_MS = 2_000;
/** Intake is unhealthy when ClickHouse has not answered a look for this long. */
export const KEYS_STALE_MS = 30_000;

export class Keys {
  /** The snapshot loaded, as ClickHouse writes a UInt64: in text. */
  snapshot: string | null = null;
  /** When ClickHouse last answered a poll. */
  lastAnswer = 0;
  private byKey = new Map<string, AppKey>();
  private teams = new Map<number, string>();

  get loaded(): boolean {
    return this.snapshot !== null;
  }

  get size(): number {
    return this.byKey.size;
  }

  /** The key's row when it is live and belongs to app `num`. */
  find(key: string, num: number): AppKey | undefined {
    const row = this.byKey.get(key);
    return row && row.appNum === num ? row : undefined;
  }

  /** The key's row when it is live: a key names one app (the log paths). */
  byKeyOnly(key: string): AppKey | undefined {
    return this.byKey.get(key);
  }

  teamOf(appNum: number): string | undefined {
    return this.teams.get(appNum);
  }

  /** Loads the newest snapshot when it changed; true when it did. */
  async poll(store: Store, now: number): Promise<boolean> {
    const [newest] = await store.select(
      "SELECT snapshot, rows FROM errors.app_keys_snapshots ORDER BY snapshot DESC LIMIT 1 FORMAT JSONEachRow",
    );
    this.lastAnswer = now;
    // An empty table (every snapshot past its TTL) keeps what was loaded.
    if (!newest) return false;
    const snapshot = String(newest.snapshot);
    if (snapshot === this.snapshot) return false;
    // Every column, not a list: a table a release behind this image (a
    // column not added yet) still answers, and keyOf reads what
    // is not there as today's behaviour.
    const rows = await store.select(
      "SELECT * FROM errors.app_keys WHERE snapshot = {snapshot:UInt64} FORMAT JSONEachRow",
      { snapshot },
    );
    // The snapshot's row is written after its keys, so they should all be
    // there; if not, try again on the next poll.
    if (rows.length < Number(newest.rows)) return false;
    this.use(snapshot, rows.map(keyOf));
    return true;
  }

  use(snapshot: string, keys: AppKey[]): void {
    this.byKey = new Map(keys.map((k) => [k.key, k]));
    this.teams = new Map(keys.map((k) => [k.appNum, k.teamId]));
    this.snapshot = snapshot;
  }
}

function keyOf(row: Record<string, unknown>): AppKey {
  return {
    key: String(row.key).toLowerCase(),
    appNum: Number(row.app_num),
    appId: String(row.app_id),
    teamId: String(row.team_id),
    monthlyQuota: Number(row.monthly_quota),
    retentionDays: Number(row.retention_days),
    ratePerMinute: Number(row.rate_per_minute),
    allowedOrigins: readOrigins(row.allowed_origins),
    appShare: Number(row.app_quota_share ?? 100),
    logsOn: Number(row.logs_on ?? 0) === 1,
    logsDailyBytes: Number(row.logs_daily_bytes ?? 0),
    logsRetentionDays: Number(row.logs_retention_days ?? 14) || 14,
  };
}
