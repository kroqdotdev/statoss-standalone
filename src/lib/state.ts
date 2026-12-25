export type Transition =
  "went-down" | "recovered" | "went-slow" | "back-to-normal" | null;

export interface MonitorState {
  status: "up" | "slow" | "down";
  consecutiveFails: number;
  consecutiveSlow: number;
  since: number;
}

/** What one check found, after the second location has had its say. */
export interface CheckVerdict {
  ok: boolean;
  /**
   * A successful check over the monitor's threshold. Null: the reading came
   * from a location that does not count toward response time, so it says
   * nothing about speed.
   */
  slow: boolean | null;
}

/**
 * How many failed checks in a row make a monitor down, and how many slow
 * ones make it slow: the settings downAfter and slowAfter, which the
 * scheduler passes in. This module stays free of them, since the
 * dashboard's browser code reads it too.
 */
export interface Streaks {
  downAfter: number;
  slowAfter: number;
}

export const DOWN_AFTER_CONSECUTIVE_FAILS = 2;
export const DEFAULT_STREAKS: Streaks = {
  downAfter: DOWN_AFTER_CONSECUTIVE_FAILS,
  slowAfter: 2,
};

/**
 * Down after `downAfter` failed checks in a row (two unless set), back
 * after one success. Slow works the same way: `slowAfter` slow successes
 * in a row, and one fast success ends it. A monitor that comes back slow
 * is "up" first, so the recovery is reported, and turns slow on the next
 * slow check. A success with no word on speed (slow null) is skipped over
 * by the slow count.
 */
export function applyResult(
  prev: MonitorState | undefined,
  verdict: CheckVerdict | boolean,
  now: number,
  streaks: Streaks = DEFAULT_STREAKS,
): { next: MonitorState; transition: Transition } {
  const { ok, slow } =
    typeof verdict === "boolean" ? { ok: verdict, slow: false } : verdict;
  const current: MonitorState = prev ?? {
    status: "up",
    consecutiveFails: 0,
    consecutiveSlow: 0,
    since: now,
  };

  if (!ok) {
    const fails = current.consecutiveFails + 1;
    const goesDown = current.status !== "down" && fails >= streaks.downAfter;
    return {
      next: {
        status: goesDown ? "down" : current.status,
        consecutiveFails: fails,
        consecutiveSlow: 0,
        since: goesDown ? now : current.since,
      },
      transition: goesDown ? "went-down" : null,
    };
  }

  if (current.status === "down") {
    return {
      next: {
        status: "up",
        consecutiveFails: 0,
        consecutiveSlow: slow ? 1 : 0,
        since: now,
      },
      transition: "recovered",
    };
  }

  // Up, with no word on speed: a slow spell neither starts nor ends here.
  if (slow === null)
    return {
      next: {
        status: current.status,
        consecutiveFails: 0,
        consecutiveSlow: current.consecutiveSlow,
        since: current.since,
      },
      transition: null,
    };

  if (!slow) {
    const wasSlow = current.status === "slow";
    return {
      next: {
        status: "up",
        consecutiveFails: 0,
        consecutiveSlow: 0,
        since: wasSlow ? now : current.since,
      },
      transition: wasSlow ? "back-to-normal" : null,
    };
  }

  const slowCount = current.consecutiveSlow + 1;
  const goesSlow = current.status === "up" && slowCount >= streaks.slowAfter;
  return {
    next: {
      status: goesSlow ? "slow" : current.status,
      consecutiveFails: 0,
      consecutiveSlow: slowCount,
      since: goesSlow ? now : current.since,
    },
    transition: goesSlow ? "went-slow" : null,
  };
}

/**
 * One region's up and down for a monitor, from that region's checks alone.
 * Speed is the monitor's, not the region's.
 */
export interface RegionState {
  status: "up" | "down";
  consecutiveFails: number;
  since: number;
  /** When the region last had a verdict. */
  checkedAt?: number;
}

/**
 * A region after one run's verdict there: down after `downAfter` failed
 * runs in a row, back after one that passed, as a monitor was before
 * regions.
 */
export function applyRegionVerdict(
  prev: RegionState | undefined,
  ok: boolean,
  now: number,
  downAfter = DOWN_AFTER_CONSECUTIVE_FAILS,
): RegionState {
  const current: RegionState = prev ?? {
    status: "up",
    consecutiveFails: 0,
    since: now,
  };
  if (!ok) {
    const fails = current.consecutiveFails + 1;
    const goesDown = current.status !== "down" && fails >= downAfter;
    return {
      status: goesDown ? "down" : current.status,
      consecutiveFails: fails,
      since: goesDown ? now : current.since,
      checkedAt: now,
    };
  }
  return {
    status: "up",
    consecutiveFails: 0,
    since: current.status === "down" ? now : current.since,
    checkedAt: now,
  };
}

