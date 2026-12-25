import { serverLimits } from "./server-limits";
import { adminAddresses } from "./admin";
import { pruneAudit } from "./audit";
import { pruneViewerTokens } from "./page-viewers";
import { pruneOAuth } from "./oauth";
import { pruneExpiredAuth } from "./sessions";
import { warnExpiringCertificates } from "./sso-mail";
import { pruneComponentStates } from "./component-history";
import type Database from "better-sqlite3";
import { and, asc, eq, isNull, ne, or } from "drizzle-orm";
import { getDrizzle, getSqlite, type Db } from "@/db";
import { monitor, statusPage, user, type MonitorType } from "@/db/schema";
import {
  sendAlerts,
  type AlertDestination,
  type AlertEvent,
  type AlertResult,
} from "./alerts";
import {
  pageDestinations,
  pageTicked,
  tickedByPage,
} from "./alert-destinations";
import { dueNudges, nudgeStillTrue } from "./incident-nudge";
import {
  actionLinks,
  alertChanged,
  alertEventStillTrue,
  currentDestinations,
  pushoverCallback,
  recordAlertResults,
  repeatAlerts,
  runEscalations,
} from "./alert-paging";
import {
  MONITOR_SCOPE,
  monitorAlert,
  pruneAlerts,
  resolveAlert,
  triggerAlert,
} from "./alert-records";
import { clickhouse } from "./clickhouse";
import { createErrorsTick } from "./errors-tick";
import { onKeyPush } from "./key-push";
import { sendSummaries } from "./alert-flood";
import {
  expireAcknowledgements,
  mendGroups,
  releaseMaintenanceHolds,
} from "./alert-jobs";
import { tendSchedules } from "./schedule-jobs";
import { startEscalation } from "./escalation";
import { pruneOverrides } from "./schedules";
import {
  abandonDelivery,
  dueDeliveries,
  pruneDeliveries,
  settleDelivery,
} from "./deliveries";
import {
  LATENCY_TYPES,
  monitorSpec,
  REMOTE_TYPES,
  checkIntervalSeconds,
  withCheckSettings,
  type CheckOutcome,
  type CheckSpec,
} from "./checker";
import {
  backfillRollups,
  getRegionStates,
  stillLive,
  getState,
  insertCheck,
  insertRegionCheck,
  markRegionOutages,
  backfillOutages,
  latestCheck,
  failingSince,
  finishPlaceHours,
  regionFailingSince,
  pruneOldChecks,
  pruneOldRollups,
  readingLocation,
  rollUpOldHours,
  setRegionStates,
  setState,
  type CheckRow,
} from "./checks";
import {
  homesFor,
  namedHomes,
  newHomeMemory,
  noteHomeReadings,
  placeOnTurn,
  type HomeMemory,
  type HomeNow,
} from "./home-places";
import { bumpCheckVersion } from "./data-version";
import { pruneDeploys } from "./deploys";
import { env } from "./env";
import { formatDuration } from "./format";
import { primeHostStats } from "./host";
import {
  incidentMessage,
  maintenanceReminderMessage,
  type SubscriberMessage,
} from "./emails/subscriber";
import {
  activeMaintenance,
  inMaintenance,
  incidentMonitorIds,
  markNotified,
  noteBackOnWatch,
  noteFailingAgain,
  openAutoIncident,
  openAutoIncidentFor,
  heldRecoveries,
  endHeldRecoveries,
  endWatch,
  resolveAutoIncident,
  unnotifiedOutages,
  latestUpdate,
  noteRegionsChanged,
  type MaintenanceWindow,
} from "./incidents";
import {
  completeDueMaintenance,
  dueMaintenanceReminders,
  markReminded,
  planDueWindows,
} from "./maintenance";
import { activeMonitorsByUser } from "./limits";
import {
  countsForLatency,
  homePlacesFor,
  homeRegion as boxRegion,
  latencyLocationsFor,
  locationLabel,
} from "./locations";
import {
  storedThresholds,
  thresholdAt,
  type RegionThresholds,
} from "./slow-thresholds";
import { recordCheck, recordFailedTick, recordTick } from "./metrics";
import { pageUrl } from "./pages";
import {
  newPlaceHealth,
  noteReading,
  reviewPlaces,
  type PlaceHealth,
} from "./place-health";
import {
  checkFrom,
  confirmRemotely,
  homeLocation,
  onlinePlaces,
  spareLocations,
  turnLocations,
  type LocatedOutcome,
} from "./prober";
import { ensureProbers } from "./prober-registry";
import { inRegionOrder, regionName, regionOf, type Region } from "./regions";
import { sendDueReports } from "./reports";
import {
  applyRegions,
  applyRegionVerdict,
  type CheckVerdict,
  type RegionState,
  type Streaks,
} from "./state";
import { setting } from "./settings";
import {
  reachesViewers,
  mailSubscribers,
  pruneUnconfirmedSubscribers,
  sendToSubscriber,
} from "./subscribers";
import { subscriber as subscriberTable } from "@/db/schema";
import { fetchVendor, refreshVendors, type VendorChange } from "./vendors";
import { vendorAlerts } from "./vendor-alerts";
import { alertsFrom, sendMail } from "./mail";
import { limiter } from "../../prober/limit.mjs";
import { liveMonitor } from "./monitor-live";

/** How long a region's state is kept after its places stop answering. */
export const REGION_FORGET_MS = 30 * 60_000;

/**
 * How often the scheduler wakes up, unless the setting checkIntervalSeconds
 * says otherwise: read once, at start. A monitor with a longer interval of
 * its own skips ticks.
 */
export const TICK_SECONDS = 60;

const globalTick = globalThis as { __statossTickSeconds?: number };

/** The tick in force: the setting as it was when the scheduler started. */
export function tickSeconds(): number {
  return (globalTick.__statossTickSeconds ??= setting("checkIntervalSeconds"));
}
/** How often escalations and people's pages are looked at between ticks. */
export const ESCALATION_SECONDS = 15;

/** How often this server trades keys and groups with ClickHouse. */
export const ERRORS_SYNC_SECONDS = 5;
/** How often issue alert rules that count events read ClickHouse. */
export const ISSUE_VOLUME_MS = 60_000;
/** How often log alert rules are checked. */
export const LOG_ALERTS_MS = 60_000;
/**
 * How many jobs run at once (the setting concurrentChecks, read at start;
 * this is its default), counted from the moment each starts, not
 * while it waits for its place in the spread. It is the scheduler's only
 * back-pressure: a job waiting on a prober holds nothing here, but a
 * prober that is handed more than it can answer in time answers nothing
 * in time, and in a wide outage every job asks another location for a
 * second opinion. 200 at a time keeps what the probers are asked within
 * what they answer inside the 20 and 30 second windows; beyond that jobs
 * wait for a turn and the tick runs long, as it should.
 */
export const CONCURRENT_JOBS = 200;
/**
 * A tick's checks are spread over three quarters of it instead of all
 * opening in the same instant. Seven checks fired together on a two-core
 * box read 150 to 400 ms for sites a lone check reaches in 40; each one's
 * clock was counting the others' TLS handshakes and, for the box's own
 * pages, its own rendering. The window stops short of the tick so the last
 * check has time to finish, and be confirmed, before the next one.
 */
export const TICK_SPREAD_SHARE = 0.75;
/**
 * The rollups are kept at least this long, whatever historyDays says: the
 * monthly report and the uptime budget read the past month.
 */
export const MIN_HISTORY_DAYS = 35;
const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/**
 * "Still down" repeats go by email at most every emailRepeatMinutes,
 * whatever the page's repeat interval, and at most emailRepeats times in
 * one outage (both settings). Alert email often leaves through one mail
 * account with a daily allowance; one monitor repeating every minute would
 * send 288 a day. Every other destination keeps the page's interval.
 */
export interface EmailRepeats {
  minutes: number;
  perOutage: number;
}

function emailRepeats(): EmailRepeats {
  return {
    minutes: setting("emailRepeatMinutes"),
    perOutage: setting("emailRepeats"),
  };
}

/** Everything one tick needs to know about a monitor. */
export interface MonitorJob {
  id: string;
  name: string;
  pageId: string;
  type: MonitorType;
  url: string;
  spec: CheckSpec;
  /** heartbeat only: when the last ping came and the rhythm expected. */
  heartbeat: {
    lastAt: number | null;
    periodSeconds: number;
    graceSeconds: number;
    /** The clock starts here when no ping has arrived yet. */
    createdAt: number;
  } | null;
  /** A successful check slower than this is slow. Null turns it off. */
  slowThresholdMs: number | null;
  /** Some regions' own thresholds. */
  slowThresholds?: RegionThresholds | null;
  page: {
    name: string;
    /** Where alerts send people: the custom domain when it has one. */
    url: string;
    alertsEnabled: boolean;
  };
  /** Where alerts go, or null when the page has alerts off. */
  channels: AlertDestination[] | null;
  /**
   * On-call: the team has it, so an outage opens an alert that can be
   * acknowledged, which stops the "still down" notices.
   */
  onCall: boolean;
  /** Minutes between "still down" notices. 0 is off. */
  repeatAlertMinutes: number;
  /**
   * Minutes one region of several stays down before the monitor is called
   * down. Left out or 0: at once.
   */
  regionHoldMinutes?: number;
  /** How long an outage lasts before the page's subscribers hear of it. */
  subscriberOutageMinutes: number;
  /** Whether pages may have subscribers (the setting maxSubscribers). */
  subscribersEnabled: boolean;
  /**
   * The locations whose readings count toward response time and slowness:
   * the monitor's choice, else its page's. Null: this box's region.
   */
  latencyLocations: string[] | null;
  /**
   * The regions whose checks count toward uptime and the monitor's state:
   * the page's choice. Null: all of them.
   */
  uptimeRegions: string[] | null;
  /** Checked from this region's places alone, for a site behind an allowlist. */
  pinnedRegion?: string | null;
  /**
   * The places the owner named to run their regions' turns, at most one a
   * region: the monitor's choice, else its page's. Null or a region left
   * out: its fastest place (src/lib/home-places.ts).
   */
  homePlaces?: string[] | null;
  intervalSeconds: number;
  retentionDays: number;
}

/**
 * Every monitor the server's limits keep active, with the interval and
 * retention attached. Pages and monitors past the limits are left out,
 * which is how lowering a limit pauses them.
 */
