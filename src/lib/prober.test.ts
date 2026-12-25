import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { metrics, resetMetrics } from "./metrics";
import {
  checkAt,
  checkFrom,
  checkLocally,
  checkViaProber,
  confirmRemotely,
  PROBER_GAP_MS,
  PROBER_GATHER_MS,
  PROBER_HOLD_MS,
  PROBER_PICKUP_MS,
  preferredProber,
  proberInfo,
  proberOnline,
  resetProber,
  selfProberOnline,
  submitResults,
  takeJobs,
  spareLocations,
  turnLocations,
} from "./prober";
import { useTestPlaces } from "./test-places";

beforeEach(() => useTestPlaces());

vi.mock("./checker", () => ({
  runCheck: vi.fn(async () => ({
    ok: true,
    statusCode: 200,
    latencyMs: 7,
    error: null,
  })),
}));

const outcome = { ok: true, statusCode: 200, latencyMs: 40, error: null };

describe("prober", () => {
  beforeEach(() => {
    process.env.PROBER_SECRET = "s";
    resetProber();
  });
  afterEach(() => {
    delete process.env.PROBER_SECRET;
    vi.useRealTimers();
  });

  it("answers null when no prober has polled", async () => {
    expect(proberOnline()).toBe(false);
    await expect(confirmRemotely({ url: "https://a" })).resolves.toBeNull();
  });

  it("hands a queued job to the poller and resolves with its result", async () => {
    await takeJobs(0, "box");
    expect(proberOnline()).toBe(true);
    const pending = confirmRemotely({ url: "https://a" });
    const jobs = await takeJobs(1000, "box");
    expect(jobs).toHaveLength(1);
    expect(jobs[0].spec).toEqual({ url: "https://a" });
    expect(submitResults([{ id: jobs[0].id, outcome }])).toBe(1);
    await expect(pending).resolves.toMatchObject(outcome);
  });

  it("wakes a waiting poll when a job arrives", async () => {
    await takeJobs(0, null);
    const waiting = takeJobs(5000, null);
    const pending = confirmRemotely({ url: "https://b" });
    const jobs = await waiting;
    expect(jobs).toHaveLength(1);
    submitResults([{ id: jobs[0].id, outcome }]);
    await expect(pending).resolves.toMatchObject(outcome);
  });

  it("gives up after the timeout and drops the job", async () => {
    vi.useFakeTimers();
    await takeJobs(0, null);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const pending = confirmRemotely({ url: "https://c" }, Date.now(), 50);
    await vi.advanceTimersByTimeAsync(60);
    await expect(pending).resolves.toBeNull();
    expect(await takeJobs(0, null)).toHaveLength(0);
    expect(submitResults([{ id: "gone", outcome }])).toBe(0);
    warn.mockRestore();
  });

  it("treats a prober as gone a few seconds after its last poll ends", async () => {
    await takeJobs(0, null, 1000);
    expect(proberOnline(1000 + PROBER_GAP_MS - 1)).toBe(true);
    expect(proberOnline(1000 + PROBER_GAP_MS)).toBe(false);
  });

  it("counts a prober as polling for as long as a poll is open", async () => {
    vi.useFakeTimers();
    const open = takeJobs(20_000, "box");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(proberOnline(Date.now() + PROBER_GAP_MS * 2)).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(open).resolves.toEqual([]);
    expect(proberOnline()).toBe(true);
    expect(proberOnline(Date.now() + PROBER_GAP_MS)).toBe(false);
  });

  it("keeps each prober by name, with what it reported about its machine", async () => {
    const host = {
      hostname: "box",
      platform: "linux",
      arch: "x64",
      nodeVersion: "v22.0.0",
      cpus: 4,
      cpuModel: "cpu",
      cpuBusy: 0.1,
      load: [0.1, 0.2, 0.3],
      memTotal: 100,
      memAvailable: 60,
      swapTotal: 0,
      swapUsed: 0,
      uptimeSeconds: 10,
      disk: { total: 100, free: 50 },
      container: null,
      process: { rss: 10, heapUsed: 5, uptimeSeconds: 1 },
    };
    await takeJobs(0, "box", 1000, host);
    await takeJobs(0, null, 2000);
    const pending = confirmRemotely({ url: "https://a" }, 2000);
    const jobs = await takeJobs(0, "box", 3000);
    submitResults([{ id: jobs[0].id, outcome }], "box");
    await pending;
    const info = proberInfo(4000);
    expect(info.probers.map((p) => p.name)).toEqual(["box", "unnamed"]);
    expect(info.probers[0].host?.hostname).toBe("box");
    expect(info.probers[0].results).toBe(1);
    expect(info.probers[0].lastSeen).toBe(3000);
    expect(info.probers[1].host).toBeNull();
    expect(proberInfo(3000 + 200_000).probers[0].online).toBe(false);
  });
});

