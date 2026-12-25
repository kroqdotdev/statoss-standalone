import { randomUUID, timingSafeEqual } from "node:crypto";
import { runCheck, type CheckOutcome, type CheckSpec } from "./checker";
import type { CheckTiming } from "./checks";
import { env } from "./env";
import type { HostStats } from "./host";
import { recordConfirm, recordLocalCheck, recordRemoteCheck } from "./metrics";

/**
 * The probers. A small script (prober/prober.mjs) long-polls
 * /api/prober/jobs, runs the checks it is handed, and posts the outcomes to
 * /api/prober/results. Nothing here reaches out to it, so it can sit behind
 * NAT. Two kinds of job go through the queue:
 *
 * - A confirmation: the scheduler asks another location to repeat a failed
 *   or slow check before the monitor's state moves. Never handed to the
 *   prober on this same box (PROBER_NAME), which would see the same network.
 * - With CHECKS_VIA_PROBER, the check itself: handed to this box's own
 *   prober only, so the web process's event loop, which also renders pages,
 *   does no TLS handshakes of its own. When that prober is not polling or
 *   does not answer in time, the check runs in this process after all.
 * - A check on its turn at another location: every monitor is run by
 *   each location in turn, so every one of them has response times to
 *   show. One that does not answer in time runs here.
 */

/** An outcome with the location that produced it, by prober name. */
export type LocatedOutcome = CheckOutcome & {
  location?: string | null;
  /** Where the time went, from probers that record it. */
  timing?: CheckTiming | null;
  /**
   * Read in the web process because this box's prober did not answer. Its
   * network path differs from the prober's (address family, lookup
   * threads, an event loop that also renders pages), so its time is not
   * compared with the prober's; it still counts for up and down.
   */
  inApp?: boolean;
};

/**
 * What this box's own readings are filed under: its prober's name, since
 * both see the same network, or "primary" on a box without one.
 */
export function homeLocation(): string {
  return env.proberName ?? "primary";
}

export interface ProberJob {
  id: string;
  spec: CheckSpec;
  /**
   * How long, from when the prober is handed the job, until this box gives
   * up on its answer: a check not started by then is not worth running.
   */
  expiresInMs?: number;
}

interface Pending {
  job: ProberJob;
  /** `by` is the prober that answered. */
  resolve: (outcome: CheckOutcome, by: string) => void;
}

/** A job waiting to be polled, held for the first-choice prober for a moment. */
interface Queued {
  job: ProberJob;
  /** When the asker gives up on it. */
  deadline: number;
  /** The prober this job is held for, or null when anyone may take it. */
  heldFor: string | null;
  /** When the hold ends and any prober may take it. */
  heldUntil: number;
  /** The one prober that may take this job, ever. Null: anyone. */
  only: string | null;
  /** A prober that may never take this job: the box asking for a second opinion. */
  notFor: string | null;
  /** The probers that may take this job, or null for any. */
  among: string[] | null;
}

/** One prober, by the name it polls with. */
export interface ProberRecord {
  name: string;
  /** When it last had a poll open. */
  lastSeen: number;
  /** Polls it has open right now. */
  polls: number;
  /**
   * How many checks it said it had room for on its last poll; unlimited
   * for a prober that does not say.
   */
  room: number;
  /** What it reported about its machine on its last poll, if it did. */
  host: HostStats | null;
  /** Results it has posted since this process started. */
  results: number;
}

interface ProberState {
  queue: Queued[];
  pending: Map<string, Pending>;
  /** Long-poll requests waiting for a job to arrive. */
  waiters: Array<() => void>;
  probers: Map<string, ProberRecord>;
}

const globals = globalThis as { __statossProber?: ProberState };

function state(): ProberState {
  globals.__statossProber ??= {
    queue: [],
    pending: new Map(),
    waiters: [],
    probers: new Map(),
  };
  // A dev hot reload can leave an older shape on globalThis.
  globals.__statossProber.probers ??= new Map();
  return globals.__statossProber;
}

/** How long the scheduler waits for the second opinion. */
export const CONFIRM_TIMEOUT_MS = 20_000;
/**
 * How long the scheduler waits for this box's own prober to run a check
 * before running it here: the check's own timeout, a poll round trip, and
 * room for the prober to be busy with a batch.
 */
export const LOCAL_CHECK_TIMEOUT_MS = 30_000;
/**
 * A prober counts as polling while it has a poll open and for this long
 * after its last one ended: the next leaves the moment an answer arrives,
 * so a longer gap means it has stopped or cannot reach this box. Its turns
 * then run here and it is not asked for second opinions.
 */