export function loadJobs(db: Db): MonitorJob[] {
  const limits = serverLimits();
  const check = {
    timeoutSeconds: setting("checkTimeoutSeconds"),
    userAgent: setting("userAgent"),
  };
  // Per user: the active pages, each with the monitors the limits allow.
  const activeByUser = new Map<string, Map<string, Set<string>>>();
  const rows = db
    .select({
      monitor,
      userId: statusPage.userId,
      pageName: statusPage.name,
      slug: statusPage.slug,
      customDomain: statusPage.customDomain,
      alertsEnabled: statusPage.alertsEnabled,
      alertOwnerEmail: statusPage.alertOwnerEmail,
      repeatAlertMinutes: statusPage.repeatAlertMinutes,
      regionHoldMinutes: statusPage.regionHoldMinutes,
      subscriberOutageMinutes: statusPage.subscriberOutageMinutes,
      pageLatencyLocations: statusPage.latencyLocations,
      pageHomePlaces: statusPage.homePlaces,
      uptimeRegions: statusPage.uptimeRegions,
      ownerEmail: user.email,
    })
    .from(monitor)
    .innerJoin(statusPage, eq(monitor.pageId, statusPage.id))
    .innerJoin(user, eq(statusPage.userId, user.id))
    // An archived monitor is not checked.
    .where(liveMonitor)
    .orderBy(asc(monitor.position), asc(monitor.createdAt))
    .all();
  const ticked = tickedByPage(db);
  const jobs: MonitorJob[] = [];
  for (const row of rows) {
    const m = row.monitor;
    // A component has no check; its state is set by hand or by an incident.
    if (m.type === "component") continue;
    let active = activeByUser.get(row.userId);
    if (!active) {
      active = activeMonitorsByUser(db, row.userId, limits);
      activeByUser.set(row.userId, active);
    }
    if (!active.get(m.pageId)?.has(m.id)) continue;
    const channels = pageDestinations(
      row,
      row.ownerEmail,
      ticked.get(m.pageId) ?? [],
    );
    jobs.push({
      id: m.id,
      name: m.name,
      pageId: m.pageId,
      type: m.type,
      url: m.url,
      spec: withCheckSettings(monitorSpec(m), check),
      heartbeat:
        m.type === "heartbeat"
          ? {
              lastAt: m.heartbeatLastAt,
              periodSeconds: m.heartbeatPeriodSeconds ?? 3600,
              graceSeconds: m.heartbeatGraceSeconds ?? 600,
              createdAt: m.createdAt.getTime(),
            }
          : null,
      slowThresholdMs: LATENCY_TYPES.has(m.type) ? m.slowThresholdMs : null,
      slowThresholds: LATENCY_TYPES.has(m.type)
        ? storedThresholds(m.slowThresholds)
        : null,
      page: {
        name: row.pageName,
        url: pageUrl(row),
        alertsEnabled: row.alertsEnabled,
      },
      channels,
      onCall: limits.alertSources > 0,
      repeatAlertMinutes: row.repeatAlertMinutes,
      regionHoldMinutes: row.regionHoldMinutes,
      subscriberOutageMinutes: row.subscriberOutageMinutes,
      subscribersEnabled: limits.subscribersPerPage > 0,
      // A monitor pinned to a region is read there alone, so that region
      // is what its response time and its uptime come from.
      latencyLocations: m.pinnedRegion
        ? [m.pinnedRegion]
        : latencyLocationsFor(m.latencyLocations, row.pageLatencyLocations),
      uptimeRegions: m.pinnedRegion
        ? [m.pinnedRegion]
        : (row.uptimeRegions ?? null),
      pinnedRegion: m.pinnedRegion,
      homePlaces: homePlacesFor(m.homePlaces, row.pageHomePlaces),
      // The server's tick, the type's, or the monitor's own when longer.
      intervalSeconds: checkIntervalSeconds(
        m.type,
        Math.max(limits.intervalSeconds, tickSeconds()),
        m.intervalSeconds,
      ),
      retentionDays: limits.retentionDays,
    });
  }
  return jobs;
}

/**
 * What a heartbeat monitor "saw": whether a ping arrived within its
 * period plus grace. Before the first ping the clock runs from when the
 * monitor was created, so a fresh one is not down on its first tick.
 */
export function heartbeatOutcome(job: MonitorJob, now: number): CheckOutcome {
  const hb = job.heartbeat;
  if (hb === null)
    return { ok: false, statusCode: null, latencyMs: 0, error: "no ping yet" };
  const allowedMs = (hb.periodSeconds + hb.graceSeconds) * 1000;
  const reference = hb.lastAt ?? hb.createdAt;
  if (now - reference <= allowedMs)
    return { ok: true, statusCode: null, latencyMs: 0, error: null };
  return {
    ok: false,
    statusCode: null,
    latencyMs: 0,
    error:
      hb.lastAt === null
        ? "no ping yet"
        : `no ping for ${formatDuration(now - hb.lastAt)}`,
  };
}

/**
 * Deletes checks older than retentionDays and rollups older than
 * historyDays (35 at the least, for the month's report). Returns how many
 * rows went.
 */
export function pruneChecks(
  sqlite: Database.Database,
  now: number,
  keep: { retentionDays: number; historyDays: number } = {
    retentionDays: setting("retentionDays"),
    historyDays: setting("historyDays"),
  },
): number {
  const history = Math.max(keep.historyDays, MIN_HISTORY_DAYS);
  return (
    pruneOldChecks(sqlite, now - keep.retentionDays * DAY_MS) +
    pruneOldRollups(sqlite, now - history * DAY_MS)
  );
}

/**
 * A job is due when its interval has passed since its last check. A few
 * seconds of slack keeps a 5-minute job on a 5-minute rhythm instead of
 * slipping to 6 because the tick landed just short. `lastStarted` is the
 * tick that last ran the job, when this process remembers it; the check row
 * it left is up to the spread later and would make the job look early.
 */
export function isDue(
  sqlite: Database.Database,
  job: MonitorJob,
  now: number,
  lastStarted?: number,
  tick: number = tickSeconds(),
): boolean {
  if (job.intervalSeconds <= tick) return true;
  const since = lastStarted ?? latestCheck(sqlite, job.id)?.ts;
  if (since === undefined) return true;
  return now - since >= (job.intervalSeconds - tick / 2) * 1000;
}

export interface SchedulerDeps {
  jobs: () => MonitorJob[];
  sqlite: Database.Database;
  db: Db;
  /** Runs the check at `at`, another location on its turn, or here. */
  check: (spec: CheckSpec, at?: string | null) => Promise<LocatedOutcome>;
  /**
   * The second location's view, or null when it cannot be asked. `ranBy`
   * is the location that ran the check, which is not asked again; `among`,
   * when given, the only locations that may answer.
   */
  confirm: (
    spec: CheckSpec,
    now: number,
    ranBy?: string | null,
    among?: string[] | null,
  ) => Promise<LocatedOutcome | null>;
  /** The other locations that can take a turn. Unset: checks run here only. */
  turns?: () => string[];
  /** Spares online, which stand in where a region is short of a place. */
  spares?: () => string[];
  /** Every place polling now, spares included. */
  online?: () => string[];
  /** How long a place waits before it checks again what it just saw fail. */
  retryDelayMs?: number;
  /**
   * Whether a place can reach the internet at all, asked when it saw a
   * failure and has no other place in its region to ask: false when it
   * cannot (its reading is then dropped), null when it did not answer.
   * Unset: every place works.
   */
  canary?: (place: At) => Promise<boolean | null>;
  /** Tells the server's admins something about the checks themselves. */
  adminNote?: (subject: string, text: string) => void;
  /**
   * This box's own location, which runs every job's home turn. Unset: a
   * job's choice of locations for response time always stands.
   */
  home?: () => string;
  alert: (
    destinations: AlertDestination[],
    event: AlertEvent,
  ) => Promise<AlertResult[]>;
  /** Tells a page's confirmed subscribers, those who asked about these monitors. */
  notify: (
    page: { id: string; name: string; url: string },
    message: SubscriberMessage,
    options?: { monitorIds?: string[] },
  ) => Promise<unknown>;
  now: () => number;
  /** How far apart to spread a tick's checks, in ms. Unset: all at once. */
  spreadMs?: number;
  /** What the scheduler remembers between ticks. Made on the first tick. */
  memory?: TickMemory;
}

/**
 * Per-job bookkeeping between ticks. A job's due time is measured from the
 * tick that last ran it, not from its check row, which sits up to the spread
 * later; and a job still in flight from the last tick is not started again.
 */
export interface TickMemory {
  lastStarted: Map<string, number>;
  /** Each job's run under way, so a job never runs twice at once. */
  inFlight: Map<string, Promise<void>>;
  /**
   * Each job's run number, which moves its turn on: one more each run,
   * from the clock's count of its intervals at its first run after a
   * start, so a restart carries on with the turns about where the last
   * process left them instead of starting every job over.
   */
  runs: Map<string, number>;
  /** Whether a batch of delivery retries is still sending. */
  retrying?: boolean;
  /** Per job while it is down: the emails its outage has sent so far. */
  emails: Map<string, OutageEmails>;
  /** How each place is doing across all monitors, and those set aside. */
  health: PlaceHealth;
  aside: Set<string>;
  /** Each region's home place per monitor, and the readings that move it. */
  homes?: HomeMemory;
}

/** What one outage has sent by email, for the email repeat limits. */
export interface OutageEmails {
  /** When the outage began; a new outage starts a new count. */
  since: number;
  /** When the last email about it went out. */
  lastAt: number;
  /** "Still down" emails sent so far. */
  repeats: number;
}

function newMemory(): TickMemory {
  return {
    lastStarted: new Map(),
    inFlight: new Map(),
    runs: new Map(),
    emails: new Map(),
    health: newPlaceHealth(),
    aside: new Set(),
    homes: newHomeMemory(),
  };
}

/**
 * Whether a "still down" repeat due at `ts` also goes by email, and the
 * outage's email count after it. Without a count for this outage (the
 * process restarted, or it is a new one), the last alert of any kind
 * stands in for the last email, and the repeats the outage has had time
 * for stand in for the count: a restart may delay an email, never add one.
 */
export function emailRepeatDue(
  known: OutageEmails | undefined,
  outage: { since: number; lastAlertAt: number | null },
  repeatMinutes: number,
  ts: number,
  limits: EmailRepeats = emailRepeats(),
): { email: boolean; count: OutageEmails } {
  const count: OutageEmails =
    known && known.since === outage.since
      ? { ...known }
      : {
          since: outage.since,
          lastAt: outage.lastAlertAt ?? outage.since,
          repeats: Math.floor(
            ((outage.lastAlertAt ?? outage.since) - outage.since) /
              (Math.max(repeatMinutes, limits.minutes) * MINUTE_MS),
          ),
        };
  const email =
    ts - count.lastAt >= limits.minutes * MINUTE_MS &&
    count.repeats < limits.perOutage;
  if (email) {
    count.lastAt = ts;
    count.repeats++;
  }
  return { email, count };
}

/** The threshold a reading is judged against: its region's, else the monitor's. */
function thresholdFor(
  job: MonitorJob,
  location: string | null | undefined,
): number | null {
  return thresholdAt(
    job.slowThresholdMs,
    job.slowThresholds,
    location,
    boxRegion(),
  );
}

function isSlow(job: MonitorJob, outcome: LocatedOutcome): boolean {
  const threshold = thresholdFor(job, outcome.location);
  return outcome.ok && threshold !== null && outcome.latencyMs > threshold;
}

/**
 * Whether a reading counts toward the job's response time: it passed, at
 * a counted location, and on the place's own prober rather than in the
 * web process standing in for it.
 */