describe("room on the prober", () => {
  beforeEach(() => {
    process.env.PROBER_SECRET = "s";
    resetProber();
  });
  afterEach(() => {
    delete process.env.PROBER_SECRET;
  });

  it("hands a prober no more checks than it has room for, and each with its time left", async () => {
    await takeJobs(0, "box");
    const pending = [1, 2, 3].map((i) =>
      confirmRemotely({ url: `https://a/${i}` }, Date.now(), 20_000),
    );
    const first = await takeJobs(1000, "box", Date.now(), null, undefined, 2);
    expect(first.map((j) => j.spec.url)).toEqual([
      "https://a/1",
      "https://a/2",
    ]);
    expect(first[0].expiresInMs).toBeGreaterThan(19_000);
    expect(first[0].expiresInMs).toBeLessThanOrEqual(20_000);
    // A poll with no room takes nothing and answers at once.
    const started = Date.now();
    expect(await takeJobs(0, "box", Date.now(), null, undefined, 0)).toEqual(
      [],
    );
    expect(Date.now() - started).toBeLessThan(100);
    expect(proberOnline()).toBe(true);
    const rest = await takeJobs(1000, "box", Date.now(), null, undefined, 5);
    expect(rest.map((j) => j.spec.url)).toEqual(["https://a/3"]);
    submitResults(
      [...first, ...rest].map((j) => ({ id: j.id, outcome })),
      "box",
    );
    await Promise.all(pending);
  });

  it("hands out no job with under a second left", async () => {
    await takeJobs(0, "box");
    const pending = confirmRemotely({ url: "https://a" }, Date.now(), 900);
    expect(await takeJobs(0, "box", Date.now(), null, undefined, 4)).toEqual(
      [],
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(pending).resolves.toBeNull();
    vi.restoreAllMocks();
  });

  it("holds a second opinion for no prober that said it was full", async () => {
    process.env.PROBER_PRIORITY = "first, second";
    try {
      await takeJobs(0, "first", Date.now(), null, undefined, 0);
      await takeJobs(0, "second", Date.now(), null, undefined, 4);
      expect(preferredProber()).toBe("second");
      await takeJobs(0, "first", Date.now(), null, undefined, 4);
      expect(preferredProber()).toBe("first");
    } finally {
      delete process.env.PROBER_PRIORITY;
    }
  });

  it("gives a prober that does not say how much room it has any number", async () => {
    await takeJobs(0, "old");
    const pending = [1, 2, 3].map((i) =>
      confirmRemotely({ url: `https://a/${i}` }, Date.now(), 20_000),
    );
    const jobs = await takeJobs(1000, "old");
    expect(jobs).toHaveLength(3);
    submitResults(
      jobs.map((j) => ({ id: j.id, outcome })),
      "old",
    );
    await Promise.all(pending);
  });
});

describe("prober priority", () => {
  beforeEach(() => {
    process.env.PROBER_SECRET = "s";
    process.env.PROBER_PRIORITY = "first, second";
    resetProber();
  });
  afterEach(() => {
    delete process.env.PROBER_SECRET;
    delete process.env.PROBER_PRIORITY;
    vi.useRealTimers();
  });

  it("holds a job for the first choice even when another poll is waiting", async () => {
    await takeJobs(0, "first");
    await takeJobs(0, "second");
    expect(preferredProber()).toBe("first");
    const secondPoll = takeJobs(300, "second");
    const pending = confirmRemotely({ url: "https://a" });
    const jobs = await takeJobs(300, "first");
    expect(jobs).toHaveLength(1);
    expect(await secondPoll).toHaveLength(0);
    submitResults([{ id: jobs[0].id, outcome }], "first");
    await expect(pending).resolves.toMatchObject(outcome);
    expect(proberInfo().probers.map((p) => [p.name, p.rank])).toEqual([
      ["first", 0],
      ["second", 1],
    ]);
  });

  it("lets the next in line take the job once the hold is over", async () => {
    vi.useFakeTimers();
    await takeJobs(0, "first");
    await takeJobs(0, "second");
    const secondPoll = takeJobs(10_000, "second");
    const pending = confirmRemotely({ url: "https://a" });
    // The hold, then the moment a poll waits for jobs queued behind this one.
    await vi.advanceTimersByTimeAsync(PROBER_HOLD_MS + PROBER_GATHER_MS + 10);
    const jobs = await secondPoll;
    expect(jobs).toHaveLength(1);
    submitResults([{ id: jobs[0].id, outcome }], "second");
    await expect(pending).resolves.toMatchObject(outcome);
  });

  it("holds a job for the first place a caller lists, whatever the ranks", async () => {
    await takeJobs(0, "first");
    await takeJobs(0, "second");
    expect(preferredProber(Date.now(), null, ["second", "first"])).toBe(
      "second",
    );
    expect(preferredProber(Date.now(), null, ["first", "second"])).toBe(
      "first",
    );
  });

  it("holds nothing when one prober is online or none is listed", async () => {
    await takeJobs(0, "second");
    expect(preferredProber()).toBeNull();
    await takeJobs(0, "other");
    expect(preferredProber()).toBe("second");
    process.env.PROBER_PRIORITY = "";
    expect(preferredProber()).toBeNull();
    expect(proberInfo().probers.every((p) => p.rank === null)).toBe(true);
  });
});

describe("the box's own prober", () => {
  beforeEach(() => {
    process.env.PROBER_SECRET = "s";
    process.env.PROBER_NAME = "here";
    process.env.PROBER_PRIORITY = "there, here";
    resetProber();
    resetMetrics();
  });
  afterEach(() => {
    delete process.env.PROBER_SECRET;
    delete process.env.PROBER_NAME;
    delete process.env.PROBER_PRIORITY;
    delete process.env.CHECKS_VIA_PROBER;
    vi.useRealTimers();
  });

  it("is never asked for a second opinion", async () => {
    await takeJobs(0, "here");
    expect(proberOnline()).toBe(true);
    expect(proberInfo().online).toBe(false);
    // Alone, it cannot confirm anything: the same network would answer.
    await expect(confirmRemotely({ url: "https://a" })).resolves.toBeNull();
    expect(metrics().confirms.skipped).toBe(1);

    await takeJobs(0, "there");
    expect(proberInfo().online).toBe(true);
    const herePoll = takeJobs(400, "here");
    const pending = confirmRemotely({ url: "https://b" });
    const jobs = await takeJobs(400, "there");
    expect(jobs).toHaveLength(1);
    expect(await herePoll).toHaveLength(0);
    submitResults([{ id: jobs[0].id, outcome }], "there");
    await expect(pending).resolves.toMatchObject(outcome);
  });

  it("still gets nothing once the hold for the other location is over", async () => {
    vi.useFakeTimers();
    await takeJobs(0, "here");
    await takeJobs(0, "there");
    await takeJobs(0, "elsewhere");
    const herePoll = takeJobs(10_000, "here");
    const pending = confirmRemotely({ url: "https://a" });
    await vi.advanceTimersByTimeAsync(PROBER_HOLD_MS + PROBER_GATHER_MS + 10);
    const elsewhere = await takeJobs(0, "elsewhere");
    expect(elsewhere).toHaveLength(1);
    submitResults([{ id: elsewhere[0].id, outcome }], "elsewhere");
    await expect(pending).resolves.toMatchObject(outcome);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await herePoll).toHaveLength(0);
  });

  it("is the only one that runs this box's checks", async () => {
    vi.useFakeTimers();
    await takeJobs(0, "here");
    await takeJobs(0, "there");
    expect(selfProberOnline()).toBe(true);
    const therePoll = takeJobs(10_000, "there");
    const pending = checkViaProber({ url: "https://a" });
    await vi.advanceTimersByTimeAsync(PROBER_HOLD_MS + PROBER_GATHER_MS + 10);
    const here = await takeJobs(0, "here");
    expect(here).toHaveLength(1);
    submitResults([{ id: here[0].id, outcome }], "here");
    await expect(pending).resolves.toMatchObject(outcome);
    expect(metrics().localChecks.answered).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await therePoll).toHaveLength(0);
  });

  it("is skipped when it is not polling, and given up on when it does not answer", async () => {
    await takeJobs(0, "there");
    expect(selfProberOnline()).toBe(false);
    await expect(checkViaProber({ url: "https://a" })).resolves.toBeNull();
    expect(metrics().localChecks.skipped).toBe(1);

    await takeJobs(0, "here");
    await expect(
      checkViaProber({ url: "https://a" }, Date.now(), 30),
    ).resolves.toBeNull();
    expect(metrics().localChecks["timed-out"]).toBe(1);
    expect(await takeJobs(0, "here")).toHaveLength(0);
  });

  it("falls back to running the check in this process", async () => {
    const { runCheck } = await import("./checker");
    // Not polling: straight to the local check.
    await expect(checkLocally({ url: "https://a" })).resolves.toMatchObject({
      ok: true,
      latencyMs: 7,
    });
    expect(runCheck).toHaveBeenCalledTimes(1);
    // Polling and answering: the prober's reading, not a local one.
    await takeJobs(0, "here");
    const pending = checkLocally({ url: "https://b" });
    const jobs = await takeJobs(400, "here");
    submitResults([{ id: jobs[0].id, outcome }], "here");
    await expect(pending).resolves.toMatchObject(outcome);
    expect(runCheck).toHaveBeenCalledTimes(1);
  });

  it("gets the jobs queued right behind the first in the same poll", async () => {
    await takeJobs(0, "here");
    const poll = takeJobs(2000, "here");
    const first = checkViaProber({ url: "https://a" });
    await new Promise((resolve) => setTimeout(resolve, PROBER_GATHER_MS / 2));
    const second = checkViaProber({ url: "https://b" });
    const jobs = await poll;
    expect(jobs.map((j) => j.spec.url)).toEqual(["https://a", "https://b"]);
    submitResults(
      jobs.map((j) => ({ id: j.id, outcome })),
      "here",
    );
    await expect(first).resolves.toMatchObject(outcome);
    await expect(second).resolves.toMatchObject(outcome);
  });
});

