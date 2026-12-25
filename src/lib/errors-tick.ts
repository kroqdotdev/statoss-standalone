import type { Db } from "@/db";
import type { ChClient } from "./clickhouse";
import {
  clickhouseNow,
  KEYS_PUSH_MS,
  pushKeys,
  takeKeyPush,
} from "./errors-sync";
import { alertOnVolume, pullAndAlert } from "./issue-alerts";
import { checkLogRules } from "./log-alerts";
import { rereadChanged } from "./schema-sync";

/**
 * The scheduler's errors tick: every few seconds
 * the keys go to ClickHouse and the groups it received come back as
 * issues; once a minute each, the issue alert rules that count events and
 * the log alert rules are read. The pull has its own running flag, as the
 * volume alerts and the log alerts each have theirs, so a slow log check
 * never holds up the issue pull. When the pull fails, the next try waits
 * longer, from the tick's own length up to a minute, and starts again from
 * the tick's length after a success, so a ClickHouse that is away is
 * logged once a minute, not every few seconds. While the pull finds
 * ClickHouse away the volume and log reads wait for it: they would fail the
 * same way, and the pull, every few seconds, is the first to see it back.
 */

/** The longest wait between pulls after failures. */
export const ERRORS_BACKOFF_MAX_MS = 60_000;

/**
 * The wait after the nth failure in a row: `base` for the first (the next
 * tick), doubling to ERRORS_BACKOFF_MAX_MS. 0 before any.
 */
export function errorsBackoff(failures: number, baseMs: number): number {
  if (failures <= 0) return 0;
  return Math.min(ERRORS_BACKOFF_MAX_MS, baseMs * 2 ** (failures - 1));
}

/**
 * What a failed job logs: a ClickHouse that did not answer in one line, as
 * it comes back every minute while the box is away; anything else whole.
 */
export function failureOf(err: unknown): unknown {
  if (!unanswered(err)) return err;
  const cause = (err as { cause?: { code?: unknown } }).cause?.code;
  return typeof cause === "string" ? `${err.message}, ${cause}` : err.message;
}

/** Whether a job failed because ClickHouse did not answer at all. */
function unanswered(err: unknown): err is Error {
  return (
    err instanceof Error &&
    (err.name === "TimeoutError" ||
      err.name === "AbortError" ||
      (err instanceof TypeError && err.message === "fetch failed"))
  );
}

/** What the tick calls; replaced in tests. */
export interface ErrorsSteps {
  clock(ch: ChClient, now: number): Promise<number>;
  takeKeyPush(): boolean;
  pushKeys(ch: ChClient, db: Db, now: number): Promise<unknown>;
  pull(ch: ChClient, db: Db, now: number, chNow: number): Promise<unknown>;
  reread(ch: ChClient, db: Db): Promise<unknown>;
  volume(ch: ChClient, db: Db, now: number, chNow: number): Promise<unknown>;
  logs(ch: ChClient, db: Db, now: number, chNow: number): Promise<unknown>;
}

const STEPS: ErrorsSteps = {
  clock: clickhouseNow,
  takeKeyPush,
  pushKeys,
  pull: pullAndAlert,
  reread: rereadChanged,
  volume: alertOnVolume,
  logs: checkLogRules,
};

export interface ErrorsTickOptions {
  /** The tick's length, the pull's cadence and its shortest backoff. */
  tickMs: number;
  /** How often the issue volume alerts are read. */
  volumeMs: number;
  /** How often the log alert rules are checked. */
  logAlertsMs: number;
  /** The ClickHouse client, null when none is set. */
  ch: () => ChClient | null;
  /** Whether this box may run the sync at all: the writer, not fenced. */
  active: () => boolean;
  now?: () => number;
  steps?: Partial<ErrorsSteps>;
}

/** Slack for an interval's jitter: a wait of one tick is the next tick. */
const JITTER_MS = 1_000;

/**
 * Makes the tick function the scheduler runs on its interval. Each of its
 * three jobs keeps its own running flag; ClickHouse's clock, not this
 * box's, ends their windows.
 */