export const PROBER_GAP_MS = 5_000;
/**
 * The least time a job must have left to be handed out: a check, even a
 * quick one, and the post of its result take about that long.
 */
export const PROBER_MIN_LEFT_MS = 1_000;
/**
 * How long a check on another location's turn waits to be picked up
 * before it runs here instead. A location that is polling takes a job
 * within a round trip.
 */
export const PROBER_PICKUP_MS = 3_000;
/**
 * A poll that finds a job waits this long for more before answering, so a
 * tick's checks, a few seconds apart on a small account and several a
 * second on a large one, ride in fewer round trips.
 */
export const PROBER_GATHER_MS = 250;
/**
 * How long a job is held for the first-choice prober before any other may
 * take it. A prober that is polling picks a job up within a round trip;
 * one that is mid-restart loses its turn well inside the confirm window.
 */
export const PROBER_HOLD_MS = 3_000;

/** A prober's place in PROBER_PRIORITY; unlisted ones sort last. */
function rankOf(name: string): number {
  const i = env.proberPriority.indexOf(name);
  return i === -1 ? Number.POSITIVE_INFINITY : i;
}

/** Whether a prober is polling: see PROBER_GAP_MS. */
function polling(p: ProberRecord, now: number): boolean {
  return p.polls > 0 || now - p.lastSeen < PROBER_GAP_MS;
}

/**
 * The probers that are polling, leaving out `except` when given and, with
 * `among`, any not named in it.
 */
function onlineProbers(
  now: number,
  except: string | null,
  among: string[] | null = null,
): ProberRecord[] {
  return [...state().probers.values()].filter(
    (p) =>
      p.name !== except &&
      (among === null || among.includes(p.name)) &&
      polling(p, now),
  );
}

/**
 * The prober a new job is held for: the best-ranked one online, when more
 * than one is online and at least one is listed. Otherwise null, and the
 * first poll to arrive takes the job. `except` is left out of the running.
 */
export function preferredProber(
  now = Date.now(),
  except: string | null = null,
  among: string[] | null = null,
): string | null {
  const online = onlineProbers(now, except, among);
  // One that said it was full would sit on the job for the whole hold.
  const free = online.filter((p) => p.room > 0);
  // A caller that lists places in order (the one whose turn it is first)
  // gets its first free one, so second looks go round the region's places.
  if (among !== null)
    for (const name of among) {
      const found = free.find((p) => p.name === name);
      if (found) return online.length < 2 ? null : found.name;
    }
  if (online.length < 2) return null;
  const listed = free
    .filter((p) => Number.isFinite(rankOf(p.name)))
    .sort((a, b) => rankOf(a.name) - rankOf(b.name));
  return listed[0]?.name ?? null;
}

export function proberEnabled(): boolean {
  return Boolean(env.proberSecret);
}

/**
 * Whether a prober is polling and can be asked anything. With `except`,
 * whether one other than that is.
 */
export function proberOnline(
  now = Date.now(),
  except: string | null = null,
): boolean {
  if (!proberEnabled()) return false;
  return onlineProbers(now, except).length > 0;
}

/** This box's own prober, by name, when it is polling. */
export function selfProberOnline(now = Date.now()): boolean {
  const self = env.proberName;
  if (!proberEnabled() || self === undefined) return false;
  const record = state().probers.get(self);
  return record !== undefined && polling(record, now);
}

/** What is known about the second location, for the operations page. */
export function proberInfo(now = Date.now()): {
  enabled: boolean;
  /** Whether any location other than this box's own prober is polling. */
  online: boolean;
  /** The name of the prober on this box, when one is expected. */
  self: string | null;
  /** Whether this box hands its own checks to that prober. */
  checksViaProber: boolean;
  /** Jobs handed out and not yet answered. */
  pending: number;
  probers: Array<
    ProberRecord & {
      online: boolean;
      /** Place in PROBER_PRIORITY, first choice 0; null when not listed. */
      rank: number | null;
    }
  >;
} {
  const s = state();
  const rank = (name: string) => {
    const r = rankOf(name);
    return Number.isFinite(r) ? r : null;
  };
  const self = env.proberName ?? null;
  return {
    enabled: proberEnabled(),
    online: proberOnline(now, self),
    self,
    checksViaProber: env.checksViaProber,
    pending: s.pending.size,
    probers: [...s.probers.values()]
      .sort(
        (a, b) => rankOf(a.name) - rankOf(b.name) || b.lastSeen - a.lastSeen,
      )
      .map((p) => ({
        ...p,
        online: polling(p, now),
        rank: rank(p.name),
      })),
  };
}