function countsFor(job: MonitorJob, outcome: LocatedOutcome): boolean {
  return (
    outcome.ok &&
    outcome.inApp !== true &&
    countsForLatency(job.latencyLocations, outcome.location)
  );
}

/**
 * Whether a reading is slow, or null when it has no say because it passed
 * at a location that does not count toward response time. A failure is
 * not slow.
 */
export function slowVerdict(
  job: MonitorJob,
  outcome: LocatedOutcome,
): boolean | null {
  if (!outcome.ok) return false;
  return countsFor(job, outcome) ? isSlow(job, outcome) : null;
}

/**
 * A reading's time as the row keeps it: none for a pass in the web
 * process standing in for this box's prober. It counts for up and down,
 * but its time was taken on another path, beside the page rendering, so
 * it stays out of the place's hours and days as well as the day's figures.
 */
export function keptTime(outcome: LocatedOutcome): {
  latencyMs: number | null;
  timing: LocatedOutcome["timing"];
} {
  return outcome.ok && outcome.inApp === true
    ? { latencyMs: null, timing: null }
    : { latencyMs: outcome.latencyMs, timing: outcome.timing ?? null };
}

/**
 * The job's choice of regions for response time, or this box's region when
 * none of the chosen ones can report right now: this box is not in them and
 * no place of theirs is online. Otherwise nothing would have a say on speed,
 * and a slow spell could never end.
 */
export function latencyChoiceNow(
  job: MonitorJob,
  deps: Pick<SchedulerDeps, "home" | "turns">,
): string[] | null {
  const choice = job.latencyLocations;
  if (choice === null || deps.home === undefined) return choice;
  // This box and the places that take turns.
  const reporting = [deps.home(), ...(deps.turns?.() ?? [])];
  return reporting.some((location) => countsForLatency(choice, location))
    ? choice
    : null;
}

/**
 * Combines the reading on turn with the second look at it, when one was
 * taken. A failure counts only when the second place failed too; when it
 * got through, the success stands with its reading, and the first
 * failure is kept beside it. When both got through, the reading on turn
 * is the one recorded: the second was taken only because the first was
 * slow, so keeping the faster of the two would hide every spike. It
 * decides the slow verdict instead: slow only when both were. Only a
 * counted reading has a say on speed.
 */
export function reconcile(
  job: MonitorJob,
  local: LocatedOutcome,
  remote: LocatedOutcome | null,
  ts: number,
): { row: CheckRow; verdict: CheckVerdict } {
  const localSlow = slowVerdict(job, local);
  const base: CheckRow = {
    monitorId: job.id,
    ts,
    ok: local.ok ? 1 : 0,
    statusCode: local.statusCode,
    ...keptTime(local),
    error: local.error,
    slow: localSlow ? 1 : 0,
    location: local.location ?? null,
    latencyCounted: local.ok && !countsFor(job, local) ? 0 : 1,
    address: local.address ?? null,
  };
  if (remote === null)
    return { row: base, verdict: { ok: local.ok, slow: localSlow } };
  const remoteRow = {
    remoteOk: remote.ok ? 1 : 0,
    remoteLatencyMs: remote.latencyMs,
    remoteLocation: remote.location ?? null,
  } as const;
  if (remote.ok && local.ok) {
    const remoteSlow = slowVerdict(job, remote);
    const slow = localSlow === true ? remoteSlow !== false : localSlow;
    return {
      row: { ...base, slow: slow ? 1 : 0, ...remoteRow },
      verdict: { ok: true, slow },
    };
  }
  if (remote.ok) {
    const slow = slowVerdict(job, remote);
    return {
      row: {
        ...base,
        ok: 1,
        statusCode: remote.statusCode,
        ...keptTime(remote),
        error: null,
        firstError: stoppedAt(job, local),
        slow: slow ? 1 : 0,
        latencyCounted: countsFor(job, remote) ? 1 : 0,
        address: remote.address ?? null,
        ...remoteRow,
      },
      verdict: { ok: true, slow },
    };
  }
  // The second place failed too: what the place on turn saw stands.
  return {
    row: { ...base, ...remoteRow },
    verdict: { ok: local.ok, slow: localSlow },
  };
}

/**
 * A failed look's error with where it stopped, when the prober said:
 * "timeout (connected to 2a06:98c1:3121::9, waiting for the response)".
 * Kept as first_error when a second place got through, so a place's
 * overruled failures can be told apart: a route that drops connections,
 * a handshake that stalls, a server that does not answer it.
 */
export function stoppedAt(
  job: Pick<MonitorJob, "url">,
  look: Pick<LocatedOutcome, "error" | "timing" | "address">,
): string | null {
  const t = look.timing;
  if (look.error === null || !t) return look.error;
  const to = look.address ? ` to ${look.address}` : "";
  const where =
    t.connectMs === null
      ? "before connecting"
      : t.tlsMs === null && /^https:/i.test(job.url)
        ? `connected${to}, in the TLS handshake`
        : `connected${to}, waiting for the response`;
  return `${look.error} (${where})`;
}

/**
 * Keeps the date a certificate or a domain expires, as the newest check
 * that read one says, for the dashboard and the API. Written only when it
 * moves.
 */
export function rememberExpiry(
  db: Db,
  job: { id: string; type: MonitorType },
  local: LocatedOutcome,
  remote: LocatedOutcome | null,
): void {
  if (job.type !== "certificate" && job.type !== "domain") return;
  const expiresAt = local.expiresAt ?? remote?.expiresAt ?? null;
  if (expiresAt === null || !Number.isFinite(expiresAt)) return;
  db.update(monitor)
    .set({ expiresAt })
    .where(
      and(
        eq(monitor.id, job.id),
        or(isNull(monitor.expiresAt), ne(monitor.expiresAt, expiresAt)),
      ),
    )
    .run();
}

/** The places whose checks saw a failure, as visitors know them. */
export function failedAt(readings: Array<LocatedOutcome | null>): string[] {
  const names = readings
    .map((r) => (r && !r.ok ? r.location : null))
    .filter(
      (n): n is string => typeof n === "string" && n !== "" && n !== "primary",
    );
  return [...new Set(names)].map(locationLabel);
}

function fire(
  deps: SchedulerDeps,
  job: MonitorJob,
  event: AlertEvent,
  channels: AlertDestination[] | null = job.channels,
): void {
  if (channels === null || channels.length === 0) return;
  // Not awaited: a slow SMTP server must not hold up the next tick.
  deps
    .alert(channels, event)
    .then((results) =>
      recordAlertResults(
        deps.db,
        job.pageId,
        channels,
        event,
        results,
        deps.now(),
      ),
    )
    .catch((err: unknown) => {
      console.error("[scheduler] alert failed", err);
    });
}

// Moved to alert-paging, where alerts from sources are recorded the same way.
export { recordAlertResults };

/**
 * The destination a queued alert row was meant for, as the page has it
 * now: by its id, or for a row from before ids were kept, the page's one
 * destination of that kind. Undefined when it is gone.
 */
export function retryDestination(
  current: AlertDestination[],
  row: { channel: string; destinationId: string | null },
): AlertDestination | undefined {
  if (row.destinationId !== null)
    return current.find((d) => d.id === row.destinationId);
  const same = current.filter((d) => d.kind === row.channel);
  return same.length === 1 ? same[0] : undefined;
}

/**
 * Another go at what did not get through: alerts to the one destination
 * that failed, as the page has it now, and subscriber
 * messages to the one subscriber. Rows settle as sent, queued again, or
 * failed once the tries are used up.
 */
export async function retryDeliveries(
  deps: SchedulerDeps,
  now: number,
): Promise<number> {
  // One batch at a time: a batch of slow SMTP timeouts can outlive several
  // ticks, and a second runner would send what the first is still sending.
  const memory = (deps.memory ??= newMemory());
  if (memory.retrying) return 0;
  memory.retrying = true;
  try {
    return await retryBatch(deps, now);
  } finally {
    memory.retrying = false;
  }
}

/**
 * Whether an alert still tells the truth: a "down" that went unsent while
 * the monitor recovered would page again for an outage that is over, and
 * a "recovered" after a new failure would close a live one.
 */
export function alertStillTrue(
  sqlite: Database.Database,
  event: AlertEvent,
  db?: Db,
): boolean {
  // A nudge is overtaken by an update posted or the incident resolved.
  if (event.kind === "quiet-incident")
    return !db || !event.incidentId
      ? true
      : nudgeStillTrue(db, event.incidentId, event.downSince ?? 0);
  // A source's alert holds while the alert is as it said.
  if (event.kind.startsWith("alert-"))
    return !db || alertEventStillTrue(db, event);
  if (event.kind === "test" || !event.monitorId) return true;
  // A "still down" stops once someone acknowledged the outage's alert.
  if (db && event.alertId && !alertEventStillTrue(db, event)) return false;
  const status = getState(sqlite, event.monitorId)?.status ?? "up";
  switch (event.kind) {
    case "went-down":
    case "still-down":
    case "down-changed":
      return status === "down";
    case "went-slow":
      return status === "slow";
    case "recovered":
      return status !== "down";
    case "back-to-normal":
      return status !== "slow";
    // A vendor that moved again since says something else now.
    case "vendor-changed":
      return !event.vendor || status === event.vendor.state;
    default:
      return true;
  }
}

async function retryBatch(deps: SchedulerDeps, now: number): Promise<number> {
  const { db } = deps;
  const due = dueDeliveries(db, now);
  for (const row of due) {
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(row.payload ?? "{}") as Record<string, unknown>;
    } catch {
      abandonDelivery(db, row.id, "The record could not be read.", now);
      continue;
    }
    if (row.kind === "alert") {
      const page = db
        .select({
          page: statusPage,
          ownerEmail: user.email,
          userId: statusPage.userId,
        })
        .from(statusPage)
        .innerJoin(user, eq(statusPage.userId, user.id))
        .where(eq(statusPage.id, row.pageId))
        .get();
      const event = payload.event as AlertEvent;
      const current = page
        ? currentDestinations(db, row.pageId, event, () =>
            pageDestinations(
              page.page,
              page.ownerEmail,
              pageTicked(db, page.page.id),
            ),
          )
        : null;
      const destination = current ? retryDestination(current, row) : undefined;
      if (!destination) {
        abandonDelivery(db, row.id, "The destination was removed.", now);
        continue;
      }
      if (!alertStillTrue(deps.sqlite, event, db)) {
        abandonDelivery(db, row.id, "Overtaken by a later alert.", now);
        continue;
      }
      const results = await deps
        .alert([destination], event)
        .catch((err: unknown): AlertResult[] => [
          {
            destinationId: destination.id,
            channel: destination.kind,
            ok: false,
            error: String(err),
          },
        ]);
      const r = results[0];
      settleDelivery(
        db,
        row,
        r?.ok
          ? { ok: true, messageId: r.messageId }
          : {
              ok: false,
              error: new Error(r?.error ?? "failed"),
              refused: r?.refused,
            },
        now,
      );
    } else {
      const sub = row.subscriberId
        ? db
            .select()
            .from(subscriberTable)
            .where(eq(subscriberTable.id, row.subscriberId))
            .get()
        : undefined;
      if (!sub || sub.confirmedAt === null) {
        abandonDelivery(db, row.id, "The subscriber was removed.", now);
        continue;
      }
      // A page that turned private since, or took the address off.
      if (!reachesViewers(db, sub.pageId)(sub)) {
        abandonDelivery(db, row.id, "The page is private to others now.", now);
        continue;
      }
      const outcome = await sendToSubscriber(
        sub,
        payload.page as { id: string; name: string; url: string },
        payload.message as SubscriberMessage,
        { db, now },
        false,
      );
      settleDelivery(db, row, outcome, now);
    }
  }
  return due.length;
}