/** A monitor's transitions, and one more: still down, from other regions. */
export type RegionTransition = Transition | "down-changed";

/**
 * The monitor once its regions have had their say. It is down while a
 * region that counts toward it is down, from the moment the first one went
 * down; a change in which regions are down while it stays down is
 * "down-changed". Speed is judged as before, on the run's counted reading,
 * and only while nothing is down; a failed run that has not taken a region
 * down yet leaves the status alone and ends a slow count.
 */
export function applyRegions(
  prev: MonitorState | undefined,
  input: {
    /** Counted regions down before this run, and after it. */
    prevDown: readonly string[];
    down: readonly string[];
    /** Whether every counted region checked in this run got through. */
    ok: boolean;
    slow: boolean | null;
  },
  now: number,
  streaks: Streaks = DEFAULT_STREAKS,
): { next: MonitorState; transition: RegionTransition } {
  const current: MonitorState = prev ?? {
    status: "up",
    consecutiveFails: 0,
    consecutiveSlow: 0,
    since: now,
  };
  const fails = input.ok ? 0 : current.consecutiveFails + 1;
  const wasDown = current.status === "down";
  if (input.down.length > 0) {
    const same =
      input.prevDown.length === input.down.length &&
      input.down.every((r) => input.prevDown.includes(r));
    return {
      next: {
        status: "down",
        consecutiveFails: fails,
        consecutiveSlow: 0,
        since: wasDown ? current.since : now,
      },
      transition: !wasDown ? "went-down" : same ? null : "down-changed",
    };
  }
  if (wasDown)
    return {
      next: {
        status: "up",
        consecutiveFails: 0,
        consecutiveSlow: input.slow ? 1 : 0,
        since: now,
      },
      transition: "recovered",
    };
  if (!input.ok)
    return {
      next: {
        status: current.status,
        consecutiveFails: fails,
        consecutiveSlow: 0,
        since: current.since,
      },
      transition: null,
    };
  return applyResult(current, { ok: true, slow: input.slow }, now, streaks);
}

export type MonitorStatus = "up" | "slow" | "down" | "unknown";
export type Overall =
  "operational" | "degraded" | "partial" | "major" | "unknown";

/**
 * Rolls monitor statuses up into one headline state. A monitor is
 * "unknown" until its first check has run; unknown monitors never count
 * as up, and a site where nothing has been checked yet is "unknown".
 * Any monitor down outranks any monitor slow.
 */
export function overallStatus(statuses: MonitorStatus[]): Overall {
  // Nothing checked is not the same as everything up.
  if (statuses.length === 0 || statuses.every((status) => status === "unknown"))
    return "unknown";
  if (statuses.every((status) => status === "up")) return "operational";
  const known = statuses.filter((status) => status !== "unknown");
  if (known.every((status) => status === "down")) return "major";
  if (known.some((status) => status === "down")) return "partial";
  if (known.some((status) => status === "slow")) return "degraded";
  return "operational";
}

export type IncidentImpact = "none" | "degraded" | "partial" | "major";

export const SEVERITY: Record<Overall | IncidentImpact, number> = {
  none: 0,
  unknown: 0,
  operational: 1,
  degraded: 2,
  partial: 3,
  major: 4,
};

/**
 * The headline state once open incidents have their say. An incident the
 * owner opened by hand describes a problem the checks cannot see, so its
 * impact outranks a green set of monitors. "unknown" only survives when
 * nothing has been checked and nothing is open.
 */
export function pageOverall(
  statuses: MonitorStatus[],
  impacts: IncidentImpact[],
  /**
   * Every monitor that is down is down from some regions and up in the
   * others: the page is partly down, not down, however many they are.
   */
  regionalOnly = false,
): Overall {
  let overall = overallStatus(statuses);
  if (regionalOnly && overall === "major") overall = "partial";
  for (const impact of impacts) {
    if (impact === "none") continue;
    if (SEVERITY[impact] > SEVERITY[overall]) overall = impact;
  }
  return overall;
}

/**
 * The monitors a page's own status is read from: everything that does not
 * follow a vendor, since a vendor's trouble is shown, not counted. A page
 * of nothing but vendors has only them to speak of, so there they count.
 * The headline, the badge, status.json and the dashboard all use this.
 */
export function ownOf<T>(
  items: T[],
  followsVendor: (item: T) => boolean,
  /** The page's switch: vendors count like any other monitor. */
  vendorsCount = false,
): T[] {
  if (vendorsCount) return items;
  const own = items.filter((item) => !followsVendor(item));
  return own.length > 0 ? own : items;
}

/** Whether every monitor that is down is down from some regions only. */
export function regionalOnly(
  monitors: Array<{ status: string; downFrom?: string[] | null }>,
): boolean {
  const down = monitors.filter((m) => m.status === "down");
  return down.length > 0 && down.every((m) => (m.downFrom ?? []).length > 0);
}