function wakeWaiters(s: ProberState): void {
  const waiters = s.waiters.splice(0);
  for (const wake of waiters) wake();
}

/**
 * Whether `key` may take this job now: not barred from it, and either the
 * one it is for, held for it, held for nobody, or the hold is over.
 */
function mayTake(q: Queued, key: string, now: number): boolean {
  if (q.notFor === key) return false;
  if (q.among !== null && !q.among.includes(key)) return false;
  if (q.only !== null) return q.only === key;
  return q.heldFor === null || q.heldFor === key || now >= q.heldUntil;
}

export function authorizeProber(request: Request): boolean {
  const secret = env.proberSecret;
  if (!secret) return false;
  const header = request.headers.get("authorization") ?? "";
  const expected = Buffer.from(`Bearer ${secret}`);
  const given = Buffer.from(header);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

interface Ask {
  spec: CheckSpec;
  /** The prober this job is held for at first, or null for the first to poll. */
  heldFor: string | null;
  /** The one prober that may take it, or null. */
  only: string | null;
  /** A prober that may never take it, or null. */
  notFor: string | null;
  /** The probers that may take it, or null for any. */
  among: string[] | null;
  timeoutMs: number;
  /**
   * How long the job may wait in the queue before it is withdrawn, which
   * counts as timed out. Unset: until the timeout.
   */
  pickupMs?: number;
  now: number;
  /** Called with what became of the job: answered, or given up on. */
  record: (result: "answered" | "timed-out") => void;
}

/** Queues a job and waits for a prober to answer it, or for the timeout. */
function ask(input: Ask): Promise<LocatedOutcome | null> {
  const s = state();
  const job: ProberJob = { id: randomUUID(), spec: input.spec };
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      s.pending.delete(job.id);
      const i = s.queue.findIndex((q) => q.job === job);
      if (i >= 0) s.queue.splice(i, 1);
      console.warn(
        `[prober] no answer for ${input.spec.url} in ${input.timeoutMs} ms`,
      );
      input.record("timed-out");
      resolve(null);
    }, input.timeoutMs);
    s.pending.set(job.id, {
      job,
      resolve: (outcome, by) => {
        clearTimeout(timer);
        input.record("answered");
        resolve({ ...outcome, location: by });
      },
    });
    s.queue.push({
      job,
      // By the clock the timeout runs on, whatever `now` the caller gave.
      deadline: Date.now() + input.timeoutMs,
      heldFor: input.heldFor,
      heldUntil: input.heldFor === null ? 0 : input.now + PROBER_HOLD_MS,
      only: input.only,
      notFor: input.notFor,
      among: input.among,
    });
    wakeWaiters(s);
    // When the hold ends the other pollers get another look.
    if (input.heldFor !== null && input.only === null)
      setTimeout(() => wakeWaiters(s), PROBER_HOLD_MS + 1).unref();
    if (input.pickupMs !== undefined)
      setTimeout(() => {
        const i = s.queue.findIndex((q) => q.job === job);
        if (i < 0) return;
        s.queue.splice(i, 1);
        s.pending.delete(job.id);
        clearTimeout(timer);
        input.record("timed-out");
        resolve(null);
      }, input.pickupMs).unref();
  });
}

/**
 * Hands a check to another location and waits for its outcome. Null when
 * there is no such prober, none has polled lately, or it does not answer in
 * time; the caller then goes with what it saw itself. The location that
 * ran the check (`ranBy`, this box's own prober unless another had the
 * turn) is never asked: it would be a second opinion from the same network.
 * With `among`, only those locations are asked: a slow reading is checked
 * by one whose speed counts.
 */
export function confirmRemotely(
  spec: CheckSpec,
  now = Date.now(),
  timeoutMs = CONFIRM_TIMEOUT_MS,
  ranBy: string | null = env.proberName ?? null,
  among: string[] | null = null,
): Promise<LocatedOutcome | null> {
  const online =
    among === null
      ? proberOnline(now, ranBy)
      : proberEnabled() && onlineProbers(now, ranBy, among).length > 0;
  if (!online) {
    recordConfirm("skipped");
    return Promise.resolve(null);
  }
  return ask({
    spec,
    heldFor: preferredProber(now, ranBy, among),
    only: null,
    notFor: ranBy,
    among,
    timeoutMs,
    now,
    record: recordConfirm,
  });
}