function tellSubscribers(
  deps: SchedulerDeps,
  job: MonitorJob,
  message: SubscriberMessage,
  monitorIds: string[],
  onFailure: () => void = () => {},
): void {
  const page = { id: job.pageId, name: job.page.name, url: job.page.url };
  deps.notify(page, message, { monitorIds }).catch((err: unknown) => {
    console.error("[scheduler] subscriber mail failed", err);
    onFailure();
  });
}

/** A place in a region's list: a prober's name, or null for this box. */
type At = string | null;

/** A region a job is checked from, with its places in turn order. */
export interface RegionPlaces {
  region: Region;
  places: At[];
}

/**
 * The regions a job is checked from right now, in turn order: this box's
 * region first, with this box first in it, then the others in the order
 * they are listed. A place set aside is left out, and a spare stands in
 * where a region has fewer than two places. A monitor pinned to a region,
 * for a site behind an allowlist, is checked from that region's places
 * alone, and not at all while none of them is polling.
 */
export function jobRegions(
  job: Pick<MonitorJob, "pinnedRegion">,
  deps: Pick<SchedulerDeps, "home" | "turns" | "spares">,
  aside: ReadonlySet<string> = new Set(),
): RegionPlaces[] {
  const homeRegion = regionOf(deps.home?.());
  const byRegion = new Map<Region, At[]>([[homeRegion, [null]]]);
  for (const place of deps.turns?.() ?? []) {
    if (aside.has(place)) continue;
    const region = regionOf(place);
    const list = byRegion.get(region) ?? [];
    if (!list.includes(place)) list.push(place);
    byRegion.set(region, list);
  }
  for (const spare of deps.spares?.() ?? []) {
    if (aside.has(spare)) continue;
    const region = regionOf(spare);
    const list = byRegion.get(region);
    if (list === undefined) byRegion.set(region, [spare]);
    else if (list.length < 2 && !list.includes(spare)) list.push(spare);
  }
  const order = [
    homeRegion,
    ...inRegionOrder(byRegion.keys()).filter((r) => r !== homeRegion),
  ];
  const regions = order.map((region) => ({
    region,
    places: byRegion.get(region) ?? [null],
  }));
  if (!job.pinnedRegion) return regions;
  return regions.filter((r) => r.region === job.pinnedRegion);
}

/**
 * Whether a job is pinned to a region this box is not in: its checks then
 * never fall back to this box, which the site's allowlist would turn away.
 */
function pinnedAway(
  job: Pick<MonitorJob, "pinnedRegion">,
  deps: Pick<SchedulerDeps, "home">,
): boolean {
  return !!job.pinnedRegion && job.pinnedRegion !== regionOf(deps.home?.());
}

/** Where a job starts in the turns, so a tick's checks are shared out. */
function turnOffset(job: Pick<MonitorJob, "id">): number {
  let offset = 0;
  for (let i = 0; i < job.id.length; i++)
    offset = (offset * 31 + job.id.charCodeAt(i)) >>> 0;
  return offset;
}

/**
 * Whose turn it is to run a job: one region per run, and inside a region
 * its home place on five turns in six and the others in turn on the
 * sixth, or the home on every turn when the owner named it; a region
 * without a home place takes its places in turn. `run` counts the job's
 * runs; the clock would not do, since a job's place in the spread shifts
 * from tick to tick and a minute could be skipped or met twice.
 */
export function turnOf(
  job: Pick<MonitorJob, "id">,
  regions: RegionPlaces[],
  run: number,
  homes: ReadonlyMap<Region, HomeNow> = new Map(),
): { region: RegionPlaces; place: At } {
  const t = turnOffset(job) + run;
  const region = regions[t % regions.length];
  return {
    region,
    place: placeInTurn(region, job, run, regions.length, homes),
  };
}

