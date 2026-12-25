import { beforeEach, describe, expect, it } from "vitest";
import {
  metrics,
  recordAlert,
  recordCheck,
  recordConfirm,
  recordLocalCheck,
  recordMail,
  recordTick,
  resetMetrics,
} from "./metrics";

describe("metrics", () => {
  beforeEach(resetMetrics);

  it("keeps the last tick, the longest one, and the longest job", () => {
    recordTick({ at: 1000, ms: 120, jobs: 3, skipped: 1, longestMs: 90 });
    recordTick({ at: 2000, ms: 40, jobs: 2, longestMs: 30 });
    const m = metrics();
    expect(m.ticks).toBe(2);
    expect(m.lastTickAt).toBe(2000);
    expect(m.lastTickMs).toBe(40);
    expect(m.maxTickMs).toBe(120);
    expect(m.lastTickJobs).toBe(2);
    expect(m.skippedJobs).toBe(1);
    expect(m.lastLongestMs).toBe(30);
    expect(m.maxLongestMs).toBe(90);
  });

  it("counts checks, confirmations, alerts and mail", () => {
    recordCheck(true);
    recordCheck(false);
    recordConfirm("answered");
    recordConfirm("timed-out");
    recordLocalCheck("answered");
    recordLocalCheck("skipped");
    recordAlert("slack", true);
    recordAlert("slack", false);
    recordAlert("email", true);
    recordMail(true);
    recordMail(false);
    const m = metrics();
    expect(m.checks).toBe(2);
    expect(m.checksFailed).toBe(1);
    expect(m.confirms).toEqual({ answered: 1, "timed-out": 1, skipped: 0 });
    expect(m.localChecks).toEqual({ answered: 1, "timed-out": 0, skipped: 1 });
    expect(m.alerts.slack).toEqual({ sent: 1, failed: 1 });
    expect(m.alerts.email).toEqual({ sent: 1, failed: 0 });
    expect(m.mails).toEqual({ sent: 1, failed: 1 });
  });
});