describe("locations taking turns", () => {
  beforeEach(() => {
    process.env.PROBER_SECRET = "s";
    process.env.PROBER_NAME = "here";
    process.env.PROBER_PRIORITY = "there, here, far";
    resetProber();
    resetMetrics();
  });
  afterEach(() => {
    delete process.env.PROBER_SECRET;
    delete process.env.PROBER_NAME;
    delete process.env.PROBER_PRIORITY;
  });

  it("lists every other location that is polling, listed ones first, spares left out", async () => {
    expect(turnLocations()).toEqual([]);
    await takeJobs(0, "here");
    await takeJobs(0, "far");
    await takeJobs(0, "there");
    await takeJobs(0, "stranger");
    await takeJobs(0, "backup");
    process.env.PROBER_SPARES = "backup";
    expect(turnLocations()).toEqual(["there", "far", "stranger"]);
    expect(spareLocations()).toEqual(["backup"]);
    delete process.env.PROBER_SPARES;
  });

  it("hands the check to that location only, and says where it was read", async () => {
    await takeJobs(0, "here");
    await takeJobs(0, "there");
    await takeJobs(0, "far");
    const pending = checkAt({ url: "https://a" }, "far");
    expect(await takeJobs(0, "there")).toHaveLength(0);
    const jobs = await takeJobs(400, "far");
    expect(jobs).toHaveLength(1);
    submitResults([{ id: jobs[0].id, outcome }], "far");
    await expect(pending).resolves.toEqual({ ...outcome, location: "far" });
    expect(metrics().remoteChecks.answered).toBe(1);
  });

  it("runs the check here when the location is gone or does not answer", async () => {
    await expect(checkFrom({ url: "https://a" }, "far")).resolves.toEqual({
      ok: true,
      statusCode: 200,
      latencyMs: 7,
      error: null,
      location: "here",
    });
    expect(metrics().remoteChecks.skipped).toBe(1);
    await takeJobs(0, "far");
    await expect(
      checkAt({ url: "https://a" }, "far", Date.now(), 30),
    ).resolves.toBeNull();
    expect(metrics().remoteChecks["timed-out"]).toBe(1);
  });

  it("runs the check here when the location does not pick it up in time", async () => {
    vi.useFakeTimers();
    await takeJobs(0, "here");
    await takeJobs(0, "far");
    const outcome = checkFrom({ url: "https://a" }, "far");
    await vi.advanceTimersByTimeAsync(PROBER_PICKUP_MS - 1);
    expect(proberInfo().pending).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(outcome).resolves.toMatchObject({ location: "here" });
    expect(metrics().remoteChecks["timed-out"]).toBe(1);
    // The withdrawn job is not handed out after all.
    expect(await takeJobs(0, "far")).toEqual([]);
    vi.useRealTimers();
  });

  it("keeps a check that a poll found just before its pickup time ran out", async () => {
    vi.useFakeTimers();
    await takeJobs(0, "here");
    await takeJobs(0, "far");
    const pending = checkAt({ url: "https://a" }, "far");
    await vi.advanceTimersByTimeAsync(PROBER_PICKUP_MS - 100);
    // This poll waits a moment for more jobs, past the pickup time.
    const poll = takeJobs(5000, "far");
    await vi.advanceTimersByTimeAsync(500);
    const jobs = await poll;
    expect(jobs).toHaveLength(1);
    submitResults([{ id: jobs[0].id, outcome }], "far");
    await expect(pending).resolves.toEqual({ ...outcome, location: "far" });
    vi.useRealTimers();
  });

  it("drops a location from the turns once it stops polling", async () => {
    await takeJobs(0, "far", 1000);
    expect(turnLocations(1000 + PROBER_GAP_MS - 1)).toEqual(["far"]);
    expect(turnLocations(1000 + PROBER_GAP_MS)).toEqual([]);
  });

  it("lets this box's prober confirm what another location ran", async () => {
    await takeJobs(0, "here");
    await takeJobs(0, "there");
    const pending = confirmRemotely(
      { url: "https://a" },
      Date.now(),
      undefined,
      "there",
    );
    const jobs = await takeJobs(400, "here");
    expect(jobs).toHaveLength(1);
    submitResults([{ id: jobs[0].id, outcome }], "here");
    await expect(pending).resolves.toEqual({ ...outcome, location: "here" });
  });

  it("asks only the locations it is told to, and skips when none of them is polling", async () => {
    await takeJobs(0, "here");
    await takeJobs(0, "far");
    await expect(
      confirmRemotely({ url: "https://a" }, Date.now(), undefined, "here", [
        "there",
      ]),
    ).resolves.toBeNull();
    expect(metrics().confirms.skipped).toBe(1);
    await takeJobs(0, "there");
    const pending = confirmRemotely(
      { url: "https://a" },
      Date.now(),
      undefined,
      "here",
      ["here", "there"],
    );
    expect(await takeJobs(0, "far")).toHaveLength(0);
    const jobs = await takeJobs(400, "there");
    expect(jobs).toHaveLength(1);
    submitResults([{ id: jobs[0].id, outcome }], "there");
    await expect(pending).resolves.toEqual({ ...outcome, location: "there" });
  });
});