/** The place of a region whose turn it is in this run. */
function placeInTurn(
  region: RegionPlaces,
  job: Pick<MonitorJob, "id">,
  run: number,
  regionCount: number,
  homes: ReadonlyMap<Region, HomeNow>,
): At {
  const t = turnOffset(job) + run;
  return placeOnTurn(
    region.places,
    homes.get(region.region),
    Math.floor(t / regionCount),
  );
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A place's name as its readings carry it; this box's is its own. */
function placeName(deps: SchedulerDeps, place: At): string | null {
  return place ?? deps.home?.() ?? null;
}

/**
 * One reading from a region: from `prefer` when it is this box, otherwise
 * from any of the region's places but `except`. With no other place, the
 * one that saw the failure looks again after a moment. Null when none
 * answers; a region with this box in it always has an answer.
 */
async function askRegion(
  deps: SchedulerDeps,
  spec: CheckSpec,
  places: At[],
  options: { prefer?: At; except?: At; rotate?: number } = {},
): Promise<LocatedOutcome | null> {
  const except = options.except;
  const candidates =
    except === undefined ? places : places.filter((p) => p !== except);
  if (candidates.length === 0) {
    // The place alone in its region, again.
    if (deps.retryDelayMs) await sleep(deps.retryDelayMs);
    if (except === null || except === undefined) return deps.check(spec, null);
    return deps.confirm(spec, deps.now(), null, [except]);
  }
  if (options.prefer === null && candidates.includes(null))
    return deps.check(spec, null);
  const all = candidates.filter((p): p is string => p !== null);
  // Started at a different place each run, so one place is not asked
  // every time.
  const shift = all.length > 0 ? (options.rotate ?? 0) % all.length : 0;
  const named = [...all.slice(shift), ...all.slice(0, shift)];
  const preferred =
    options.prefer && named.includes(options.prefer)
      ? [options.prefer, ...named.filter((p) => p !== options.prefer)]
      : named;
  if (preferred.length > 0) {
    const answer = await deps.confirm(
      spec,
      deps.now(),
      except === undefined ? null : placeName(deps, except),
      preferred,
    );
    if (answer !== null) return answer;
  }
  return candidates.includes(null) ? deps.check(spec, null) : null;
}

/** Runs one job end to end: check, confirm, record, alert, incidents. */
/**
 * A registry's own record of a domain (when it expires) is the same from
 * anywhere, so a second location is not asked to repeat the lookup. A
 * "not registered" 404, a timeout or an error still is: those can come
 * from the lookup service rather than the registry.
 */
function registryAnswered(job: MonitorJob, outcome: CheckOutcome): boolean {
  const code = outcome.statusCode;
  return job.type === "domain" && code !== null && code >= 200 && code < 300;
}

/** Where a reading came from, as a place in a region's list. */
function atOf(deps: SchedulerDeps, outcome: LocatedOutcome): At {
  const home = deps.home?.();
  const location = outcome.location ?? null;
  return location === null || location === home ? null : location;
}

/** How far apart two failed checks may be and still be one outage. */
function streakGapMs(job: Pick<MonitorJob, "intervalSeconds">): number {
  return Math.max(3 * job.intervalSeconds * 1000, 3 * MINUTE_MS);
}

/**
 * Each region this run took down, dated from its first failed run there,
 * as the monitor is, not from the second, which is when it could be
 * called. A reading with no location was taken on this box, in `home`.
 */
function dateRegionOutages(
  sqlite: Database.Database,
  job: Pick<MonitorJob, "id" | "intervalSeconds">,
  prev: Map<string, RegionState>,
  next: Map<string, RegionState>,
  ts: number,
  home: Region,
): void {
  for (const [region, state] of next)
    if (state.status === "down" && prev.get(region)?.status !== "down")
      state.since =
        regionFailingSince(
          sqlite,
          job.id,
          region,
          ts,
          streakGapMs(job),
          (location) => (location ? regionOf(location) : home),
        ) ?? state.since;
}

/**
 * Marks the failed runs of each region down after this run as its outage,
 * for the lanes to draw red: a region that went down now from the first
 * failed run of its row (dateRegionOutages has dated it), one that was
 * already down this run's alone. Failed runs that never took a region
 * down stay unmarked, and the lanes shade them by their share.
 */
function markOutages(
  sqlite: Database.Database,
  job: Pick<MonitorJob, "id">,
  prev: Map<string, RegionState>,
  next: Map<string, RegionState>,
  ts: number,
  home: Region,
): void {
  const spans = [...next]
    .filter(([, state]) => state.status === "down")
    .map(([region, state]) => ({
      region,
      from:
        prev.get(region)?.status === "down" ? ts : Math.min(state.since, ts),
      to: ts,
    }));
  markRegionOutages(sqlite, job.id, spans, (location) =>
    location ? regionOf(location) : home,
  );
}

export async function runJob(
  deps: SchedulerDeps,
  job: MonitorJob,
  maintenance: Map<string, MaintenanceWindow[]>,
  /** How many times the job has run before, for its turn among the locations. */
  run = 0,
): Promise<void> {
  const { sqlite, db } = deps;
  const memory = (deps.memory ??= newMemory());
  const remoteType = REMOTE_TYPES.has(job.type);
  // The run is filed at when it began, not when its second looks ended.
  const began = deps.now();
  // The settings that judge the run, read once for it.
  const streaks: Streaks = {
    downAfter: setting("downAfter"),
    slowAfter: setting("slowAfter"),
  };
  const secondLook = setting("confirmFailures");
  // The job as its readings are judged: its choice of locations, unless
  // none of them can report.
  const judged: MonitorJob = {
    ...job,
    latencyLocations: latencyChoiceNow(job, deps),
  };
  const regions = jobRegions(job, deps, memory.aside);
  if (regions.length === 0) return;
  // Each region's home place, which runs its turns and whose readings
  // make its response time. For a heartbeat this box runs every check.
  const here = deps.home?.() ?? "";
  const homes = remoteType
    ? homesFor(
        sqlite,
        (memory.homes ??= newHomeMemory()),
        job.id,
        regions,
        namedHomes(job.homePlaces ?? null),
        here,
        deps.now(),
      )
    : new Map<Region, HomeNow>();
  // A reading at a place that is not running its region's turns is kept
  // for up and down and for its place's line, not for response time.
  const fromHome = (location: string | null | undefined) => {
    const name = location || here;
    const home = homes.get(regionOf(name));
    return home === undefined || home.name === name;
  };
  const turn = remoteType
    ? turnOf(job, regions, run, homes)
    : { region: regions[0], place: null };
  // A pinned monitor's check never falls back to this box, which the
  // site's allowlist would turn away.
  const pinned = pinnedAway(job, deps);
  const read: LocatedOutcome | null = !remoteType
    ? heartbeatOutcome(job, deps.now())
    : pinned && turn.place !== null
      ? await deps.confirm(job.spec, deps.now(), null, [turn.place])
      : await deps.check(job.spec, turn.place);
  if (read === null) return;
  // Archived or removed while the check was out: it writes nothing, so no
  // alert or incident opens that nothing would end.
  if (!stillLive(sqlite, job.id)) return;
  const local = read;
  recordCheck(local.ok);
  if (inMaintenance(maintenance, job.pageId, job.id)) {
    insertCheck(sqlite, {
      monitorId: job.id,
      ts: began,
      ok: local.ok ? 1 : 0,
      statusCode: local.statusCode,
      // A heartbeat has no response time; the strip draws its bars flat.
      ...(remoteType ? keptTime(local) : { latencyMs: null, timing: null }),
      error: local.error,
      maintenance: 1,
      location: local.location ?? null,
      latencyCounted:
        local.ok && (!countsFor(judged, local) || !fromHome(local.location))
          ? 0
          : 1,
      address: local.address ?? null,
    });
    return;
  }

  const prev = getState(sqlite, job.id);
  const prevRegions = getRegionStates(sqlite, job.id);
  const homeRegion = regionOf(deps.home?.());
  // A monitor from before regions: each region starts where it stood.
  if (prevRegions.size === 0 && prev && prev.consecutiveFails > 0)
    for (const { region } of regions)
      prevRegions.set(region, {
        status: prev.status === "down" ? "down" : "up",
        consecutiveFails: prev.consecutiveFails,
        since: prev.since,
      });
  // While a region that counts has failed lately, every region checks
  // every run, so each one's state is known to the run. One that does not
  // count cannot keep the monitor in that mode.
  const countedRegion = (region: string) =>
    job.uptimeRegions === null || job.uptimeRegions.includes(region);
  const trouble = [...prevRegions].some(
    ([region, r]) =>
      countedRegion(region) && (r.status === "down" || r.consecutiveFails > 0),
  );
  // A place with no other place in its region to ask, right now: once a
  // second place or a spare is online there, it is asked instead.
  const alone = (places: At[], at: At) => places.every((p) => p === at);
  const placeWorks = (at: At) =>
    deps.canary ? deps.canary(at) : Promise.resolve(true);

  // The region that read the check: the one on turn, or this box's when
  // the place on turn did not answer and the check ran here.
  const localRegion = regionOf(local.location ?? deps.home?.());
  const localPlaces = regions.find((r) => r.region === localRegion)?.places ?? [
    atOf(deps, local),
  ];
  // A failure is checked again in its region; a slow reading only by a
  // place whose speed counts. A reading whose location does not count is
  // never slow, so it asks nothing.
  const slowLocal = remoteType ? slowVerdict(judged, local) : null;
  const localAt = atOf(deps, local);
  const localAlone = alone(localPlaces, localAt);
  const localFailed = remoteType && !local.ok && !registryAnswered(job, local);
  // Another place in the region looks again at a failure, or at a slow
  // reading. Alone in its region, a place looks again itself at a failure,
  // a few seconds later, so a stall on its own path for that moment is not
  // taken for the site's; when it fails again, it is asked whether it can
  // reach anything at all. A slow reading there stands on its own, and two
  // in a row make the monitor slow.
  // With the setting confirmFailures off, what the place on turn saw
  // stands on its own.
  const confirmLocal =
    secondLook &&
    remoteType &&
    !registryAnswered(job, local) &&
    (!local.ok || (slowLocal === true && !localAlone));
  const fanOut =
    remoteType &&
    regions.length > 1 &&
    (trouble || (!local.ok && !registryAnswered(job, local)));
  const counted = (place: At) =>
    countsForLatency(judged.latencyLocations, placeName(deps, place));
  // A second look at a reading from another place goes to the home place
  // first; one at the home's own goes round the others.
  const localHome = homes.get(localRegion);
  const [remote, others] = await Promise.all([
    confirmLocal
      ? askRegion(
          deps,
          job.spec,
          local.ok ? localPlaces.filter(counted) : localPlaces,
          {
            except: localAt,
            rotate: run,
            ...(localHome && localHome.at !== localAt
              ? { prefer: localHome.at }
              : {}),
          },
        )
      : Promise.resolve(null),
    Promise.all(
      (fanOut ? regions.filter((r) => r.region !== localRegion) : []).map(
        async (r): Promise<[Region, LocatedOutcome[]] | null> => {
          const first = await askRegion(deps, job.spec, r.places, {
            prefer: placeInTurn(r, job, run, regions.length, homes),
          });
          if (first === null) return null;
          if (first.ok || registryAnswered(job, first) || !secondLook)
            return [r.region, [first]];
          // Another place there looks again, or the place itself when it
          // is alone there; failing twice alone, it is asked whether it
          // reaches anything.
          const firstAt = atOf(deps, first);
          const second = await askRegion(deps, job.spec, r.places, {
            except: firstAt,
          });
          if (
            alone(r.places, firstAt) &&
            second?.ok !== true &&
            (await placeWorks(firstAt)) === false
          )
            return null;
          return [r.region, second ? [first, second] : [first]];
        },
      ),
    ),
  ]);
  // The place on turn, alone in its region, failed twice and cannot reach
  // anything: what it saw says nothing about the site, and the run is left
  // unrecorded rather than failed.
  const localWorks =
    localFailed && localAlone && remote?.ok !== true
      ? await placeWorks(localAt)
      : true;
  if (localWorks === false) {
    noteReading(memory.health, local.location, job.id, false, began);
    console.warn(
      `[scheduler] ${job.name}: ${local.location ?? "this box"} cannot reach the internet; reading dropped`,
    );
    return;
  }
  // The confirmations waited on the network too.
  if (!stillLive(sqlite, job.id)) return;

  const ts = began;
  // Each region's verdict, as one row: its reading, and the second one
  // there when the first failed or was slow.
  const readings = new Map<Region, LocatedOutcome[]>([
    [localRegion, remote ? [local, remote] : [local]],
  ]);
  for (const entry of others)
    if (entry !== null && !readings.has(entry[0]))
      readings.set(entry[0], entry[1]);
  // Each place's readings for its region's home: the turns and the second
  // looks, which can move the home to a place that read faster.
  const moved = noteHomeReadings(
    sqlite,
    (memory.homes ??= newHomeMemory()),
    job.id,
    homes,
    [...readings.values()].flat().map((o) => {
      const name = o.location || here;
      return {
        region: regionOf(name),
        name,
        ok: o.ok,
        ms: o.ok && o.inApp !== true ? o.latencyMs : null,
      };
    }),
    ts,
  );
  for (const [region, place] of moved)
    console.log(
      `[scheduler] ${job.name}: ${regionName(region)} now runs from ${place}, which read it faster`,
    );
  const verdicts = new Map<Region, { row: CheckRow; verdict: CheckVerdict }>();
  for (const [region, [first, second]] of readings) {
    const judgedRow = reconcile(judged, first, second ?? null, ts);
    if (!remoteType) judgedRow.row.latencyMs = null;
    if (
      judgedRow.row.ok === 1 &&
      judgedRow.row.latencyCounted === 1 &&
      !fromHome(readingLocation(judgedRow.row))
    )
      judgedRow.row.latencyCounted = 0;
    verdicts.set(region, judgedRow);
  }
  // The regions that count toward uptime and the state, or every region
  // with a say when none of the chosen ones is checked from.
  const available = new Set<Region>([
    ...regions.map((r) => r.region),
    ...verdicts.keys(),
  ]);
  const chosen = job.uptimeRegions;
  const countsToward = (region: string) =>
    chosen === null || chosen.includes(region);
  // None of the regions that count could check this run (a place
  // restarting, one set aside): the others' verdicts are kept for their
  // lanes and their own states, but they say nothing about uptime, so no
  // row is written and the monitor's state stays as it was.
  if (chosen !== null && ![...available].some((r) => chosen.includes(r))) {
    const states = new Map(prevRegions);
    for (const [region, v] of verdicts) {
      insertRegionCheck(sqlite, {
        monitorId: job.id,
        ts,
        region,
        location: v.row.location ?? null,
        ok: v.row.ok,
        statusCode: v.row.statusCode,
        latencyMs: v.row.latencyMs,
        error: v.row.error,
        remoteOk: v.row.remoteOk ?? null,
        remoteLatencyMs: v.row.remoteLatencyMs ?? null,
        remoteLocation: v.row.remoteLocation ?? null,
        latencyCounted: v.row.latencyCounted,
      });
      states.set(
        region,
        applyRegionVerdict(
          states.get(region),
          v.verdict.ok,
          ts,
          streaks.downAfter,
        ),
      );
    }
    dateRegionOutages(sqlite, job, prevRegions, states, ts, homeRegion);
    markOutages(sqlite, job, prevRegions, states, ts, homeRegion);
    setRegionStates(sqlite, job.id, states);
    return;
  }
  const order = inRegionOrder(verdicts.keys()).sort((a, b) =>
    a === localRegion ? -1 : b === localRegion ? 1 : 0,
  );
  const saying = order.filter(countsToward);
  const judging = saying.length > 0 ? saying : order;
  const runOk = judging.every((r) => verdicts.get(r)?.verdict.ok);
  // The row uptime counts: a failing counted region's when the run failed,
  // this region's reading when it got through, or another's that did.
  const recorded = runOk
    ? verdicts.get(localRegion)?.verdict.ok
      ? localRegion
      : (judging.find((r) => verdicts.get(r)?.verdict.ok) ?? localRegion)
    : (judging.find((r) => !verdicts.get(r)?.verdict.ok) ?? localRegion);
  const { row, verdict } = verdicts.get(recorded) ?? verdicts.get(localRegion)!;
  const at = insertCheck(sqlite, row);
  for (const [region, other] of verdicts) {
    if (region === recorded) continue;
    insertRegionCheck(sqlite, {
      monitorId: job.id,
      ts: at,
      region,
      location: other.row.location ?? null,
      ok: other.row.ok,
      statusCode: other.row.statusCode,
      latencyMs: other.row.latencyMs,
      error: other.row.error,
      remoteOk: other.row.remoteOk ?? null,
      remoteLatencyMs: other.row.remoteLatencyMs ?? null,
      remoteLocation: other.row.remoteLocation ?? null,
      latencyCounted: other.row.latencyCounted,
    });
  }
  rememberExpiry(deps.db, job, local, remote);
  for (const [, [first, second]] of readings) {
    noteReading(memory.health, first.location, job.id, first.ok, ts);
    if (second)
      noteReading(memory.health, second.location, job.id, second.ok, ts);
  }
  // A box without the ping binary has no opinion; with no second location
  // to ask either, the row records it and the state is left alone rather
  // than calling the target down.
  if (
    local.error?.startsWith("ping unavailable") &&
    (remote === null || !remote.ok)
  ) {
    console.warn(`[scheduler] ${job.name}: ${local.error}`);
    return;
  }

  // Each region's state after this run. A region no longer checked from
  // (its places went away) is forgotten rather than kept down, once it has
  // had no word for a while: a prober restarting for a deploy does not end
  // an outage and start it again.
  // A region whose place is only set aside for a while is not forgotten:
  // it may be that region's real trouble that set it aside.
  const asideRegions = new Set<string>([...memory.aside].map(regionOf));
  const nextRegions = new Map<string, RegionState>();
  for (const [region, state] of prevRegions)
    if (
      available.has(region as Region) ||
      asideRegions.has(region) ||
      (state.checkedAt ?? 0) > ts - REGION_FORGET_MS
    )
      nextRegions.set(region, state);
  for (const [region, v] of verdicts)
    nextRegions.set(
      region,
      applyRegionVerdict(
        nextRegions.get(region),
        v.verdict.ok,
        ts,
        streaks.downAfter,
      ),
    );
  dateRegionOutages(sqlite, job, prevRegions, nextRegions, at, homeRegion);
  markOutages(sqlite, job, prevRegions, nextRegions, at, homeRegion);
  const downIn = (states: Map<string, RegionState>) =>
    inRegionOrder(
      [...states]
        .filter(([r, s]) => s.status === "down" && countsToward(r))
        .map(([r]) => r),
    );
  const prevDown = downIn(prevRegions);
  const countedRegions = inRegionOrder([...available].filter(countsToward));
  // One region of several down, while the others get through, waits the
  // page's hold before the monitor is called down: its lane is red at
  // once, the alert and the incident wait. Two regions or more do not.
  const downNow = downIn(nextRegions);
  const holdMs = (job.regionHoldMinutes ?? 0) * MINUTE_MS;
  const held =
    holdMs > 0 &&
    prev?.status !== "down" &&
    downNow.length === 1 &&
    countedRegions.length >= 2 &&
    ts - (nextRegions.get(downNow[0])?.since ?? ts) < holdMs;
  const down = held ? [] : downNow;
  const everywhere = down.length > 0 && down.length >= countedRegions.length;
  const scope = down.length > 0 && !everywhere ? down : null;
  const { next, transition } = applyRegions(
    prev,
    { prevDown, down, ok: runOk, slow: verdict.slow },
    ts,
    streaks,
  );
  // Down since the first failed check, as the page's list of failures
  // has it, not the second, which is when it could be called.
  if (transition === "went-down")
    next.since =
      failingSince(sqlite, job.id, ts, streakGapMs(job)) ?? next.since;
  let lastAlertAt = prev?.lastAlertAt ?? null;
  const emails = memory.emails;
  const names = (list: string[]) => list.map(regionName);
  const upRegions = countedRegions.filter((r) => !down.includes(r));
  const where =
    down.length > 0
      ? {
          regions: names(down),
          everywhere,
          regionsUp: names(upRegions),
        }
      : {};
  const base = {
    page: job.page.name,
    monitor: job.name,
    monitorId: job.id,
    url: job.url,
    pageUrl: job.page.url,
    dashboardUrl: `${env.appUrl.replace(/\/$/, "")}/app/${job.pageId}`,
    now: ts,
  };
  // The readings that saw it fail, in the regions it is down from.
  const failing = [...readings]
    .filter(([region]) => down.includes(region) || !runOk)
    .flatMap(([, list]) => list);
  // On-call: an outage is an alert someone can acknowledge, which stops
  // its "still down" notices; the recovery resolves it.
  const opened =
    transition === "went-down" && job.onCall
      ? triggerAlert(db, {
          pageId: job.pageId,
          sourceId: null,
          monitorId: job.id,
          scope: MONITOR_SCOPE,
          dedupKey: job.id,
          summary: `${job.name} is down`,
          severity: "critical",
          affected: job.url || null,
          details: row.error ? { details: { error: row.error } } : null,
          via: "monitor",
          by: "The checks",
          now: ts,
        })
      : null;
  const outageAlert = opened
    ? opened.alert
    : next.status === "down" || transition === "recovered"
      ? monitorAlert(db, job.id)
      : undefined;
  // A new outage also pages people through the page's escalation policy.
  const paging = { send: deps.alert, fetch };
  if (opened?.created && startEscalation(db, opened.alert, ts))
    runEscalations(db, ts, paging).catch((err: unknown) =>
      console.error("[escalation] run failed", err),
    );
  // An incident reopened after a short recovery stays open through the
  // next ones: going down again while it is open tells nobody again, and
  // coming back says so on the incident and holds the recovery alert
  // (settleHeldRecoveries) until it has stayed up.
  const reopenedOpen =
    transition === "went-down" || transition === "recovered"
      ? openAutoIncidentFor(db, job.id)
      : undefined;
  const flapping =
    reopenedOpen !== undefined && reopenedOpen.reopenedAt !== null;
  // Once acknowledged, the mails about it no longer offer to acknowledge it.
  const ackable =
    outageAlert && outageAlert.status === "triggered" && next.status === "down"
      ? {
          alertId: outageAlert.id,
          actions: actionLinks(outageAlert.id, ts),
          pushoverCallback: pushoverCallback(outageAlert.id, ts),
        }
      : {};
  if (transition !== null && !flapping) {
    lastAlertAt = ts;
    if (transition === "went-down")
      emails.set(job.id, { since: next.since, lastAt: ts, repeats: 0 });
    fire(deps, job, {
      ...base,
      ...(transition === "went-down" || transition === "down-changed"
        ? ackable
        : {}),
      kind: transition,
      error: row.error,
      ...(transition === "went-down" || transition === "down-changed"
        ? { seenFrom: failedAt(failing), ...where }
        : {}),
      // When the trouble starts, "since" is now; when it ends, it is when
      // the previous state began. Webhook receivers get this verbatim.
      downSince:
        transition === "went-down" ||
        transition === "went-slow" ||
        transition === "down-changed"
          ? next.since
          : prev?.since,
      latencyMs: row.latencyMs,
      thresholdMs: thresholdFor(job, row.location),
    });
  } else if (transition === "went-down") {
    // Down again before anyone heard it was back: the repeats count from now.
    lastAlertAt = ts;
  } else if (
    transition === null &&
    next.status === "down" &&
    job.repeatAlertMinutes > 0 &&
    ts - (lastAlertAt ?? next.since) >= job.repeatAlertMinutes * MINUTE_MS &&
    outageAlert?.status !== "acknowledged"
  ) {
    // The repeat keeps the page's rhythm on every channel; email rides
    // along only when its own limits allow.
    const { email, count } = emailRepeatDue(
      emails.get(job.id),
      { since: next.since, lastAlertAt },
      job.repeatAlertMinutes,
      ts,
    );
    emails.set(job.id, count);
    lastAlertAt = ts;
    fire(
      deps,
      job,
      {
        ...base,
        ...ackable,
        kind: "still-down",
        error: row.error,
        downSince: next.since,
        ...where,
      },
      email || job.channels === null
        ? job.channels
        : job.channels.filter((d) => d.kind !== "email"),
    );
  }
  if (next.status !== "down") emails.delete(job.id);
  setState(sqlite, { monitorId: job.id, ...next, lastAlertAt, scope });
  setRegionStates(sqlite, job.id, nextRegions);

  if (transition === "went-down" && flapping) {
    noteFailingAgain(db, reopenedOpen, {
      monitorName: job.name,
      regions: scope ? names(scope) : null,
      now: ts,
    });
  } else if (transition === "went-down") {
    // Its alert went: a recovery held on an incident the owner took over
    // is no longer owed.
    endHeldRecoveries(db, job.id);
    // The setting autoIncidents off: an outage alerts, and the page shows
    // only what its owner posts.
    if (setting("autoIncidents"))
      openAutoIncident(db, {
        pageId: job.pageId,
        monitorId: job.id,
        monitorName: job.name,
        error: row.error,
        regions: scope ? names(scope) : null,
        now: ts,
        startedAt: next.since,
        reopenWithinMs: setting("incidentReopenMinutes") * MINUTE_MS,
      });
  } else if (transition === "down-changed") {
    noteRegionsChanged(db, {
      monitorId: job.id,
      monitorName: job.name,
      regions: scope ? names(scope) : null,
      now: ts,
    });
  } else if (transition === "recovered") {
    if (outageAlert && outageAlert.status !== "resolved") {
      const resolved = resolveAlert(
        db,
        outageAlert.id,
        { by: "The checks" },
        ts,
      );
      // Stops its escalation, and the emergency notices people were paged with.
      if (resolved)
        alertChanged(db, resolved, "resolved", ts, paging).catch(
          (err: unknown) => console.error("[escalation] stop failed", err),
        );
    }
    if (flapping) noteBackOnWatch(db, reopenedOpen, job.name, ts);
    else {
      endHeldRecoveries(db, job.id);
      closeAutoIncident(deps, job, ts);
    }
  }
  // A negative threshold is the owner's "never": the incident stays on the
  // page, and only what they post themselves reaches subscribers.
  if (
    next.status === "down" &&
    job.subscribersEnabled &&
    job.subscriberOutageMinutes >= 0
  ) {
    for (const outage of unnotifiedOutages(
      db,
      job.id,
      job.subscriberOutageMinutes,
      ts,
    )) {
      // Marked before the mail goes, so an overlapping "check now" cannot
      // send it twice; a run that fails as a whole is unmarked so the next
      // tick tries again rather than telling subscribers only about the recovery.
      markNotified(db, outage.id, ts);
      const update = latestUpdate(db, outage.id);
      if (update)
        tellSubscribers(
          deps,
          job,
          incidentMessage(job.page, outage, update),
          incidentMonitorIds(db, outage.id),
          () => markNotified(db, outage.id, null),
        );
    }
  }
}

/**
 * Closes the automatic incident of a monitor that is back, once every
 * monitor on it is up, and tells the page's subscribers when they heard
 * of it. `recoveredAt` is when it came back, if before now.
 */
function closeAutoIncident(
  deps: SchedulerDeps,
  job: MonitorJob,
  now: number,
  recoveredAt: number = now,
): boolean {
  const { db, sqlite } = deps;
  const resolved = resolveAutoIncident(db, sqlite, job.id, now, recoveredAt);
  if (!resolved) return false;
  if (resolved.incident.notifiedAt !== null && job.subscribersEnabled)
    tellSubscribers(
      deps,
      job,
      incidentMessage(job.page, resolved.incident, resolved.update),
      incidentMonitorIds(db, resolved.incident.id),
    );
  return true;
}

/**
 * Recovery alerts held back on reopened incidents go once every monitor on
 * the incident has stayed up, with no failed run, for incidentSettleMinutes
 * since it came back, and the incident closes then. One the owner took
 * over or resolved meanwhile is left to them; only the alert goes. Nothing
 * goes during a maintenance window.
 */
export function settleHeldRecoveries(deps: SchedulerDeps, now: number): void {
  const { db, sqlite } = deps;
  const held = heldRecoveries(db);
  if (held.length === 0) return;
  const settleMs = setting("incidentSettleMinutes") * MINUTE_MS;
  const jobs = new Map(deps.jobs().map((job) => [job.id, job]));
  const maintenance = activeMaintenance(db, now);
  for (const item of held) {
    const since = item.watchSince ?? now;
    if (now - since < settleMs) continue;
    const ids = incidentMonitorIds(db, item.id);
    const states = ids.map((id) => getState(sqlite, id));
    if (
      states.some(
        (state) =>
          !state || state.status === "down" || state.consecutiveFails > 0,
      )
    )
      continue;
    if (ids.some((id) => inMaintenance(maintenance, item.pageId, id))) continue;
    const job = ids.map((id) => jobs.get(id)).find((j) => j !== undefined);
    const automatic = item.auto && item.resolvedAt === null;
    if (automatic) {
      // A monitor no longer checked (past a limit) still closes its incident.
      const closed = job
        ? closeAutoIncident(deps, job, now, since)
        : ids.length > 0 &&
          resolveAutoIncident(db, sqlite, ids[0], now, since) !== null;
      if (!closed) continue;
    }
    endWatch(db, item.id);
    if (job)
      fire(deps, job, {
        kind: "recovered",
        page: job.page.name,
        monitor: job.name,
        monitorId: job.id,
        url: job.url,
        pageUrl: job.page.url,
        dashboardUrl: `${env.appUrl.replace(/\/$/, "")}/app/${job.pageId}`,
        now,
        error: null,
        downSince: item.startedAt,
        latencyMs: null,
        thresholdMs: thresholdFor(job, null),
      });
  }
}

/**
 * Maintenance windows have a life of their own: subscribers hear a day
 * and an hour before one starts, as its owner chose, and when the clock
 * ends it the page's list closes it and says so. Each happens here, once
 * per window.
 */
export function tendMaintenance(deps: SchedulerDeps, now: number): void {
  const { db } = deps;
  // Windows from repeating entries, a week ahead, told like one planned by hand.
  for (const made of planDueWindows(db, now)) {
    if (!made.subscribersEnabled) continue;
    markNotified(db, made.incident.id, made.update.createdAt);
    deps
      .notify(
        made.page,
        incidentMessage(made.page, made.incident, made.update),
        {
          monitorIds: incidentMonitorIds(db, made.incident.id),
        },
      )
      .catch((err: unknown) =>
        console.error("[scheduler] maintenance notice failed", err),
      );
  }
  for (const due of dueMaintenanceReminders(db, now)) {
    markReminded(db, due.incident.id, now, due.lead);
    if (!due.subscribersEnabled) continue;
    const page = { id: due.page.id, name: due.page.name, url: due.page.url };
    deps
      .notify(
        page,
        maintenanceReminderMessage(due.page, due.incident, due.lead),
        { monitorIds: incidentMonitorIds(db, due.incident.id) },
      )
      .catch((err: unknown) => {
        console.error("[scheduler] maintenance reminder failed", err);
        markReminded(db, due.incident.id, null, due.lead);
      });
  }
  for (const done of completeDueMaintenance(db, now)) {
    if (!done.subscribersEnabled || done.incident.quiet) continue;
    const page = {
      id: done.page.id,
      name: done.page.name,
      url: done.page.url,
    };
    deps
      .notify(page, incidentMessage(done.page, done.incident, done.update), {
        monitorIds: incidentMonitorIds(db, done.incident.id),
      })
      .catch((err: unknown) =>
        console.error("[scheduler] maintenance notice failed", err),
      );
  }
}

export interface TickResult {
  /** How many jobs were due and ran. */
  jobs: number;
  /** Jobs still in flight from the previous tick, left alone this time. */
  skipped: number;
  /** The longest a single job took, check and confirmation included. */
  longestMs: number;
}

/**
 * Each due job's place in the spread window: evenly spaced, in a fixed
 * order, so seven jobs on a 45-second window start about six seconds apart.
 */
export function spreadSlots(
  jobs: MonitorJob[],
  spreadMs: number,
): Map<string, number> {
  const order = [...jobs].sort((a, b) => (a.id < b.id ? -1 : 1));
  return new Map(
    order.map((job, i) => [job.id, Math.floor((i * spreadMs) / order.length)]),
  );
}

/**
 * Tells owners about open incidents that have gone an hour without an
 * update, through their pages' destinations, recorded like any alert.
 */
export function nudgeQuietIncidents(deps: SchedulerDeps, now: number): void {
  for (const nudge of dueNudges(deps.db, now))
    deps
      .alert(nudge.destinations, nudge.event)
      .then((results) =>
        recordAlertResults(
          deps.db,
          nudge.pageId,
          nudge.destinations,
          nudge.event,
          results,
          now,
        ),
      )
      .catch((err: unknown) => {
        console.error("[scheduler] nudge failed", err);
      });
}

/**
 * Tells owners when a component that follows a vendor moved with the
 * vendor's page, recorded like any alert.
 */
export function alertVendorChanges(
  deps: Pick<SchedulerDeps, "db" | "alert">,
  changes: VendorChange[],
  now: number,
): void {
  for (const a of vendorAlerts(deps.db, changes, now))
    deps
      .alert(a.destinations, a.event)
      .then((results) =>
        recordAlertResults(
          deps.db,
          a.pageId,
          a.destinations,
          a.event,
          results,
          now,
        ),
      )
      .catch((err: unknown) => {
        console.error("[scheduler] vendor alert failed", err);
      });
}

/** How long after a start the first tick waits for the probers to poll. */
const FIRST_TICK_DELAY_MS = 15_000;

const globalLimit = globalThis as {
  __statossConcurrent?: ReturnType<typeof limiter>;
};

/**
 * Shared by overlapping ticks, so the cap holds across them. Made on the
 * first tick from the setting concurrentChecks.
 */
function concurrent(): ReturnType<typeof limiter> {
  return (globalLimit.__statossConcurrent ??= limiter(
    setting("concurrentChecks"),
  ));
}

/**
 * How long a job's slot waits for its run from the last tick to finish:
 * a third of a tick, 20 seconds at the most. The slots keep their order
 * from tick to tick, so a run that took under a tick is done by its next
 * slot; one still going after this is left to finish, and this tick is
 * skipped.
 */
function previousRunWaitMs(): number {
  return Math.min(20_000, (tickSeconds() * 1000) / 3);
}

/**
 * Runs `work` for a job once no other run of it is under way, waiting up
 * to `waitMs` for one that is. Two runs of one job at once would race on
 * its state and could alert twice. Returns whether it ran.
 */
export async function runExclusive(
  memory: TickMemory,
  jobId: string,
  waitMs: number,
  work: () => Promise<void>,
): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  for (let running = memory.inFlight.get(jobId); running;) {
    const left = deadline - Date.now();
    if (left <= 0) return false;
    await Promise.race([running.catch(() => {}), sleep(left)]);
    running = memory.inFlight.get(jobId);
  }
  let finish = () => {};
  memory.inFlight.set(
    jobId,
    new Promise<void>((resolve) => {
      finish = resolve;
    }),
  );
  try {
    await work();
  } finally {
    memory.inFlight.delete(jobId);
    finish();
  }
  return true;
}