export function createErrorsTick(db: Db, o: ErrorsTickOptions): () => void {
  const steps: ErrorsSteps = { ...STEPS, ...o.steps };
  const clock = o.now ?? Date.now;
  let keysPushedAt = 0;
  let volumeAt = 0;
  let logAlertsAt = 0;
  let pulling = false;
  let volumeRunning = false;
  let logsRunning = false;
  let failures = 0;
  let retryAt = 0;
  // The key push backs off on its own, so a push ClickHouse refuses (a
  // schema the box has not caught up with) holds up nobody's issues.
  let pushFailures = 0;
  let pushRetryAt = 0;
  // An ask that could not be pushed yet, kept here rather than asked again:
  // asking (wantKeyPush) starts a run at once.
  let held = false;
  // The last pull found ClickHouse away. A pull that failed for any other
  // reason holds nothing up: the volume and log reads may well work.
  let away = false;

  const pull = (ch: ChClient, now: number) => {
    if (pulling || now < retryAt) return;
    pulling = true;
    (async () => {
      const chNow = await steps.clock(ch, now);
      const asked = steps.takeKeyPush() || held;
      held = false;
      if (asked || now - keysPushedAt >= KEYS_PUSH_MS) {
        if (now < pushRetryAt) {
          // Backing off: the ask stays for the next try.
          if (asked) held = true;
        } else {
          try {
            await steps.pushKeys(ch, db, now);
            keysPushedAt = now;
            pushFailures = 0;
            pushRetryAt = 0;
          } catch (err) {
            // The ask stays: the next try pushes.
            if (asked) held = true;
            // ClickHouse away: the pull would fail as well, so the whole
            // sync backs off.
            if (unanswered(err)) throw err;
            // Refused for another reason: the pull and the re-read still
            // run, so every team's issues keep coming in.
            pushFailures++;
            const wait = errorsBackoff(pushFailures, o.tickMs);
            pushRetryAt = now + wait - JITTER_MS;
            console.error(
              `[scheduler] key push failed (${pushFailures} in a row, next try in ${Math.round(wait / 1000)} s)`,
              failureOf(err),
            );
          }
        }
      }
      await steps.pull(ch, db, now, chNow);
      await steps.reread(ch, db);
    })()
      .then(() => {
        failures = 0;
        retryAt = 0;
        away = false;
      })
      .catch((err: unknown) => {
        failures++;
        away = unanswered(err);
        const wait = errorsBackoff(failures, o.tickMs);
        retryAt = now + wait - JITTER_MS;
        console.error(
          `[scheduler] errors sync failed (${failures} in a row, next try in ${Math.round(wait / 1000)} s)`,
          failureOf(err),
        );
      })
      .finally(() => {
        pulling = false;
      });
  };

  const volume = (ch: ChClient, now: number) => {
    if (volumeRunning || away || now - volumeAt < o.volumeMs) return;
    volumeRunning = true;
    volumeAt = now;
    (async () => {
      await steps.volume(ch, db, now, await steps.clock(ch, now));
    })()
      .catch((err: unknown) =>
        console.error("[scheduler] issue volume alerts failed", failureOf(err)),
      )
      .finally(() => {
        volumeRunning = false;
      });
  };

  // Log alert rules (src/lib/log-alerts.ts).
  const logs = (ch: ChClient, now: number) => {
    if (logsRunning || away || now - logAlertsAt < o.logAlertsMs) return;
    logsRunning = true;
    logAlertsAt = now;
    (async () => {
      await steps.logs(ch, db, now, await steps.clock(ch, now));
    })()
      .catch((err: unknown) =>
        console.error("[scheduler] log alerts failed", failureOf(err)),
      )
      .finally(() => {
        logsRunning = false;
      });
  };

  return () => {
    if (!o.active()) return;
    const ch = o.ch();
    if (!ch) return;
    const now = clock();
    pull(ch, now);
    volume(ch, now);
    logs(ch, now);
  };
}