/** Whether a prober only stands in (PROBER_SPARES). */
function isSpare(name: string): boolean {
  return env.proberSpares.includes(name);
}

/**
 * The locations other than this box that take turns running every
 * monitor's checks: every prober polling lately but the spares, listed
 * ones (PROBER_PRIORITY) first, then by name.
 */
export function turnLocations(now = Date.now()): string[] {
  if (!proberEnabled()) return [];
  return onlineProbers(now, env.proberName ?? null)
    .filter((p) => !isSpare(p.name))
    .sort(
      (a, b) =>
        rankOf(a.name) - rankOf(b.name) ||
        (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    )
    .map((p) => p.name);
}

/** Every prober polling now, this box's own included. */
export function onlinePlaces(now = Date.now()): string[] {
  if (!proberEnabled()) return [];
  return onlineProbers(now, null).map((p) => p.name);
}

/** The spares polling now, which stand in where a region is short. */
export function spareLocations(now = Date.now()): string[] {
  if (!proberEnabled()) return [];
  return onlineProbers(now, env.proberName ?? null)
    .filter((p) => isSpare(p.name))
    .map((p) => p.name);
}

/**
 * Hands a check to one other location and waits for its outcome. Null when
 * it is not polling, does not pick the check up within PROBER_PICKUP_MS, or
 * does not answer in time.
 */
export function checkAt(
  spec: CheckSpec,
  location: string,
  now = Date.now(),
  timeoutMs = LOCAL_CHECK_TIMEOUT_MS,
): Promise<LocatedOutcome | null> {
  if (
    !proberEnabled() ||
    !onlineProbers(now, null).some((p) => p.name === location)
  ) {
    recordRemoteCheck("skipped");
    return Promise.resolve(null);
  }
  return ask({
    spec,
    heldFor: location,
    only: location,
    notFor: null,
    among: null,
    timeoutMs,
    pickupMs: PROBER_PICKUP_MS,
    now,
    record: recordRemoteCheck,
  });
}

/**
 * Hands a check to this box's own prober and waits for its outcome. Null
 * when that prober is not polling or does not answer in time.
 */
export function checkViaProber(
  spec: CheckSpec,
  now = Date.now(),
  timeoutMs = LOCAL_CHECK_TIMEOUT_MS,
): Promise<LocatedOutcome | null> {
  const self = env.proberName ?? null;
  if (self === null || !selfProberOnline(now)) {
    recordLocalCheck("skipped");
    return Promise.resolve(null);
  }
  return ask({
    spec,
    heldFor: self,
    only: self,
    notFor: null,
    among: null,
    timeoutMs,
    now,
    record: recordLocalCheck,
  });
}

/**
 * What the scheduler runs a check with under CHECKS_VIA_PROBER: this box's
 * prober when it answers, this process otherwise, so a prober that is down
 * or restarting costs nothing but the wait.
 */
export async function checkLocally(spec: CheckSpec): Promise<CheckOutcome> {
  return (await checkViaProber(spec)) ?? runCheck(spec);
}

/**
 * What the scheduler runs a check with. `at` is the other location whose
 * turn it is, or null for this box; a location that does not answer costs
 * the wait and the check runs here. The outcome says where it was read.
 */
export async function checkFrom(
  spec: CheckSpec,
  at: string | null = null,
): Promise<LocatedOutcome> {
  if (at !== null) {
    const outcome = await checkAt(spec, at);
    if (outcome !== null) return outcome;
  }
  if (!env.checksViaProber)
    return { ...(await runCheck(spec)), location: homeLocation() };
  const viaProber = await checkViaProber(spec);
  if (viaProber !== null) return { ...viaProber, location: homeLocation() };
  return { ...(await runCheck(spec)), location: homeLocation(), inApp: true };
}

/** The name a prober is filed under when it did not give one. */
export const UNNAMED_PROBER = "unnamed";

/**
 * What the prober calls. Returns queued jobs at once, or waits up to
 * `waitMs` for one to show up, so the prober is not polling in a tight loop.
 * `host` is what the prober reports about its own machine.
 */
export async function takeJobs(
  waitMs: number,
  name: string | null,
  now = Date.now(),
  host: HostStats | null = null,
  /** The request's signal: a prober that hangs up stops waiting. */
  signal?: AbortSignal,
  /**
   * How many checks the prober can start now. It is handed no more; with
   * none free the poll only says it is alive. Unset (older probers): any
   * number.
   */
  slots?: number,
): Promise<ProberJob[]> {
  const s = state();
  const key = name?.trim() ? name.trim() : UNNAMED_PROBER;
  const record = s.probers.get(key) ?? {
    name: key,
    lastSeen: now,
    polls: 0,
    room: Number.POSITIVE_INFINITY,
    host: null,
    results: 0,
  };
  // A record from before these fields existed, after a dev hot reload.
  record.polls ??= 0;
  record.room = slots ?? Number.POSITIVE_INFINITY;
  record.lastSeen = now;
  if (host) record.host = host;
  s.probers.set(key, record);
  record.polls++;
  try {
    const jobs = await waitForJobs(
      s,
      record,
      key,
      waitMs,
      now,
      signal,
      slots ?? Number.POSITIVE_INFINITY,
    );
    const handedAt = Date.now();
    return jobs.map((q) => ({
      ...q.job,
      expiresInMs: Math.max(0, q.deadline - handedAt),
    }));
  } finally {
    record.polls--;
    if (waitMs > 0) record.lastSeen = Date.now();
  }
}

async function waitForJobs(
  s: ProberState,
  record: ProberRecord,
  key: string,
  waitMs: number,
  now: number,
  signal: AbortSignal | undefined,
  room: number,
): Promise<Queued[]> {
  let gone = signal?.aborted ?? false;
  // A job with under PROBER_MIN_LEFT_MS left could not be answered in
  // time; it stays for its own timeout, and the asker goes on without it.
  const takeable = () => {
    if (room <= 0) return [];
    const at = Date.now();
    return s.queue.filter(
      (q) => q.deadline - at >= PROBER_MIN_LEFT_MS && mayTake(q, key, at),
    );
  };
  const deadline = now + waitMs;
  // Woken by a new job or by a hold ending; a job held for another prober
  // is not a reason to return, so the wait goes on until one may be taken.
  while (!gone && takeable().length === 0 && Date.now() < deadline) {
    await new Promise<void>((resolve) => {
      const leave = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const i = s.waiters.indexOf(wake);
        if (i >= 0) s.waiters.splice(i, 1);
        resolve();
      };
      const timer = setTimeout(leave, Math.max(1, deadline - Date.now()));
      const onAbort = () => {
        gone = true;
        leave();
      };
      const wake = () => leave();
      signal?.addEventListener("abort", onAbort, { once: true });
      s.waiters.push(wake);
    });
    record.lastSeen = Date.now();
  }
  // Nobody is listening any more; the jobs stay for the next poll.
  if (gone) return [];
  // Claimed now, so nothing withdraws them while the batch gathers; no
  // more than the prober has room for.
  const claim = (limit: number) => {
    const found = takeable().slice(0, limit);
    s.queue = s.queue.filter((q) => !found.includes(q));
    return found;
  };
  const taken = claim(room);
  // A moment for the jobs queued right behind this one to join the batch.
  if (waitMs > 0 && taken.length > 0 && taken.length < room) {
    await new Promise<void>((resolve) =>
      setTimeout(
        resolve,
        Math.min(PROBER_GATHER_MS, Math.max(1, deadline - Date.now())),
      ),
    );
    // A prober that hung up meanwhile leaves them for the next poll.
    if (signal?.aborted) {
      s.queue.unshift(...taken.filter((q) => s.pending.has(q.job.id)));
      wakeWaiters(s);
      return [];
    }
    taken.push(...claim(room - taken.length));
  }
  return taken;
}

/** Outcomes the prober posts back. Unknown ids (timed out already) are dropped. */
export function submitResults(
  results: Array<{ id: string; outcome: CheckOutcome }>,
  name: string | null = null,
): number {
  const s = state();
  const key = name?.trim() ? name.trim() : UNNAMED_PROBER;
  let accepted = 0;
  for (const { id, outcome } of results) {
    const pending = s.pending.get(id);
    if (!pending) continue;
    s.pending.delete(id);
    pending.resolve(outcome, key);
    accepted++;
  }
  const record = s.probers.get(key);
  if (record) record.results += accepted;
  return accepted;
}

/** Forgets what this process knows of a prober that was removed. */
export function forgetProber(name: string): void {
  state().probers.delete(name);
}

/** For tests. */
export function resetProber(): void {
  delete globals.__statossProber;
}