/** Runs every due job, spread over the window. */
export async function tick(deps: SchedulerDeps): Promise<TickResult> {
  const { sqlite } = deps;
  const memory = (deps.memory ??= newMemory());
  const startedAt = deps.now();
  tendMaintenance(deps, startedAt);
  settleHeldRecoveries(deps, startedAt);
  nudgeQuietIncidents(deps, startedAt);
  // Not awaited: a retry is one more slow send, and the tick has its own work.
  retryDeliveries(deps, startedAt).catch((err: unknown) => {
    console.error("[scheduler] retrying deliveries failed", err);
  });
  // On-call: alerts from sources that nobody has acknowledged go out
  // again, escalations move on (also every 15 s, see startScheduler), and
  // alerts held in a flood go out together. Acknowledgements and snoozes
  // that ran out put their alerts back, and alerts held by maintenance go
  // once the window ends.
  const paging = { send: deps.alert, fetch };
  repeatAlerts(deps.db, startedAt, paging).catch((err: unknown) => {
    console.error("[scheduler] repeating alerts failed", err);
  });
  expireAcknowledgements(deps.db, startedAt, paging).catch((err: unknown) => {
    console.error("[scheduler] putting alerts back failed", err);
  });
  releaseMaintenanceHolds(deps.db, startedAt, paging).catch((err: unknown) => {
    console.error("[scheduler] releasing held alerts failed", err);
  });
  mendGroups(deps.db, startedAt, paging).catch((err: unknown) => {
    console.error("[scheduler] mending alert groups failed", err);
  });
  // Schedules: handoffs told in their Slack channels, Slack groups kept.
  tendSchedules(deps.db, startedAt).catch((err: unknown) => {
    console.error("[scheduler] tending schedules failed", err);
  });
  runEscalations(deps.db, startedAt, paging).catch((err: unknown) => {
    console.error("[scheduler] escalations failed", err);
  });
  sendSummaries(deps.db, startedAt, paging).catch((err: unknown) => {
    console.error("[scheduler] alert summaries failed", err);
  });
  const due = deps
    .jobs()
    .filter((job) =>
      isDue(sqlite, job, startedAt, memory.lastStarted.get(job.id)),
    );
  // A job still running from the last tick is waited for at its slot, not
  // dropped here: its run ends long before its slot comes round again.
  const jobs = due;
  let skipped = 0;
  const maintenance = activeMaintenance(deps.db, startedAt);
  // A place failing nearly everything at once is set aside for a while.
  const review = reviewPlaces(memory.health, startedAt, deps.home?.() ?? null);
  memory.aside = review.aside;
  for (const place of review.newly) {
    console.warn(`[scheduler] ${place} fails nearly every check: set aside`);
    deps.adminNote?.(
      `Prober ${locationLabel(place)} set aside`,
      `${locationLabel(place)} (${place}) failed nearly every check for the last few minutes while other probers did not, so its checks are left out for 10 minutes. Its region uses its other probers meanwhile, or goes unchecked. See Probers in the dashboard.`,
    );
  }
  const slots = spreadSlots(jobs, deps.spreadMs ?? 0);
  let longestMs = 0;
  // Every job waits for its own place in the spread, then for one of
  // concurrentChecks, then runs; the wait for its place holds nothing.
  // allSettled, not all: one monitor failing to record its result must
  // not abandon the others mid-flight.
  const results = await Promise.allSettled(
    jobs.map(async (job) => {
      memory.lastStarted.set(job.id, startedAt);
      const wait = (slots.get(job.id) ?? 0) - (deps.now() - startedAt);
      if (wait > 0) await sleep(wait);
      const ran = await runExclusive(
        memory,
        job.id,
        previousRunWaitMs(),
        async () => {
          const run =
            memory.runs.get(job.id) ??
            Math.floor(startedAt / (job.intervalSeconds * 1000));
          memory.runs.set(job.id, run + 1);
          await concurrent()(async () => {
            const began = deps.now();
            try {
              await runJob(deps, job, maintenance, run);
            } finally {
              longestMs = Math.max(longestMs, deps.now() - began);
            }
          });
        },
      );
      if (!ran) skipped++;
    }),
  );
  for (const result of results) {
    if (result.status === "rejected") {
      console.error("[scheduler] monitor tick failed", result.reason);
    }
  }
  if (skipped > 0)
    console.warn(`[scheduler] ${skipped} still running from the last tick`);
  bumpCheckVersion();
  return { jobs: jobs.length, skipped, longestMs };
}

