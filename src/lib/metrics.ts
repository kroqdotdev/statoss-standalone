import { monitorEventLoopDelay, type IntervalHistogram } from "node:perf_hooks";
import type { ChannelName } from "./alerts";

/**
 * Counters for what this process has done since it started: ticks, checks,
 * confirmations asked of the second location, alerts and mail. Nothing is
 * stored; the operations page reads them live. They live on globalThis so
 * a dev hot reload does not reset them.
 */

export type ConfirmResult = "answered" | "timed-out" | "skipped";
/** What became of a check handed to this box's own prober. */
export type LocalCheckResult = ConfirmResult;

export interface Metrics {
  startedAt: number;
  ticks: number;
  /** Jobs left alone by a tick because their previous run was still going. */
  skippedJobs: number;
  failedTicks: number;
  lastTickAt: number | null;
  /** Wall time of the last tick, spread window included. */
  lastTickMs: number | null;
  maxTickMs: number;
  lastTickJobs: number;
  /** The longest one job took in the last tick, and the longest ever. */
  lastLongestMs: number | null;
  maxLongestMs: number;
  checks: number;
  checksFailed: number;
  confirms: Record<ConfirmResult, number>;
  /**
   * Checks handed to this box's own prober: answered by it, timed out and
   * run here instead, or skipped because it was not polling.
   */
  localChecks: Record<LocalCheckResult, number>;
  /** Checks handed to another location on its turn; timed out means run here. */
  remoteChecks: Record<LocalCheckResult, number>;
  /** Alert channels, and Teams, which only subscribers use. */
  alerts: Partial<
    Record<ChannelName | "teams", { sent: number; failed: number }>
  >;
  mails: { sent: number; failed: number };
  reports: number;
}

const globals = globalThis as {
  __statossMetrics?: Metrics;
  __statossLoopDelay?: IntervalHistogram;
};

function fresh(): Metrics {
  return {
    startedAt: Date.now(),
    ticks: 0,
    skippedJobs: 0,
    failedTicks: 0,
    lastTickAt: null,
    lastTickMs: null,
    maxTickMs: 0,
    lastTickJobs: 0,
    lastLongestMs: null,
    maxLongestMs: 0,
    checks: 0,
    checksFailed: 0,
    confirms: { answered: 0, "timed-out": 0, skipped: 0 },
    localChecks: { answered: 0, "timed-out": 0, skipped: 0 },
    remoteChecks: { answered: 0, "timed-out": 0, skipped: 0 },
    alerts: {},
    mails: { sent: 0, failed: 0 },
    reports: 0,
  };
}

export function metrics(): Metrics {
  globals.__statossMetrics ??= fresh();
  return globals.__statossMetrics;
}

export function recordTick(input: {
  at: number;
  ms: number;
  jobs: number;
  skipped?: number;
  longestMs?: number;
}): void {
  const m = metrics();
  m.ticks++;
  m.lastTickAt = input.at;
  m.lastTickMs = input.ms;
  m.maxTickMs = Math.max(m.maxTickMs, input.ms);
  m.lastTickJobs = input.jobs;
  m.skippedJobs += input.skipped ?? 0;
  m.lastLongestMs = input.longestMs ?? null;
  m.maxLongestMs = Math.max(m.maxLongestMs, input.longestMs ?? 0);
}

export function recordFailedTick(): void {
  metrics().failedTicks++;
}

export function recordCheck(ok: boolean): void {
  const m = metrics();
  m.checks++;
  if (!ok) m.checksFailed++;
}

export function recordConfirm(result: ConfirmResult): void {
  metrics().confirms[result]++;
}

export function recordLocalCheck(result: LocalCheckResult): void {
  const m = metrics();
  // A process that started before this counter existed keeps its counters.
  m.localChecks ??= { answered: 0, "timed-out": 0, skipped: 0 };
  m.localChecks[result]++;
}

export function recordRemoteCheck(result: LocalCheckResult): void {
  const m = metrics();
  m.remoteChecks ??= { answered: 0, "timed-out": 0, skipped: 0 };
  m.remoteChecks[result]++;
}

export function recordAlert(channel: ChannelName | "teams", ok: boolean): void {
  const m = metrics();
  const entry = (m.alerts[channel] ??= { sent: 0, failed: 0 });
  if (ok) entry.sent++;
  else entry.failed++;
}

export function recordMail(ok: boolean): void {
  const m = metrics();
  if (ok) m.mails.sent++;
  else m.mails.failed++;
}

export function recordReport(): void {
  metrics().reports++;
}

/**
 * How late timers fire, which is what a blocked event loop looks like from
 * the outside. Sampling starts on the first read, which the scheduler makes
 * at start (ops-history.ts), and the figures cover the hour so far.
 */
export function loopDelay(): { p50: number; p99: number; max: number } | null {
  if (!globals.__statossLoopDelay) {
    globals.__statossLoopDelay = monitorEventLoopDelay({ resolution: 20 });
    globals.__statossLoopDelay.enable();
    return null;
  }
  const h = globals.__statossLoopDelay;
  if (h.count === 0) return null;
  // Nanoseconds to milliseconds.
  return {
    p50: h.percentile(50) / 1e6,
    p99: h.percentile(99) / 1e6,
    max: h.max / 1e6,
  };
}

/** Starts the event loop's figures afresh, as each hour of history does. */
export function resetLoopDelay(): void {
  globals.__statossLoopDelay?.reset();
}

/** For tests. */
export function resetMetrics(): void {
  globals.__statossMetrics = fresh();
}