const globals = globalThis as {
  __statossSchedulerStarted?: boolean;
  __statossSchedulerMemory?: TickMemory;
};

/** A note to the admins by email, when mail is set up. */
function liveAdminNote(subject: string, text: string): void {
  if (env.smtp === undefined) return;
  // ADMIN_EMAILS, else whoever made the first account.
  const to = adminAddresses(getDrizzle());
  if (to.length === 0) return;
  sendMail({ from: alertsFrom(), to: to.join(", "), subject, text }).catch(
    (err: unknown) => console.error("[scheduler] admin note failed", err),
  );
}

/**
 * Whether a place reaches any of the setting canaryUrls, addresses any
 * working network reaches; null when it did not answer, or when there are
 * none to ask. A place that can fetch none has trouble of its own, and
 * what it saw of a site says nothing.
 */
async function canaryAt(place: At): Promise<boolean | null> {
  const canaries: CheckSpec[] = setting("canaryUrls").map((url) => ({
    type: "http",
    url,
    timeoutMs: setting("checkTimeoutSeconds") * 1000,
  }));
  if (canaries.length === 0) return null;
  const answers = await Promise.all(
    canaries.map((spec) =>
      place === null
        ? checkFrom(spec, null)
        : confirmRemotely(spec, Date.now(), undefined, null, [place]),
    ),
  );
  if (answers.every((a) => a === null)) return null;
  return answers.some((a) => a?.ok === true);
}

function liveDeps(): SchedulerDeps {
  const db = getDrizzle();
  return {
    jobs: () => loadJobs(db),
    sqlite: getSqlite(),
    db,
    // This box's own prober runs the checks when told to, so the event
    // loop that renders pages does no TLS handshakes of its own; the other
    // probers take their turns.
    check: checkFrom,
    confirm: (spec, now, ranBy, among) =>
      confirmRemotely(spec, now, undefined, ranBy ?? null, among ?? null),
    turns: turnLocations,
    spares: spareLocations,
    online: onlinePlaces,
    home: homeLocation,
    retryDelayMs: 3000,
    canary: canaryAt,
    adminNote: liveAdminNote,
    alert: sendAlerts,
    notify: mailSubscribers,
    now: Date.now,
    spreadMs: Math.round(tickSeconds() * TICK_SPREAD_SHARE * 1000),
    // One memory for the ticks and for "Check now", whose server action
    // may load its own copy of this module: both must see the same count
    // of an outage's emails.
    memory: (globals.__statossSchedulerMemory ??= newMemory()),
  };
}

/**
 * Runs one monitor's job right away, the same way a tick would, for the
 * "Check now" button. A monitor paused by a limit is checked and recorded
 * without alerts or incidents.
 */
export async function checkMonitorNow(monitorId: string): Promise<void> {
  const deps = liveDeps();
  const job = deps.jobs().find((j) => j.id === monitorId);
  if (job) {
    // No run count outside a tick; the minute gives "Check now" a turn
    // that moves from one press to the next. A tick's run of the same job
    // is waited for, so the two never race on its state.
    await runExclusive(deps.memory ?? newMemory(), job.id, 30_000, () =>
      runJob(
        deps,
        job,
        activeMaintenance(deps.db, deps.now()),
        Math.floor(deps.now() / (tickSeconds() * 1000)),
      ),
    );
  } else {
    const row = deps.db
      .select()
      .from(monitor)
      .where(and(eq(monitor.id, monitorId), liveMonitor))
      .get();
    if (!row || !REMOTE_TYPES.has(row.type)) return;
    const outcome = await deps.check(
      withCheckSettings(monitorSpec(row), {
        timeoutSeconds: setting("checkTimeoutSeconds"),
        userAgent: setting("userAgent"),
      }),
    );
    const ts = deps.now();
    const page = deps.db
      .select({ latencyLocations: statusPage.latencyLocations })
      .from(statusPage)
      .where(eq(statusPage.id, row.pageId))
      .get();
    const threshold = LATENCY_TYPES.has(row.type)
      ? thresholdAt(
          row.slowThresholdMs,
          storedThresholds(row.slowThresholds),
          outcome.location,
          boxRegion(),
        )
      : null;
    const counted =
      outcome.inApp !== true &&
      (!page ||
        countsForLatency(
          latencyLocationsFor(row.latencyLocations, page.latencyLocations),
          outcome.location,
        ));
    insertCheck(deps.sqlite, {
      monitorId: row.id,
      ts,
      ok: outcome.ok ? 1 : 0,
      statusCode: outcome.statusCode,
      ...keptTime(outcome),
      error: outcome.error,
      slow:
        outcome.ok &&
        counted &&
        threshold !== null &&
        outcome.latencyMs > threshold
          ? 1
          : 0,
      location: outcome.location ?? null,
      latencyCounted: outcome.ok && !counted ? 0 : 1,
      address: outcome.address ?? null,
    });
  }
  bumpCheckVersion();
}

export function startScheduler(): void {
  if (globals.__statossSchedulerStarted) return;
  globals.__statossSchedulerStarted = true;

  const deps = liveDeps();
  const { sqlite, db } = deps;
  // Where each prober is, before the first tick files a reading.
  ensureProbers(db);
  const every = tickSeconds();

  primeHostStats();
  const built = backfillRollups(sqlite);
  if (built > 0) console.log(`[scheduler] built ${built} hourly rollups`);
  const home = regionOf(deps.home?.());
  const outages = backfillOutages(
    sqlite,
    (location) => (location ? regionOf(location) : home),
    setting("downAfter"),
  );
  if (outages > 0)
    console.log(`[scheduler] marked ${outages} failed runs as outages`);

  let lastPruneDay = "";
  // Place hours get their medians from here on once the ones from before
  // a start are done: all of them, a batch a tick, after an upgrade.
  let finishFrom = 0;
  // Ticks may overlap: with the spread, one can run into the next when the
  // last check of the window times out and waits for its second opinion.
  // Each job guards itself against running twice, so that is safe.
  const run = async () => {
    // A read-only copy writes nothing, but the pages it serves must not
    // freeze on what was first rendered: maintenance phases still move.
    if (env.readOnly) {
      bumpCheckVersion();
      return;
    }
    try {
      const startedAt = Date.now();
      // Not awaited: a vendor that is slow to answer must not hold the checks.
      refreshVendors(
        {
          db,
          sqlite,
          fetch: fetchVendor,
          onChanges: (changes, at) => alertVendorChanges(deps, changes, at),
        },
        startedAt,
      ).catch((err: unknown) =>
        console.error("[scheduler] vendor status failed", err),
      );
      const result = await tick(deps);
      recordTick({
        at: startedAt,
        ms: Date.now() - startedAt,
        jobs: result.jobs,
        skipped: result.skipped,
        longestMs: result.longestMs,
      });
      const finishedAt = Date.now();
      const finished = finishPlaceHours(sqlite, finishedAt, finishFrom);
      if (!finished.more) finishFrom = finishedAt - 3 * HOUR_MS;
      const day = new Date().toISOString().slice(0, 10);
      if (day !== lastPruneDay) {
        const started = lastPruneDay === "";
        lastPruneDay = day;
        const deleted = pruneChecks(sqlite, Date.now());
        if (deleted > 0)
          console.log(`[scheduler] pruned ${deleted} old check rows`);
        // Old hours become days when a new UTC day starts, not at a start,
        // so a release that reads hours alone still finds them after one.
        if (!started) {
          const merged = rollUpOldHours(sqlite, Date.now());
          if (merged > 0)
            console.log(`[scheduler] added ${merged} old hours up into days`);
        }
        // Fresh statistics for the query planner after the day's deletes;
        // SQLite runs ANALYZE only where the tables changed enough.
        sqlite.pragma("optimize");
        pruneDeploys(db, Date.now());
        pruneAlerts(db, Date.now());
        pruneOverrides(db, Date.now());
        pruneExpiredAuth(db, Date.now());
        const dropped = pruneUnconfirmedSubscribers(db, Date.now());
        if (dropped > 0)
          console.log(`[scheduler] dropped ${dropped} unconfirmed subscribers`);
        pruneDeliveries(db, Date.now());
        pruneComponentStates(db, Date.now());
        pruneAudit(db, Date.now());
        pruneViewerTokens(db, Date.now());
        pruneOAuth(db, Date.now());
        // Not awaited: one SMTP round trip per page must not stretch the tick.
        sendDueReports(db, sqlite, Date.now()).catch((err: unknown) =>
          console.error("[scheduler] monthly reports failed", err),
        );
        warnExpiringCertificates(db, Date.now()).catch((err: unknown) =>
          console.error("[scheduler] SSO certificate warnings failed", err),
        );
      }
    } catch (err) {
      recordFailedTick();
      console.error("[scheduler] tick failed", err);
    }
  };

  console.log(`[scheduler] started: tick every ${every}s`);
  // The first tick waits for the probers, which poll again within seconds
  // of a restart; ticking at once would run every check on this box.
  setTimeout(() => {
    void run();
    setInterval(run, every * 1000);
  }, FIRST_TICK_DELAY_MS);
  // On-call: escalations and people's pages are due to the minute, so they
  // run on their own quarter-minute clock.
  setInterval(() => {
    if (env.readOnly) return;
    runEscalations(db, Date.now(), { send: deps.alert, fetch }).catch(
      (err: unknown) => console.error("[scheduler] escalations failed", err),
    );
  }, ESCALATION_SECONDS * 1000);
  // Errors (src/lib/errors-tick.ts): the live keys go to ClickHouse for
  // intake, and the groups it received come back as issues, which the
  // issue alert rules then look at (src/lib/issue-alerts.ts), and the log
  // alert rules are checked. The pull, the issue volume alerts and the log
  // alerts each one at a time, and nothing while no ClickHouse is set.
  const errorsTick = createErrorsTick(db, {
    tickMs: ERRORS_SYNC_SECONDS * 1000,
    volumeMs: ISSUE_VOLUME_MS,
    logAlertsMs: LOG_ALERTS_MS,
    ch: clickhouse,
    active: () => !env.readOnly,
  });
  setInterval(errorsTick, ERRORS_SYNC_SECONDS * 1000);
  // A changed app or key is pushed at once, not on the next interval.
  onKeyPush(errorsTick);
}
