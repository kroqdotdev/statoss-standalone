import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  alertDestination,
  incident,
  maintenanceSeries,
  monitor,
  statusPage,
  alert as alertTable,
} from "@/db/schema";
import {
  addDestination,
  removeDestination,
  setPageTicks,
} from "./alert-destinations";
import type { CheckOutcome } from "./checker";
import {
  getHomePlaces,
  getRegionStates,
  getState,
  insertCheck,
  latestCheck,
  rollUpOldHours,
  setState,
} from "./checks";
import { BACKOFF_MS, listDeliveries, recordDelivery } from "./deliveries";
import { allIncidents } from "./incidents";
import {
  emailRepeatDue,
  heartbeatOutcome,
  isDue,
  latencyChoiceNow,
  runExclusive,
  loadJobs,
  pruneChecks,
  reconcile,
  recordAlertResults,
  rememberExpiry,
  retryDeliveries,
  retryDestination,
  spreadSlots,
  stoppedAt,
  CONCURRENT_JOBS,
  tendMaintenance,
  tick,
  jobRegions,
  turnOf,
  type MonitorJob,
  type SchedulerDeps,
} from "./scheduler";
import { testDb } from "./test-db";
import { acknowledgeAlert } from "./alert-records";
import {
  createPolicy,
  escalationState,
  savePolicy,
  setPagePolicy,
} from "./escalation";
import { ensureOwnTeam } from "./teams";
import { SETTINGS } from "./settings";
import { registerPlace, registerRegion } from "./regions";
import { useTestPlaces } from "./test-places";

beforeEach(() => useTestPlaces());

/** The settings emailRepeatMinutes and emailRepeats, at their defaults. */
const EMAIL_REPEAT_MINUTES = SETTINGS.emailRepeatMinutes.default;
const EMAIL_REPEATS_PER_OUTAGE = SETTINGS.emailRepeats.default;

const JOB: MonitorJob = {
  id: "m1",
  name: "Main site",
  pageId: "p1",
  type: "http",
  url: "https://example.com",
  spec: { url: "https://example.com" },
  heartbeat: null,
  slowThresholdMs: null,
  page: {
    name: "Example",
    url: "https://status.example.com",
    alertsEnabled: true,
  },
  channels: [{ id: "account", kind: "email", to: "owner@example.com" }],
  onCall: false,
  repeatAlertMinutes: 0,
  subscriberOutageMinutes: 5,
  subscribersEnabled: true,
  latencyLocations: null,
  uptimeRegions: null,
  intervalSeconds: 60,
  retentionDays: 90,
};

type Outcome = { ok: boolean; latencyMs?: number };

function outcomeOf(o: Outcome): CheckOutcome {
  return {
    ok: o.ok,
    statusCode: o.ok ? 200 : 500,
    latencyMs: o.latencyMs ?? 50,
    error: o.ok ? null : "unexpected status 500",
  };
}

function makeDeps(
  outcomes: Outcome[],
  remote: Array<Outcome | null> = [],
): SchedulerDeps & {
  alertSpy: ReturnType<typeof vi.fn>;
  notifySpy: ReturnType<typeof vi.fn>;
  jobList: MonitorJob[];
  clock: { time: number };
} {
  let call = 0;
  let remoteCall = 0;
  const clock = { time: 1000 };
  const alertSpy = vi.fn().mockResolvedValue([]);
  const notifySpy = vi.fn().mockResolvedValue(undefined);
  const jobList = [JOB];
  const { sqlite, db } = testDb();
  return {
    jobs: () => jobList,
    sqlite,
    db,
    check: vi.fn().mockImplementation(() => {
      const outcome = outcomes[Math.min(call++, outcomes.length - 1)];
      return Promise.resolve(outcomeOf(outcome));
    }),
    confirm: vi.fn().mockImplementation(() => {
      const r = remote[Math.min(remoteCall++, remote.length - 1)] ?? null;
      return Promise.resolve(r === null ? null : outcomeOf(r));
    }),
    // This box in Madrid and Berlin beside it: one region, two places,
    // so a failure here is confirmed there.
    home: () => "madrid",
    turns: () => ["berlin"],
    alert: alertSpy,
    notify: notifySpy,
    now: () => (clock.time += 1000),
    alertSpy,
    notifySpy,
    jobList,
    clock,
  };
}

describe("loadJobs", () => {
  it("joins monitors with their page and the owner's email", () => {
    const { db } = testDb();
    const jobs = loadJobs(db);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      id: "m1",
      url: "https://example.com",
      spec: { url: "https://example.com", method: "GET" },
      page: { name: "Example", url: expect.stringMatching(/\/s\/example$/) },
      channels: [{ id: "account", kind: "email", to: "owner@example.com" }],
    });
  });

  it("leaves an archived monitor out", () => {
    const { db } = testDb();
    db.run(`UPDATE monitor SET archived_at = 1 WHERE id = 'm1'`);
    expect(loadJobs(db)).toEqual([]);
  });

  it("sends to the account's address unless the page says not to, and honours alerts off", () => {
    const { db } = testDb();
    db.run(`UPDATE status_page SET alert_owner_email = 0`);
    expect(loadJobs(db)[0].channels).toEqual([]);
    db.run(`UPDATE status_page SET alerts_enabled = 0`);
    expect(loadJobs(db)[0].channels).toBeNull();
  });

  it("carries the destinations the page ticked, with the webhook secret", () => {
    const { db } = testDb();
    const slack = addDestination(
      db,
      "u1",
      { kind: "slack", target: "https://hooks.slack.com/a" },
      1,
    ).row;
    const hook = addDestination(
      db,
      "u1",
      { kind: "webhook", target: "https://example.com/h", secret: "sec" },
      2,
    ).row;
    // On the account, not ticked: not the page's.
    addDestination(
      db,
      "u1",
      { kind: "discord", target: "https://discord.com/api/webhooks/1" },
      3,
    );
    setPageTicks(db, "u1", "p1", [slack.id, hook.id]);
    db.update(statusPage)
      .set({ repeatAlertMinutes: 30 })
      .where(eq(statusPage.id, "p1"))
      .run();
    expect(loadJobs(db)[0]).toMatchObject({
      channels: [
        { kind: "email", to: "owner@example.com" },
        { id: slack.id, kind: "slack", url: "https://hooks.slack.com/a" },
        {
          id: hook.id,
          kind: "webhook",
          url: "https://example.com/h",
          secret: "sec",
        },
      ],
      repeatAlertMinutes: 30,
    });
  });

  it("builds the request spec from the monitor's options", () => {
    const { db } = testDb();
    db.update(monitor)
      .set({
        method: "POST",
        headers: '{"Accept":"text/html"}',
        body: "x",
        keyword: "ok",
        keywordMode: "absent",
        slowThresholdMs: 800,
      })
      .where(eq(monitor.id, "m1"))
      .run();
    expect(loadJobs(db)[0]).toMatchObject({
      spec: {
        method: "POST",
        headers: { Accept: "text/html" },
        body: "x",
        keyword: "ok",
        keywordMode: "absent",
      },
      slowThresholdMs: 800,
    });
  });
});

describe("reconcile", () => {
  const slowJob = { ...JOB, slowThresholdMs: 500 };

  it("takes the local result when the second location was not asked", () => {
    const { row, verdict } = reconcile(JOB, outcomeOf({ ok: false }), null, 5);
    expect(row).toMatchObject({ ok: 0, error: "unexpected status 500" });
    expect(row.remoteOk).toBeUndefined();
    expect(verdict).toEqual({ ok: false, slow: false });
  });

  it("records the remote success when the local check failed but the remote passed", () => {
    const { row, verdict } = reconcile(
      JOB,
      outcomeOf({ ok: false }),
      outcomeOf({ ok: true, latencyMs: 120 }),
      5,
    );
    expect(row).toMatchObject({
      ok: 1,
      statusCode: 200,
      latencyMs: 120,
      error: null,
      remoteOk: 1,
      remoteLatencyMs: 120,
    });
    expect(verdict).toEqual({ ok: true, slow: false });
  });

  it("keeps where an overruled first look stopped, and the address the kept reading reached", () => {
    const { row } = reconcile(
      { ...JOB, url: "https://example.com" },
      {
        ok: false,
        statusCode: null,
        latencyMs: 10_000,
        error: "timeout",
        timing: { dnsMs: 2, connectMs: 7, tlsMs: 16, firstByteMs: null },
        address: "2a06:98c1:3121::9",
      },
      { ...outcomeOf({ ok: true, latencyMs: 90 }), address: "188.114.96.9" },
      5,
    );
    expect(row).toMatchObject({
      ok: 1,
      firstError:
        "timeout (connected to 2a06:98c1:3121::9, waiting for the response)",
      address: "188.114.96.9",
    });
    expect(
      stoppedAt(
        { url: "https://example.com" },
        {
          error: "timeout",
          timing: { dnsMs: 2, connectMs: 7, tlsMs: null, firstByteMs: null },
          address: "2a06:98c1:3121::9",
        },
      ),
    ).toBe("timeout (connected to 2a06:98c1:3121::9, in the TLS handshake)");
    expect(
      stoppedAt(
        { url: "https://example.com" },
        {
          error: "timeout",
          timing: { dnsMs: 2, connectMs: null, tlsMs: null, firstByteMs: null },
          address: null,
        },
      ),
    ).toBe("timeout (before connecting)");
    // An older prober says nothing about where it stopped.
    expect(
      stoppedAt(
        { url: "https://example.com" },
        { error: "timeout", timing: null, address: null },
      ),
    ).toBe("timeout");
  });

  it("keeps the failure when both locations failed", () => {
    const { row, verdict } = reconcile(
      JOB,
      outcomeOf({ ok: false }),
      outcomeOf({ ok: false }),
      5,
    );
    expect(row).toMatchObject({ ok: 0, remoteOk: 0 });
    expect(verdict.ok).toBe(false);
  });

  it("judges a reading against its own region's threshold", () => {
    const job = {
      ...JOB,
      slowThresholdMs: 500,
      slowThresholds: { "north-america": 900 },
      latencyLocations: ["europe", "north-america"],
    };
    const at = (location: string, latencyMs: number) => ({
      ...outcomeOf({ ok: true, latencyMs }),
      location,
    });
    expect(reconcile(job, at("iad", 700), null, 5).verdict.slow).toBe(false);
    expect(reconcile(job, at("iad", 950), null, 5).verdict.slow).toBe(true);
    expect(reconcile(job, at("madrid", 700), null, 5).verdict.slow).toBe(true);
    // Ashburn's second look at a slow Madrid reading is judged by its own.
    const confirmed = reconcile(job, at("madrid", 700), at("iad", 800), 5);
    expect(confirmed.verdict.slow).toBe(false);
    // Without them (a plan without locations), the monitor's number.
    const plain = { ...job, slowThresholds: null };
    expect(reconcile(plain, at("iad", 700), null, 5).verdict.slow).toBe(true);
  });

  it("keeps the reading on turn, and calls it slow only when the second look is slow too", () => {
    const local = outcomeOf({ ok: true, latencyMs: 900 });
    const fast = reconcile(
      slowJob,
      local,
      outcomeOf({ ok: true, latencyMs: 100 }),
      5,
    );
    expect(fast.verdict).toEqual({ ok: true, slow: false });
    expect(fast.row).toMatchObject({
      latencyMs: 900,
      slow: 0,
      remoteOk: 1,
      remoteLatencyMs: 100,
    });
    const slow = reconcile(
      slowJob,
      local,
      outcomeOf({ ok: true, latencyMs: 700 }),
      5,
    );
    expect(slow.verdict).toEqual({ ok: true, slow: true });
    expect(slow.row).toMatchObject({ latencyMs: 900, slow: 1 });
    const quickHere = reconcile(
      slowJob,
      outcomeOf({ ok: true, latencyMs: 200 }),
      outcomeOf({ ok: true, latencyMs: 800 }),
      5,
    );
    expect(quickHere.verdict).toEqual({ ok: true, slow: false });
    expect(quickHere.row).toMatchObject({ latencyMs: 200, remoteOk: 1 });
    const remoteDown = reconcile(slowJob, local, outcomeOf({ ok: false }), 5);
    expect(remoteDown.verdict).toEqual({ ok: true, slow: true });
    expect(remoteDown.row).toMatchObject({ latencyMs: 900, remoteOk: 0 });
    const alone = reconcile(slowJob, local, null, 5);
    expect(alone.verdict).toEqual({ ok: true, slow: true });
    // A failure the second place overrules: the success stands, with its
    // reading, and the first failure is kept beside it.
    const overruled = reconcile(
      slowJob,
      outcomeOf({ ok: false }),
      outcomeOf({ ok: true, latencyMs: 120 }),
      5,
    );
    expect(overruled.verdict).toEqual({ ok: true, slow: false });
    expect(overruled.row).toMatchObject({
      ok: 1,
      latencyMs: 120,
      error: null,
      firstError: "unexpected status 500",
    });
  });
});

describe("tick", () => {
  it("records a check row and an up state on success", async () => {
    const deps = makeDeps([{ ok: true }]);
    await tick(deps);
    const rows = deps.sqlite.prepare(`SELECT * FROM check_result`).all();
    expect(rows).toHaveLength(1);
    expect(getState(deps.sqlite, "m1")?.status).toBe("up");
    expect(deps.alertSpy).not.toHaveBeenCalled();
    expect(deps.confirm).not.toHaveBeenCalled();
  });

  it("alerts once after two consecutive failures and opens an incident", async () => {
    const deps = makeDeps([{ ok: false }]);
    await tick(deps);
    expect(deps.alertSpy).not.toHaveBeenCalled();
    await tick(deps);
    expect(deps.alertSpy).toHaveBeenCalledOnce();
    expect(deps.alertSpy.mock.calls[0][0]).toMatchObject([
      { kind: "email", to: "owner@example.com" },
    ]);
    expect(deps.alertSpy.mock.calls[0][1]).toMatchObject({
      page: "Example",
      monitor: "Main site",
      kind: "went-down",
      error: "unexpected status 500",
    });
    await tick(deps);
    expect(deps.alertSpy).toHaveBeenCalledOnce();
    expect(getState(deps.sqlite, "m1")?.status).toBe("down");
    const incidents = allIncidents(deps.db, "p1");
    expect(incidents).toHaveLength(1);
    expect(incidents[0]).toMatchObject({
      title: "Main site is down",
      auto: true,
      status: "investigating",
      resolvedAt: null,
      monitors: [{ id: "m1", name: "Main site" }],
    });
    expect(incidents[0].updates[0].body).toContain("HTTP 500");
  });

  it("dates an outage from its first failed check, not the second", async () => {
    const deps = makeDeps([{ ok: false }, { ok: false }]);
    await tick(deps);
    const first = latestCheck(deps.sqlite, "m1")?.ts;
    await tick(deps);
    expect(latestCheck(deps.sqlite, "m1")?.ts).toBeGreaterThan(first ?? 0);
    expect(getState(deps.sqlite, "m1")?.since).toBe(first);
    expect(deps.alertSpy.mock.calls[0][1]).toMatchObject({
      kind: "went-down",
      downSince: first,
    });
    expect(allIncidents(deps.db, "p1")[0].startedAt).toBe(first);
  });

  it("alerts recovery with the downSince timestamp and resolves the incident", async () => {
    const deps = makeDeps([{ ok: false }, { ok: false }, { ok: true }]);
    await tick(deps);
    await tick(deps);
    const downSince = getState(deps.sqlite, "m1")?.since;
    await tick(deps);
    expect(deps.alertSpy).toHaveBeenCalledTimes(2);
    expect(deps.alertSpy.mock.calls[1][1]).toMatchObject({
      kind: "recovered",
      downSince,
    });
    expect(getState(deps.sqlite, "m1")?.status).toBe("up");
    const [view] = allIncidents(deps.db, "p1");
    expect(view.resolvedAt).not.toBeNull();
    expect(view.status).toBe("resolved");
    expect(view.updates[0].body).toMatch(/Recovered/);
    // Subscribers were never told about the outage, so not about the recovery either.
    expect(deps.notifySpy).not.toHaveBeenCalled();
  });

  it("writes nothing for a monitor archived while its check was out", async () => {
    const deps = makeDeps([{ ok: false }]);
    deps.check = vi.fn(async () => {
      deps.sqlite
        .prepare(`UPDATE monitor SET archived_at = 1 WHERE id = 'm1'`)
        .run();
      return { ok: false, statusCode: 500, latencyMs: 80, error: "boom" };
    });
    await tick(deps);
    await tick(deps);
    expect(deps.sqlite.prepare(`SELECT * FROM check_result`).all()).toEqual([]);
    expect(getState(deps.sqlite, "m1")).toBeUndefined();
    expect(deps.alertSpy).not.toHaveBeenCalled();
  });

  it("keeps the expiry date a domain check read, and only rewrites it when it moves", async () => {
    const deps = makeDeps([{ ok: true }]);
    deps.jobList.splice(0, 1, {
      ...JOB,
      type: "domain",
      url: "example.com",
      spec: { type: "domain", url: "example.com" },
    });
    const expiresAt = Date.UTC(2027, 2, 1);
    deps.check = vi.fn(() =>
      Promise.resolve({
        ok: true,
        statusCode: 200,
        latencyMs: 80,
        error: null,
        expiresAt,
      }),
    );
    await tick(deps);
    const read = () =>
      deps.db
        .select({ expiresAt: monitor.expiresAt })
        .from(monitor)
        .where(eq(monitor.id, JOB.id))
        .get()?.expiresAt;
    expect(read()).toBe(expiresAt);
    // An HTTP monitor never gets one.
    rememberExpiry(
      deps.db,
      { id: JOB.id, type: "http" },
      { ok: true, statusCode: 200, latencyMs: 1, error: null, expiresAt: 5 },
      null,
    );
    expect(read()).toBe(expiresAt);
  });

  it("does not ask a second location to repeat a registry's answer", async () => {
    const deps = makeDeps([{ ok: true }], [{ ok: true }]);
    deps.jobList.splice(0, 1, {
      ...JOB,
      type: "domain",
      url: "example.com",
      spec: { type: "domain", url: "example.com" },
    });
    const answers: CheckOutcome[] = [
      {
        ok: false,
        statusCode: 200,
        latencyMs: 90,
        error: "domain expires in 12 days",
      },
      { ok: false, statusCode: null, latencyMs: 5000, error: "timeout" },
      {
        ok: false,
        statusCode: 503,
        latencyMs: 90,
        error: "registry answered 503",
      },
      {
        ok: false,
        statusCode: 404,
        latencyMs: 90,
        error: "domain not registered",
      },
    ];
    let i = 0;
    deps.check = vi
      .fn()
      .mockImplementation(() => Promise.resolve(answers[i++]));
    await tick(deps);
    expect(deps.confirm).not.toHaveBeenCalled();
    await tick(deps);
    await tick(deps);
    await tick(deps);
    expect(deps.confirm).toHaveBeenCalledTimes(3);
  });

  it("asks the second location on a failure and trusts it when it passes", async () => {
    const deps = makeDeps([{ ok: false }], [{ ok: true, latencyMs: 80 }]);
    await tick(deps);
    await tick(deps);
    expect(deps.confirm).toHaveBeenCalledTimes(2);
    expect(getState(deps.sqlite, "m1")?.status).toBe("up");
    expect(deps.alertSpy).not.toHaveBeenCalled();
    const last = latestCheck(deps.sqlite, "m1")!;
    expect(last.ok).toBe(1);
    expect(last.remoteOk).toBe(1);
  });

  it("goes down when both locations fail", async () => {
    const deps = makeDeps([{ ok: false }], [{ ok: false }]);
    await tick(deps);
    await tick(deps);
    expect(getState(deps.sqlite, "m1")?.status).toBe("down");
    expect(deps.alertSpy).toHaveBeenCalledOnce();
  });

  it("marks a monitor slow and back to normal, with alerts", async () => {
    const deps = makeDeps([
      { ok: true, latencyMs: 900 },
      { ok: true, latencyMs: 900 },
      { ok: true, latencyMs: 100 },
    ]);
    deps.jobList[0] = { ...JOB, slowThresholdMs: 500 };
    await tick(deps);
    expect(getState(deps.sqlite, "m1")?.status).toBe("up");
    await tick(deps);
    expect(getState(deps.sqlite, "m1")?.status).toBe("slow");
    expect(deps.alertSpy.mock.calls[0][1]).toMatchObject({
      kind: "went-slow",
      latencyMs: 900,
      thresholdMs: 500,
    });
    await tick(deps);
    expect(getState(deps.sqlite, "m1")?.status).toBe("up");
    expect(deps.alertSpy.mock.calls[1][1]).toMatchObject({
      kind: "back-to-normal",
    });
    // No incident for slowness: only outages open one.
    expect(allIncidents(deps.db, "p1")).toHaveLength(0);
  });

  it("repeats a still-down alert after the repeat interval", async () => {
    const deps = makeDeps([{ ok: false }]);
    deps.jobList[0] = { ...JOB, repeatAlertMinutes: 30 };
    await tick(deps);
    await tick(deps);
    expect(deps.alertSpy).toHaveBeenCalledOnce();
    await tick(deps);
    expect(deps.alertSpy).toHaveBeenCalledOnce();
    deps.clock.time += 30 * 60_000;
    await tick(deps);
    expect(deps.alertSpy).toHaveBeenCalledTimes(2);
    expect(deps.alertSpy.mock.calls[1][0]).toMatchObject([
      { kind: "email", to: "owner@example.com" },
    ]);
    expect(deps.alertSpy.mock.calls[1][1]).toMatchObject({
      kind: "still-down",
    });
    await tick(deps);
    expect(deps.alertSpy).toHaveBeenCalledTimes(2);
  });

  it("tells subscribers once the outage has lasted long enough, and when it ends", async () => {
    const deps = makeDeps([
      { ok: false },
      { ok: false },
      { ok: false },
      { ok: true },
    ]);
    await tick(deps);
    await tick(deps);
    expect(deps.notifySpy).not.toHaveBeenCalled();
    deps.clock.time += 5 * 60_000;
    await tick(deps);
    expect(deps.notifySpy).toHaveBeenCalledOnce();
    expect(deps.notifySpy.mock.calls[0][0]).toEqual({
      id: "p1",
      name: "Example",
      url: "https://status.example.com",
    });
    expect(deps.notifySpy.mock.calls[0][1].subject).toContain(
      "Main site is down",
    );
    await tick(deps);
    expect(deps.notifySpy).toHaveBeenCalledTimes(2);
    expect(deps.notifySpy.mock.calls[1][1].subject).toContain("resolved");
  });

  it("tells subscribers nothing about an automatic incident when the owner chose never", async () => {
    const deps = makeDeps([
      { ok: false },
      { ok: false },
      { ok: false },
      { ok: true },
    ]);
    deps.jobList[0] = { ...JOB, subscriberOutageMinutes: -1 };
    await tick(deps);
    await tick(deps);
    deps.clock.time += 60 * 60_000;
    await tick(deps);
    await tick(deps);
    expect(deps.notifySpy).not.toHaveBeenCalled();
    // The incident itself still opened and closed on the page.
    expect(allIncidents(deps.db, "p1")).toHaveLength(1);
  });

  it("does not mail subscribers on a plan without them", async () => {
    const deps = makeDeps([{ ok: false }]);
    deps.jobList[0] = { ...JOB, subscribersEnabled: false };
    await tick(deps);
    await tick(deps);
    deps.clock.time += 10 * 60_000;
    await tick(deps);
    expect(deps.notifySpy).not.toHaveBeenCalled();
  });

  it("keeps checks during maintenance but does not count or alert on them", async () => {
    const deps = makeDeps([{ ok: false }]);
    const now = deps.clock.time;
    deps.db
      .insert(incident)
      .values({
        id: "mw",
        pageId: "p1",
        kind: "maintenance",
        title: "Upgrade",
        status: "scheduled",
        startedAt: now - 1000,
        endsAt: now + 60 * 60_000,
      })
      .run();
    await tick(deps);
    await tick(deps);
    expect(deps.alertSpy).not.toHaveBeenCalled();
    expect(deps.confirm).not.toHaveBeenCalled();
    expect(getState(deps.sqlite, "m1")).toBeUndefined();
    const rows = deps.sqlite
      .prepare(`SELECT maintenance FROM check_result`)
      .all() as Array<{ maintenance: number }>;
    expect(rows).toEqual([{ maintenance: 1 }, { maintenance: 1 }]);
  });

  it("does not alert when the page has no channels", async () => {
    const deps = makeDeps([{ ok: false }]);
    deps.jobList[0] = { ...JOB, channels: null };
    await tick(deps);
    await tick(deps);
    expect(deps.alertSpy).not.toHaveBeenCalled();
    expect(getState(deps.sqlite, "m1")?.status).toBe("down");
  });

  it("finishes the other monitors when one throws", async () => {
    const deps = makeDeps([{ ok: true }]);
    deps.sqlite
      .prepare(
        `INSERT INTO monitor (id, page_id, name, url) VALUES ('m2', 'p1', 'Broken', 'https://broken.example.com')`,
      )
      .run();
    deps.jobList.unshift({
      ...JOB,
      id: "m2",
      name: "Broken",
      url: "https://broken.example.com",
      spec: { url: "https://broken.example.com" },
    });
    const good = deps.check;
    deps.check = vi.fn((spec: { url: string }) =>
      spec.url.includes("broken")
        ? Promise.reject(new Error("db exploded"))
        : good(spec),
    );
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(tick(deps)).resolves.toMatchObject({ jobs: 2 });
    expect(errorSpy).toHaveBeenCalledWith(
      "[scheduler] monitor tick failed",
      expect.any(Error),
    );
    expect(getState(deps.sqlite, "m1")?.status).toBe("up");
    expect(getState(deps.sqlite, "m2")).toBeUndefined();
    errorSpy.mockRestore();
  });

  it("survives an alert function that rejects", async () => {
    const deps = makeDeps([{ ok: false }]);
    deps.alert = vi.fn().mockRejectedValue(new Error("smtp down"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await tick(deps);
    await expect(tick(deps)).resolves.toMatchObject({ jobs: 1 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(errorSpy).toHaveBeenCalledWith(
      "[scheduler] alert failed",
      expect.any(Error),
    );
    errorSpy.mockRestore();
  });

  it("does not wait for a slow alert before finishing the tick", async () => {
    const deps = makeDeps([{ ok: false }]);
    deps.alert = vi.fn(() => new Promise<never>(() => {}));
    await tick(deps);
    await expect(tick(deps)).resolves.toMatchObject({ jobs: 1 });
    expect(deps.alert).toHaveBeenCalledOnce();
  });
});

describe("email repeats", () => {
  const MIN = 60_000;
  const WITH_SLACK: MonitorJob["channels"] = [
    { id: "account", kind: "email", to: "owner@example.com" },
    { id: "s", kind: "slack", url: "https://hooks.slack.com/services/T/B/x" },
  ];

  /** A monitor that has just gone down, and when its alert went. */
  async function wentDown(
    repeatAlertMinutes: number,
    channels: MonitorJob["channels"],
  ) {
    const deps = makeDeps([{ ok: false }]);
    deps.jobList[0] = { ...JOB, repeatAlertMinutes, channels };
    await tick(deps);
    await tick(deps);
    expect(deps.alertSpy).toHaveBeenCalledOnce();
    const at = (deps.alertSpy.mock.calls[0][1] as { now: number }).now;
    return { deps, at };
  }

  /** The repeats sent so far: when, and whether email and Slack were among the channels. */
  function repeats(deps: ReturnType<typeof makeDeps>) {
    // A nudge about the automatic incident is not a repeat.
    return deps.alertSpy.mock.calls
      .slice(1)
      .filter(
        ([, event]) => (event as { kind: string }).kind !== "quiet-incident",
      )
      .map(([channels, event]) => ({
        now: (event as { now: number }).now,
        kind: (event as { kind: string }).kind,
        email: (channels as Array<{ kind: string }>).some(
          (d) => d.kind === "email",
        ),
        slack: (channels as Array<{ kind: string }>).some(
          (d) => d.kind === "slack",
        ),
      }));
  }

  it("sends email repeats at most every 30 minutes while Slack keeps the page's interval", async () => {
    const { deps, at } = await wentDown(1, WITH_SLACK);
    for (let m = 1; m <= 65; m++) {
      deps.clock.time = at + m * MIN;
      await tick(deps);
    }
    const sent = repeats(deps);
    expect(sent).toHaveLength(65);
    expect(sent.every((r) => r.kind === "still-down" && r.slack)).toBe(true);
    const emails = [at, ...sent.filter((r) => r.email).map((r) => r.now)];
    expect(emails).toHaveLength(3);
    for (let i = 1; i < emails.length; i++)
      expect(emails[i] - emails[i - 1]).toBeGreaterThanOrEqual(
        EMAIL_REPEAT_MINUTES * MIN,
      );
  });

  it("sends nothing between email repeats on a page with email alone", async () => {
    const { deps, at } = await wentDown(5, JOB.channels);
    for (let m = 1; m <= 29; m++) {
      deps.clock.time = at + m * MIN;
      await tick(deps);
    }
    expect(deps.alertSpy).toHaveBeenCalledOnce();
    deps.clock.time = at + 31 * MIN;
    await tick(deps);
    expect(repeats(deps)).toMatchObject([{ kind: "still-down", email: true }]);
  });

  it("stops email repeats after 24 in one outage, and Slack goes on", async () => {
    const { deps, at } = await wentDown(30, WITH_SLACK);
    for (let n = 1; n <= 30; n++) {
      deps.clock.time = at + n * 31 * MIN;
      await tick(deps);
    }
    const sent = repeats(deps);
    expect(sent).toHaveLength(30);
    expect(sent.every((r) => r.slack)).toBe(true);
    expect(sent.filter((r) => r.email)).toHaveLength(EMAIL_REPEATS_PER_OUTAGE);
    expect(sent.slice(EMAIL_REPEATS_PER_OUTAGE).some((r) => r.email)).toBe(
      false,
    );
  });

  it("counts again from the start of the next outage", async () => {
    const deps = makeDeps([{ ok: false }, { ok: false }, { ok: true }]);
    deps.jobList[0] = { ...JOB, repeatAlertMinutes: 30 };
    await tick(deps);
    await tick(deps);
    await tick(deps);
    expect(getState(deps.sqlite, "m1")?.status).toBe("up");
    deps.check = vi.fn().mockResolvedValue(outcomeOf({ ok: false }));
    await tick(deps);
    await tick(deps);
    const down = deps.alertSpy.mock.calls.at(-1)![1] as {
      kind: string;
      now: number;
    };
    expect(down.kind).toBe("went-down");
    deps.clock.time = down.now + 31 * MIN;
    await tick(deps);
    expect(deps.alertSpy.mock.calls.at(-1)).toMatchObject([
      [{ kind: "email", to: "owner@example.com" }],
      { kind: "still-down" },
    ]);
  });

  it("holds an email until 30 minutes after the last one", () => {
    const known = { since: 0, lastAt: 0, repeats: 0 };
    const outage = { since: 0, lastAlertAt: 29 * MIN };
    expect(emailRepeatDue(known, outage, 1, 29 * MIN)).toEqual({
      email: false,
      count: known,
    });
    expect(emailRepeatDue(known, outage, 1, 30 * MIN)).toEqual({
      email: true,
      count: { since: 0, lastAt: 30 * MIN, repeats: 1 },
    });
  });

  it("stops after the outage's allowance", () => {
    const known = { since: 0, lastAt: 0, repeats: EMAIL_REPEATS_PER_OUTAGE };
    expect(
      emailRepeatDue(known, { since: 0, lastAlertAt: 0 }, 60, 90 * MIN).email,
    ).toBe(false);
  });

  it("after a restart, takes the last alert for the last email and the time down for the count", () => {
    // Down since 0 and alerted a minute ago: no email for 30 minutes.
    const recent = { since: 0, lastAlertAt: 50 * MIN };
    expect(emailRepeatDue(undefined, recent, 1, 51 * MIN).email).toBe(false);
    expect(emailRepeatDue(undefined, recent, 1, 80 * MIN)).toEqual({
      email: true,
      count: { since: 0, lastAt: 80 * MIN, repeats: 2 },
    });
    // Down for 13 hours on a one-minute repeat: 26 emails' worth, past the allowance.
    const long = { since: 0, lastAlertAt: 13 * 60 * MIN };
    expect(emailRepeatDue(undefined, long, 1, 14 * 60 * MIN).email).toBe(false);
  });

  it("starts a new count for a new outage", () => {
    const old = { since: 0, lastAt: 0, repeats: EMAIL_REPEATS_PER_OUTAGE };
    const fresh = { since: 100 * MIN, lastAlertAt: 100 * MIN };
    expect(emailRepeatDue(old, fresh, 1, 130 * MIN)).toEqual({
      email: true,
      count: { since: 100 * MIN, lastAt: 130 * MIN, repeats: 1 },
    });
  });
});

describe("isDue", () => {
  it("runs every tick on the paid interval", () => {
    const { sqlite } = testDb();
    expect(isDue(sqlite, JOB, 5000)).toBe(true);
  });

  it("measures from the tick that last ran the job, not its check row", () => {
    const { sqlite } = testDb();
    const slow = { ...JOB, intervalSeconds: 300 };
    // The row landed 40 s into the spread; the job is still on its rhythm.
    const tickAt = 1_000_000;
    expect(isDue(sqlite, slow, tickAt + 300_000, tickAt)).toBe(true);
    expect(isDue(sqlite, slow, tickAt + 200_000, tickAt)).toBe(false);
  });

  it("waits for a longer interval to pass since the last check", async () => {
    const deps = makeDeps([{ ok: true }]);
    const slow = { ...JOB, intervalSeconds: 300 };
    deps.jobList.splice(0, 1, slow);
    await tick(deps);
    await tick(deps);
    const rows = deps.sqlite
      .prepare(
        `SELECT count(*) AS n FROM check_result
         WHERE monitor_num = (SELECT num FROM monitor WHERE id = 'm1')`,
      )
      .get() as { n: number };
    expect(rows.n).toBe(1);
    const last = latestCheck(deps.sqlite, "m1")!;
    expect(isDue(deps.sqlite, slow, last.ts + 200_000)).toBe(false);
    expect(isDue(deps.sqlite, slow, last.ts + 280_000)).toBe(true);
  });
});

describe("pruneChecks", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const now = 100 * DAY;

  function seed(sqlite: ReturnType<typeof testDb>["sqlite"], id: string) {
    for (const age of [1, 6, 8, 30, 89, 91]) {
      insertCheck(sqlite, {
        monitorId: id,
        ts: now - age * DAY,
        ok: 1,
        statusCode: 200,
        latencyMs: 10,
        error: null,
      });
    }
  }

  function ages(sqlite: ReturnType<typeof testDb>["sqlite"], id: string) {
    return sqlite
      .prepare(
        `SELECT ts FROM check_result
         WHERE monitor_num = (SELECT num FROM monitor WHERE id = ?) ORDER BY ts`,
      )
      .all(id)
      .map((r) => Math.round((now - (r as { ts: number }).ts) / DAY))
      .sort((a, b) => a - b);
  }

  function rollupAges(sqlite: ReturnType<typeof testDb>["sqlite"], id: string) {
    return sqlite
      .prepare("SELECT ts FROM check_hour WHERE monitor_id = ? ORDER BY ts")
      .all(id)
      .map((r) => Math.round((now - (r as { ts: number }).ts) / DAY))
      .sort((a, b) => a - b);
  }

  it("trims checks to retentionDays and rollups to historyDays", () => {
    const { sqlite, db } = testDb();
    db.insert(monitor)
      .values({
        id: "m2",
        pageId: "p1",
        name: "Second",
        url: "https://example.com/2",
      })
      .run();
    seed(sqlite, "m1");
    seed(sqlite, "m2");
    const deleted = pruneChecks(sqlite, now, {
      retentionDays: 7,
      historyDays: 60,
    });
    // Raw: everything past 7 days goes (4 each). Rollups: past 60 days (2 each).
    expect(deleted).toBe(4 + 4 + 2 + 2);
    expect(ages(sqlite, "m1")).toEqual([1, 6]);
    expect(ages(sqlite, "m2")).toEqual([1, 6]);
    expect(rollupAges(sqlite, "m2")).toEqual([1, 6, 8, 30]);
  });

  it("keeps 35 days of rollups, for the month's report, whatever historyDays says", () => {
    const { sqlite } = testDb();
    seed(sqlite, "m1");
    pruneChecks(sqlite, now, { retentionDays: 7, historyDays: 7 });
    expect(rollupAges(sqlite, "m1")).toEqual([1, 6, 8, 30]);
  });

  it("reads the settings when not told", () => {
    const { sqlite } = testDb();
    seed(sqlite, "m1");
    vi.stubEnv("RETENTION_DAYS", "7");
    vi.stubEnv("HISTORY_DAYS", "90");
    pruneChecks(sqlite, now);
    vi.unstubAllEnvs();
    expect(ages(sqlite, "m1")).toEqual([1, 6]);
    expect(rollupAges(sqlite, "m1")).toEqual([1, 6, 8, 30, 89]);
  });

  it("prunes days like hours, keeping a day while any of its hours is wanted", () => {
    const { sqlite } = testDb();
    const HOUR = DAY / 24;
    for (const age of [30, 90, 91])
      insertCheck(sqlite, {
        monitorId: "m1",
        ts: now - age * DAY + 6 * HOUR,
        ok: 1,
        statusCode: 200,
        latencyMs: 10,
        error: null,
        location: "a",
      });
    rollUpOldHours(sqlite, now);
    const dayAges = (table: string) =>
      sqlite
        .prepare(`SELECT ts FROM ${table} WHERE monitor_id = 'm1' ORDER BY ts`)
        .pluck()
        .all()
        .map((ts) => Math.round((now - (ts as number)) / DAY))
        .sort((a, b) => a - b);
    expect(dayAges("check_day")).toEqual([30, 90, 91]);
    expect(dayAges("check_location_day")).toEqual([30, 90, 91]);
    // Ninety days back from noon is noon on the 90-day-old day: it stays.
    pruneChecks(sqlite, now + 12 * HOUR, {
      retentionDays: 14,
      historyDays: 90,
    });
    expect(dayAges("check_day")).toEqual([30, 90]);
    expect(dayAges("check_location_day")).toEqual([30, 90]);
  });
});

describe("check types", () => {
  it("leaves components out of the jobs and caps a certificate's interval", () => {
    const { db } = testDb();
    db.insert(monitor)
      .values({
        id: "c1",
        pageId: "p1",
        name: "App",
        type: "component",
        url: "",
      })
      .run();
    db.insert(monitor)
      .values({
        id: "cert",
        pageId: "p1",
        name: "TLS",
        type: "certificate",
        url: "example.com",
        warnDays: 7,
      })
      .run();
    const jobs = loadJobs(db);
    expect(jobs.map((j) => j.id).sort()).toEqual(["cert", "m1"]);
    const cert = jobs.find((j) => j.id === "cert");
    expect(cert?.spec).toEqual({
      type: "certificate",
      url: "example.com",
      port: 443,
      warnDays: 7,
      timeoutMs: SETTINGS.checkTimeoutSeconds.default * 1000,
    });
    expect(cert?.intervalSeconds).toBe(3600);
    expect(cert?.slowThresholdMs).toBeNull();
  });

  it("judges a heartbeat by its last ping, with the clock starting at creation", () => {
    const job: MonitorJob = {
      ...JOB,
      type: "heartbeat",
      url: "",
      heartbeat: {
        lastAt: null,
        periodSeconds: 600,
        graceSeconds: 60,
        createdAt: 0,
      },
    };
    expect(heartbeatOutcome(job, 600_000).ok).toBe(true);
    expect(heartbeatOutcome(job, 700_000)).toMatchObject({
      ok: false,
      error: "no ping yet",
    });
    const pinged = {
      ...job,
      heartbeat: { ...job.heartbeat!, lastAt: 1_000_000 },
    };
    expect(heartbeatOutcome(pinged, 1_600_000).ok).toBe(true);
    expect(heartbeatOutcome(pinged, 2_000_000)).toMatchObject({
      ok: false,
      error: "no ping for 17 min",
    });
  });

  it("runs a heartbeat without the network and records no response time", async () => {
    const deps = makeDeps([{ ok: true }]);
    deps.jobList[0] = {
      ...JOB,
      type: "heartbeat",
      url: "",
      heartbeat: {
        lastAt: null,
        periodSeconds: 60,
        graceSeconds: 0,
        createdAt: -600_000,
      },
    };
    await tick(deps);
    expect(deps.check).not.toHaveBeenCalled();
    expect(deps.confirm).not.toHaveBeenCalled();
    const latest = latestCheck(deps.sqlite, "m1");
    expect(latest?.ok).toBe(0);
    expect(latest?.latencyMs).toBeNull();
    expect(latest?.error).toBe("no ping yet");
  });
});

describe("maintenance notices", () => {
  const HOUR = 60 * 60_000;
  it("reminds a day ahead too when the owner asked, and not at all when they did not", () => {
    const deps = makeDeps([{ ok: true }]);
    const now = 100 * HOUR;
    const plan = (id: string, remind: { day: boolean; hour: boolean }) =>
      deps.db
        .insert(incident)
        .values({
          id,
          pageId: "p1",
          kind: "maintenance",
          title: `Work ${id}`,
          status: "scheduled",
          impact: "none",
          startedAt: now + 23.5 * HOUR,
          endsAt: now + 25 * HOUR,
          remindDay: remind.day,
          remindHour: remind.hour,
          createdAt: new Date(now - 48 * HOUR),
          updatedAt: new Date(now - 48 * HOUR),
        })
        .run();
    plan("both", { day: true, hour: true });
    plan("none", { day: false, hour: false });
    tendMaintenance(deps, now);
    expect(deps.notifySpy.mock.calls.map((c) => c[1].subject)).toEqual([
      "Example: Work both starts in 24 hours",
    ]);
    // Once a day ahead, then the hour's when it comes, and none for "none".
    tendMaintenance(deps, now + HOUR);
    tendMaintenance(deps, now + 22.7 * HOUR);
    expect(deps.notifySpy.mock.calls.map((c) => c[1].subject)).toEqual([
      "Example: Work both starts in 24 hours",
      "Example: Work both starts in an hour",
    ]);
  });

  it("marks a reminder that would be late as sent, without a mail", () => {
    const deps = makeDeps([{ ok: true }]);
    const now = 100 * HOUR;
    deps.db
      .insert(incident)
      .values({
        id: "late",
        pageId: "p1",
        kind: "maintenance",
        title: "Moved",
        status: "scheduled",
        impact: "none",
        // Planned days ago, now starting in five hours: the day's reminder
        // would say 24 hours, so it goes unsent; the hour's comes on time.
        startedAt: now + 5 * HOUR,
        endsAt: now + 6 * HOUR,
        remindDay: true,
        remindHour: true,
        createdAt: new Date(now - 72 * HOUR),
        updatedAt: new Date(now - 72 * HOUR),
      })
      .run();
    tendMaintenance(deps, now);
    expect(deps.notifySpy).not.toHaveBeenCalled();
    expect(deps.db.select().from(incident).get()?.remindedDayAt).toBe(now);
    tendMaintenance(deps, now + 4.2 * HOUR);
    expect(deps.notifySpy.mock.calls.map((c) => c[1].subject)).toEqual([
      "Example: Moved starts in an hour",
    ]);
  });

  it("reminds subscribers an hour before a window planned well ahead", () => {
    const deps = makeDeps([{ ok: true }]);
    const now = 10 * HOUR;
    deps.db
      .insert(incident)
      .values({
        id: "w1",
        pageId: "p1",
        kind: "maintenance",
        title: "Upgrade",
        status: "scheduled",
        impact: "none",
        startedAt: now + 50 * 60_000,
        endsAt: now + 2 * HOUR,
        createdAt: new Date(now - 5 * HOUR),
        updatedAt: new Date(now - 5 * HOUR),
      })
      .run();
    tendMaintenance(deps, now);
    expect(deps.notifySpy).toHaveBeenCalledTimes(1);
    expect(deps.notifySpy.mock.calls[0][1]).toMatchObject({
      subject: "Example: Upgrade starts in an hour",
    });
    // Once is enough.
    tendMaintenance(deps, now + 60_000);
    expect(deps.notifySpy).toHaveBeenCalledTimes(1);
  });

  it("does not remind about a window scheduled a moment ago", () => {
    const deps = makeDeps([{ ok: true }]);
    const now = 10 * HOUR;
    deps.db
      .insert(incident)
      .values({
        id: "w1",
        pageId: "p1",
        kind: "maintenance",
        title: "Quick fix",
        status: "scheduled",
        impact: "none",
        startedAt: now + 30 * 60_000,
        endsAt: now + HOUR,
        createdAt: new Date(now - 60_000),
        updatedAt: new Date(now - 60_000),
      })
      .run();
    tendMaintenance(deps, now);
    expect(deps.notifySpy).not.toHaveBeenCalled();
    expect(deps.db.select().from(incident).all()[0].remindedAt).toBe(now);
  });

  it("does not remind about a quiet window", () => {
    const deps = makeDeps([{ ok: true }]);
    const now = 10 * HOUR;
    deps.db
      .insert(incident)
      .values({
        id: "w1",
        pageId: "p1",
        kind: "maintenance",
        title: "Deploying v1.0.0",
        status: "scheduled",
        impact: "none",
        startedAt: now + 30 * 60_000,
        endsAt: now + HOUR,
        quiet: true,
        createdAt: new Date(now - 5 * HOUR),
        updatedAt: new Date(now - 5 * HOUR),
      })
      .run();
    tendMaintenance(deps, now);
    expect(deps.notifySpy).not.toHaveBeenCalled();
    expect(deps.db.select().from(incident).all()[0].remindedAt).toBe(now);
  });

  it("plans a repeating window a week ahead and tells subscribers once", () => {
    const deps = makeDeps([{ ok: true }]);
    const now = 1000 * HOUR;
    const first = now - 6 * 24 * HOUR;
    deps.db
      .insert(maintenanceSeries)
      .values({
        id: "s1",
        pageId: "p1",
        cadence: "weekly",
        zone: "UTC",
        firstStartsAt: first,
        durationMs: HOUR,
        title: "Nightly backup",
        body: "",
        monitorIds: "[]",
        madeThrough: first,
      })
      .run();
    tendMaintenance(deps, now);
    const planned = deps.db.select().from(incident).all();
    expect(planned).toMatchObject([
      { seriesId: "s1", startedAt: first + 7 * 24 * HOUR, notifiedAt: now },
    ]);
    expect(deps.notifySpy).toHaveBeenCalledTimes(1);
    expect(deps.notifySpy.mock.calls[0][1].subject).toMatch(/Nightly backup/);
    tendMaintenance(deps, now + 60_000);
    expect(deps.notifySpy).toHaveBeenCalledTimes(1);
  });

  it("closes a window when its end passes and tells subscribers", () => {
    const deps = makeDeps([{ ok: true }]);
    const now = 10 * HOUR;
    deps.db
      .insert(incident)
      .values({
        id: "w1",
        pageId: "p1",
        kind: "maintenance",
        title: "Upgrade",
        status: "scheduled",
        impact: "none",
        startedAt: now - 2 * HOUR,
        endsAt: now - 60_000,
        remindedAt: now - 3 * HOUR,
        createdAt: new Date(now - 5 * HOUR),
        updatedAt: new Date(now - 5 * HOUR),
      })
      .run();
    tendMaintenance(deps, now);
    const rows = allIncidents(deps.db, "p1");
    expect(rows[0].resolvedAt).toBe(now - 60_000);
    expect(rows[0].status).toBe("completed");
    expect(rows[0].updates[0].body).toBe("Maintenance completed.");
    expect(deps.notifySpy).toHaveBeenCalledTimes(1);
    tendMaintenance(deps, now + 60_000);
    expect(deps.notifySpy).toHaveBeenCalledTimes(1);
  });
});

describe("spread", () => {
  it("spaces a tick's jobs evenly over the window, in a fixed order", () => {
    const jobs = ["m3", "m1", "m2"].map((id) => ({ ...JOB, id }));
    expect([...spreadSlots(jobs, 30_000)]).toEqual([
      ["m1", 0],
      ["m2", 10_000],
      ["m3", 20_000],
    ]);
    expect([...spreadSlots(jobs, 0).values()]).toEqual([0, 0, 0]);
    expect(spreadSlots([], 30_000).size).toBe(0);
  });

  it("starts each check at its slot", async () => {
    const deps = makeDeps([{ ok: true }]);
    deps.now = Date.now;
    deps.spreadMs = 300;
    deps.jobList.splice(
      0,
      1,
      ...["m1", "m2", "m3"].map((id) => ({ ...JOB, id })),
    );
    const started: number[] = [];
    deps.check = vi.fn().mockImplementation(() => {
      started.push(Date.now());
      return Promise.resolve(outcomeOf({ ok: true }));
    });
    const began = Date.now();
    const result = await tick(deps);
    expect(result).toMatchObject({ jobs: 3, skipped: 0 });
    expect(started).toHaveLength(3);
    // None starts before its slot (0, 100 and 200 ms in). A busy machine
    // only makes them later, so this holds however loaded the runner is.
    started.forEach((at, i) =>
      expect(at - began).toBeGreaterThanOrEqual(i * 100 - 2),
    );
  });

  it("starts every job at its slot, holding no place while it waits", async () => {
    const deps = makeDeps([{ ok: true }]);
    deps.now = Date.now;
    deps.spreadMs = 1000;
    const ids = Array.from({ length: 600 }, (_, i) => `n${i}`);
    for (const id of ids)
      deps.db
        .insert(monitor)
        .values({
          id,
          pageId: "p1",
          name: id,
          url: `https://example.com/${id}`,
        })
        .run();
    deps.jobList.splice(
      0,
      1,
      ...ids.map((id) => ({
        ...JOB,
        id,
        spec: { ...JOB.spec, url: `https://example.com/${id}` },
      })),
    );
    // Jobs listed in the reverse of their places: the old pool took them
    // in list order and held a worker while each waited for its place.
    deps.jobList.reverse();
    const slots = spreadSlots(deps.jobList, 1000);
    const late: number[] = [];
    let running = 0;
    let peak = 0;
    const began = Date.now();
    deps.check = vi.fn().mockImplementation(async (spec: { url: string }) => {
      const id = spec.url.slice(spec.url.lastIndexOf("/") + 1);
      late.push(Date.now() - began - (slots.get(id) ?? 0));
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 100));
      running--;
      return outcomeOf({ ok: true });
    });
    const result = await tick(deps);
    expect(result).toMatchObject({ jobs: 600, skipped: 0 });
    expect(late).toHaveLength(600);
    // At most CONCURRENT_JOBS run at once, and none waited for a job that
    // had not reached its place yet.
    expect(peak).toBeLessThanOrEqual(CONCURRENT_JOBS);
    expect(Math.max(...late)).toBeLessThan(300);
    expect(
      deps.sqlite.prepare(`SELECT COUNT(*) FROM check_result`).pluck().get(),
    ).toBe(600);
  });

  it("runs no more than CONCURRENT_JOBS at once, the rest as places free", async () => {
    const deps = makeDeps([{ ok: true }]);
    deps.now = Date.now;
    deps.spreadMs = 0;
    const ids = Array.from(
      { length: CONCURRENT_JOBS + 100 },
      (_, i) => `c${i}`,
    );
    for (const id of ids)
      deps.db
        .insert(monitor)
        .values({
          id,
          pageId: "p1",
          name: id,
          url: `https://example.com/${id}`,
        })
        .run();
    deps.jobList.splice(0, 1, ...ids.map((id) => ({ ...JOB, id })));
    let running = 0;
    let peak = 0;
    deps.check = vi.fn().mockImplementation(async () => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 30));
      running--;
      return outcomeOf({ ok: true });
    });
    const result = await tick(deps);
    expect(result).toMatchObject({ jobs: CONCURRENT_JOBS + 100 });
    expect(peak).toBe(CONCURRENT_JOBS);
  });

  it("waits for a job's previous run at its slot rather than running it twice", async () => {
    const deps = makeDeps([{ ok: true }]);
    let release!: () => void;
    deps.check = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<CheckOutcome>((resolve) => {
            release = () => resolve(outcomeOf({ ok: true }));
          }),
      )
      .mockImplementation(() => Promise.resolve(outcomeOf({ ok: true })));
    const first = tick(deps);
    await new Promise((r) => setTimeout(r, 10));
    const second = tick(deps);
    await new Promise((r) => setTimeout(r, 10));
    // The second run waits for the first to end.
    expect(deps.check).toHaveBeenCalledTimes(1);
    release();
    await expect(first).resolves.toMatchObject({ jobs: 1, skipped: 0 });
    await expect(second).resolves.toMatchObject({ jobs: 1, skipped: 0 });
    expect(deps.check).toHaveBeenCalledTimes(2);
    expect(
      deps.sqlite.prepare(`SELECT COUNT(*) AS n FROM check_result`).get(),
    ).toEqual({ n: 2 });
  });
});

describe("locations", () => {
  const places = {
    home: () => "madrid",
    turns: () => ["berlin", "iad", "sin"],
    spares: () => ["lisbon"],
  };

  it("groups the places by region, this box's first, with this box first in it", () => {
    expect(jobRegions(JOB, places)).toEqual([
      { region: "europe", places: [null, "berlin"] },
      { region: "north-america", places: ["iad"] },
      { region: "asia", places: ["sin"] },
    ]);
    // With no probers it is this box's region alone.
    expect(jobRegions(JOB, { home: places.home })).toEqual([
      { region: "europe", places: [null] },
    ]);
  });

  it("lets a spare stand in where a region is short, and leaves out a place set aside", () => {
    const short = { ...places, turns: () => ["iad"] };
    expect(jobRegions(JOB, short)[0]).toEqual({
      region: "europe",
      places: [null, "lisbon"],
    });
    expect(jobRegions(JOB, places, new Set(["iad"]))).toEqual([
      { region: "europe", places: [null, "berlin"] },
      { region: "asia", places: ["sin"] },
    ]);
  });

  it("gives a spare a region of its own where no prober takes turns", () => {
    const far = { ...places, spares: () => ["gru"] };
    expect(jobRegions(JOB, far).map((r) => r.region)).toEqual([
      "europe",
      "north-america",
      "south-america",
      "asia",
    ]);
  });

  it("puts a prober with a region of its own name in that region", () => {
    const office = registerRegion("Office") ?? "office";
    registerPlace({ code: "office-1", label: "Office", region: office });
    const own = { ...places, turns: () => ["office-1", "berlin"] };
    expect(jobRegions(JOB, own)).toEqual([
      { region: "europe", places: [null, "berlin"] },
      { region: "office", places: ["office-1"] },
    ]);
  });

  it("checks a pinned monitor from its region's probers alone, or not at all while they are away", async () => {
    const two = { ...places, turns: () => ["berlin", "iad", "yyz"] };
    expect(jobRegions({ ...JOB, pinnedRegion: "north-america" }, two)).toEqual([
      { region: "north-america", places: ["iad", "yyz"] },
    ]);
    // A place set aside is left out; with none left, it is not checked.
    expect(
      jobRegions(
        { ...JOB, pinnedRegion: "north-america" },
        { ...places, turns: () => ["iad"] },
        new Set(["iad"]),
      ),
    ).toEqual([]);
    const deps = makeDeps([{ ok: true }]);
    deps.jobList[0] = { ...JOB, pinnedRegion: "asia" };
    deps.turns = () => ["berlin"];
    await tick(deps);
    expect(deps.check).not.toHaveBeenCalled();
    expect(latestCheck(deps.sqlite, "m1")).toBeUndefined();
    // Its prober does not answer: nothing is recorded, not a check from
    // this box.
    deps.turns = () => ["berlin", "sin"];
    deps.confirm = vi.fn().mockResolvedValue(null);
    deps.clock.time += 60_000;
    await tick(deps);
    expect(vi.mocked(deps.confirm).mock.calls[0].slice(2)).toEqual([
      null,
      ["sin"],
    ]);
    expect(deps.check).not.toHaveBeenCalled();
    expect(latestCheck(deps.sqlite, "m1")).toBeUndefined();
  });

  it("checks a monitor pinned to this box's region from here", async () => {
    const deps = makeDeps([{ ok: true }]);
    deps.jobList[0] = { ...JOB, pinnedRegion: "europe" };
    deps.turns = () => ["iad"];
    await tick(deps);
    expect(deps.check).toHaveBeenCalledWith(expect.anything(), null);
    expect(latestCheck(deps.sqlite, "m1")).toBeDefined();
  });

  it("gives each region a turn, one per run, and each of its places in turn", () => {
    const regions = jobRegions(JOB, places);
    const turns = [0, 1, 2, 3, 4, 5].map((run) => turnOf(JOB, regions, run));
    const byRegion = (region: string) =>
      turns.filter((t) => t.region.region === region).map((t) => t.place);
    expect(byRegion("north-america")).toEqual(["iad", "iad"]);
    expect(byRegion("asia")).toEqual(["sin", "sin"]);
    expect(new Set(byRegion("europe"))).toEqual(new Set([null, "berlin"]));
  });

  it("moves a job's turn on by its runs, wherever the spread starts it", async () => {
    const deps = makeDeps([{ ok: true }]);
    deps.turns = () => ["berlin", "lisbon"];
    const seen: Array<string | null> = [];
    deps.check = vi.fn().mockImplementation((_spec, at: string | null) => {
      seen.push(at);
      return Promise.resolve({ ...outcomeOf({ ok: true }), location: at });
    });
    // Ticks that start late, early and in the same clock minute as the
    // last, two of the home place's cycles of six.
    let start = 58_000;
    for (let i = 0; i < 12; i++) {
      deps.clock.time = start;
      await tick(deps);
      start += i % 3 === 0 ? 65_000 : i % 3 === 1 ? 2_000 : 54_000;
    }
    // This box is the home place, on five turns in six; the others take
    // the sixth in turn.
    const home = seen.map((at) => at === null);
    expect(home.slice(6)).toEqual(home.slice(0, 6));
    expect(home.filter(Boolean)).toHaveLength(10);
    expect(new Set(seen.filter((at) => at !== null))).toEqual(
      new Set(["berlin", "lisbon"]),
    );
  });

  it("carries on with the turns after a restart instead of starting over", async () => {
    const deps = makeDeps([{ ok: true }]);
    deps.turns = () => ["berlin", "lisbon"];
    const seen: Array<string | null> = [];
    deps.check = vi.fn().mockImplementation((_spec, at: string | null) => {
      seen.push(at);
      return Promise.resolve({ ...outcomeOf({ ok: true }), location: at });
    });
    // A restart before every tick: each starts with no memory of the last.
    for (let minute = 10; minute < 22; minute++) {
      deps.memory = undefined;
      deps.clock.time = minute * 60_000;
      await tick(deps);
    }
    expect(new Set(seen).size).toBe(3);
  });

  it("hands the check to the location whose turn it is and files the row under it", async () => {
    const deps = makeDeps([{ ok: true, latencyMs: 40 }]);
    deps.turns = () => ["berlin"];
    deps.check = vi.fn().mockImplementation((_spec, at: string | null) =>
      Promise.resolve({
        ...outcomeOf({ ok: true, latencyMs: 40 }),
        location: at ?? "madrid",
      }),
    );
    // Six ticks a minute apart: five at home, one away.
    for (let minute = 0; minute < 6; minute++) {
      deps.clock.time = minute * 60_000;
      await tick(deps);
    }
    const rows = deps.sqlite
      .prepare(`SELECT location FROM check_result ORDER BY ts`)
      .all() as Array<{ location: string }>;
    expect(rows.filter((r) => r.location === "berlin")).toHaveLength(1);
    expect(rows.filter((r) => r.location === "madrid")).toHaveLength(5);
    const hours = deps.sqlite
      .prepare(
        `SELECT location, up, latency_sum AS latencySum FROM check_location_hour ORDER BY location`,
      )
      .all();
    expect(hours).toEqual([
      { location: "berlin", up: 1, latencySum: 40 },
      { location: "madrid", up: 5, latencySum: 200 },
    ]);
  });

  it("counts only the home place's readings toward response time", async () => {
    const deps = makeDeps([{ ok: true, latencyMs: 40 }]);
    deps.check = vi.fn().mockImplementation((_spec, at: string | null) =>
      Promise.resolve({
        ...outcomeOf({ ok: true, latencyMs: 40 }),
        location: at ?? "madrid",
      }),
    );
    for (let minute = 0; minute < 6; minute++) {
      deps.clock.time = minute * 60_000;
      await tick(deps);
    }
    const counted = deps.sqlite
      .prepare(
        `SELECT location, SUM(latency_counted) AS counted, COUNT(*) AS n
         FROM check_result GROUP BY location ORDER BY location`,
      )
      .all();
    expect(counted).toEqual([
      { location: "berlin", counted: 0, n: 1 },
      { location: "madrid", counted: 5, n: 5 },
    ]);
  });

  it("runs every turn from the place the owner named", async () => {
    const deps = makeDeps([{ ok: true }]);
    deps.jobList[0] = { ...JOB, homePlaces: ["berlin"] };
    const seen: Array<string | null> = [];
    deps.check = vi.fn().mockImplementation((_spec, at: string | null) => {
      seen.push(at);
      return Promise.resolve({ ...outcomeOf({ ok: true }), location: at });
    });
    for (let minute = 0; minute < 6; minute++) {
      deps.clock.time = minute * 60_000;
      await tick(deps);
    }
    expect(seen).toEqual(new Array(6).fill("berlin"));
  });

  it("asks the home place first about a slow reading from another place", async () => {
    const deps = makeDeps([{ ok: true }]);
    deps.jobList[0] = { ...JOB, slowThresholdMs: 200 };
    // Berlin reads it slowly, this box (the home) fast.
    deps.check = vi.fn().mockImplementation((_spec, at: string | null) =>
      Promise.resolve({
        ...outcomeOf({ ok: true, latencyMs: at === null ? 100 : 300 }),
        location: at ?? "madrid",
      }),
    );
    for (let minute = 0; minute < 6; minute++) {
      deps.clock.time = minute * 60_000;
      await tick(deps);
    }
    // Six turns, and the second look at Berlin's slow one taken here.
    expect(deps.check).toHaveBeenCalledTimes(7);
    expect(deps.confirm).not.toHaveBeenCalled();
    expect(getState(deps.sqlite, "m1")?.status).toBe("up");
  });

  it("moves the home to a place whose turns and second looks read faster three times in a row", async () => {
    const deps = makeDeps([{ ok: true }]);
    deps.jobList[0] = { ...JOB, slowThresholdMs: 200 };
    const at = (place: string | null) => ({
      ...outcomeOf({
        ok: true,
        latencyMs: place === "berlin" ? 100 : 300,
      }),
      location: place ?? "madrid",
    });
    deps.check = vi
      .fn()
      .mockImplementation((_spec, place: string | null) =>
        Promise.resolve(at(place)),
      );
    // Every slow reading here gets a second look in Berlin.
    deps.confirm = vi
      .fn()
      .mockImplementation((_spec, _now, _ranBy, among: string[] | null) =>
        Promise.resolve(at(among?.[0] ?? "berlin")),
      );
    for (let minute = 0; minute < 8; minute++) {
      deps.clock.time = minute * 60_000;
      await tick(deps);
    }
    expect(getHomePlaces(deps.sqlite, "m1").get("europe")?.place).toBe(
      "berlin",
    );
    const seen: Array<string | null> = [];
    vi.mocked(deps.check).mockImplementation((_spec, place) => {
      seen.push(place ?? null);
      return Promise.resolve(at(place ?? null));
    });
    for (let minute = 8; minute < 14; minute++) {
      deps.clock.time = minute * 60_000;
      await tick(deps);
    }
    expect(seen.filter((p) => p === "berlin")).toHaveLength(5);
  });

  it("does not ask the location that ran the check for the second opinion", async () => {
    const deps = makeDeps([{ ok: false }], [{ ok: false }]);
    deps.check = vi
      .fn()
      .mockResolvedValue({ ...outcomeOf({ ok: false }), location: "madrid" });
    deps.confirm = vi.fn().mockResolvedValue({
      ...outcomeOf({ ok: false }),
      location: "berlin",
    });
    await tick(deps);
    expect(vi.mocked(deps.confirm).mock.calls[0][2]).toBe("madrid");
    expect(latestCheck(deps.sqlite, "m1")).toMatchObject({
      location: "madrid",
      remoteLocation: "berlin",
    });
  });

  it("files a reading the second location supplied under that location", () => {
    const { row } = reconcile(
      JOB,
      { ...outcomeOf({ ok: false }), location: "madrid" },
      { ...outcomeOf({ ok: true, latencyMs: 70 }), location: "berlin" },
      5000,
    );
    expect(row).toMatchObject({
      ok: 1,
      latencyMs: 70,
      location: "madrid",
      remoteLocation: "berlin",
    });
  });
});

describe("regions", () => {
  /** Deps whose places answer as `sees` says: each place up or down. */
  function regionDeps(sees: Record<string, boolean>) {
    const deps = makeDeps([{ ok: true }]);
    deps.home = () => "madrid";
    deps.turns = () => ["berlin", "iad"];
    const read = (place: string) => ({
      ...outcomeOf({ ok: sees[place] ?? true, latencyMs: 40 }),
      location: place,
    });
    deps.check = vi
      .fn()
      .mockImplementation((_spec, at: string | null) =>
        Promise.resolve(read(at ?? "madrid")),
      );
    deps.confirm = vi
      .fn()
      .mockImplementation(
        (_spec, _now, ranBy: string | null, among: string[] | null) => {
          const place =
            (among ?? []).find((p) => p !== ranBy) ?? (among ?? [])[0];
          return Promise.resolve(place ? read(place) : null);
        },
      );
    return deps;
  }

  async function minutes(deps: ReturnType<typeof regionDeps>, n: number) {
    for (let i = 0; i < n; i++) {
      deps.clock.time += 60_000;
      await tick(deps);
    }
    await new Promise((r) => setTimeout(r, 0));
  }

  const alerts = (deps: ReturnType<typeof regionDeps>) =>
    deps.alertSpy.mock.calls.map((c) => c[1]);

  it("writes no row and changes nothing while none of the counted regions can check", async () => {
    const deps = regionDeps({ madrid: false, berlin: false });
    deps.jobList[0] = { ...JOB, uptimeRegions: ["north-america"] };
    // Ashburn is away: only Europe answers, and Europe does not count.
    deps.turns = () => ["berlin"];
    await minutes(deps, 4);
    expect(latestCheck(deps.sqlite, "m1")).toBeUndefined();
    expect(getState(deps.sqlite, "m1")).toBeUndefined();
    expect(alerts(deps)).toEqual([]);
    // Europe's own verdicts are kept for its lane.
    expect(
      deps.sqlite
        .prepare(
          `SELECT COUNT(*) AS n FROM check_region WHERE region = 'europe'`,
        )
        .get(),
    ).toEqual({ n: 4 });
  });

  it("does not check every region every run for a region that does not count", async () => {
    const deps = regionDeps({ iad: false });
    deps.jobList[0] = { ...JOB, uptimeRegions: ["europe"] };
    await minutes(deps, 6);
    // Ashburn fails on its own turns only; Europe's turns ask nobody else.
    expect(
      deps.sqlite
        .prepare(
          `SELECT COUNT(*) AS n FROM check_region WHERE region = 'north-america'`,
        )
        .get(),
    ).toEqual({ n: 3 });
    expect(getState(deps.sqlite, "m1")?.status).toBe("up");
  });

  it("goes down from the one region that fails, and says the others get through", async () => {
    const sees = { iad: false };
    const deps = regionDeps(sees);
    await minutes(deps, 4);
    expect(getState(deps.sqlite, "m1")).toMatchObject({
      status: "down",
      scope: ["north-america"],
    });
    const [down] = alerts(deps);
    expect(down).toMatchObject({
      kind: "went-down",
      regions: ["North America"],
      everywhere: false,
      regionsUp: ["Europe"],
      seenFrom: ["Ashburn, USA"],
    });
    const [open] = allIncidents(deps.db, "p1");
    expect(open.title).toBe("Main site is down from North America");
    // Every region checks every run while one is down: Europe has its own rows.
    const europe = deps.sqlite
      .prepare(`SELECT COUNT(*) FROM check_region WHERE region = 'europe'`)
      .pluck()
      .get() as number;
    expect(europe).toBeGreaterThan(0);
  });

  it("dates each region's outage from its own first failed run", async () => {
    const sees: Record<string, boolean> = { iad: false };
    const deps = regionDeps(sees);
    /** A region's failed runs, oldest first, from both tables. */
    const failed = (region: string, places: string[]) =>
      deps.sqlite
        .prepare(
          `SELECT ts FROM check_region WHERE region = ? AND ok = 0
           UNION SELECT ts FROM check_result
             WHERE ok = 0 AND location IN (${places.map(() => "?").join(", ")})
           ORDER BY ts`,
        )
        .pluck()
        .all(region, ...places) as number[];
    const since = (region: string) =>
      getRegionStates(deps.sqlite, "m1").get(region)?.since;
    await minutes(deps, 4);
    const ashburn = failed("north-america", ["iad"]);
    expect(ashburn.length).toBeGreaterThan(1);
    expect(since("north-america")).toBe(ashburn[0]);
    // Europe follows later, dated from its own first failure, not Ashburn's.
    sees.madrid = false;
    sees.berlin = false;
    await minutes(deps, 2);
    const europe = failed("europe", ["madrid", "berlin", ""]);
    expect(europe.length).toBeGreaterThan(1);
    expect(europe[0]).toBeGreaterThan(ashburn[0]);
    expect(since("europe")).toBe(europe[0]);
    expect(since("north-america")).toBe(ashburn[0]);
    // Every failed run of both outages is marked as one, the first included.
    const unmarked = deps.sqlite
      .prepare(
        `SELECT (SELECT COUNT(*) FROM check_region WHERE ok = 0 AND outage IS NOT 1)
              + (SELECT COUNT(*) FROM check_result WHERE ok = 0 AND maintenance = 0 AND outage IS NOT 1)`,
      )
      .pluck()
      .get();
    expect(unmarked).toBe(0);
  });

  it("says when it spreads to every region, then recovers everywhere at once", async () => {
    const sees: Record<string, boolean> = { iad: false };
    const deps = regionDeps(sees);
    await minutes(deps, 4);
    sees.madrid = false;
    sees.berlin = false;
    await minutes(deps, 2);
    expect(getState(deps.sqlite, "m1")).toMatchObject({
      status: "down",
      scope: null,
    });
    expect(alerts(deps).map((a) => a.kind)).toEqual([
      "went-down",
      "down-changed",
    ]);
    expect(alerts(deps)[1]).toMatchObject({ everywhere: true });
    const [open] = allIncidents(deps.db, "p1");
    expect(open.title).toBe("Main site is down");
    expect(open.updates[0].body).toBe(
      "Main site is failing from every region now.",
    );
    sees.madrid = true;
    sees.berlin = true;
    sees.iad = true;
    await minutes(deps, 1);
    expect(alerts(deps).map((a) => a.kind)).toEqual([
      "went-down",
      "down-changed",
      "recovered",
    ]);
    expect(allIncidents(deps.db, "p1")[0].resolvedAt).not.toBeNull();
  });

  it("stays up while a region the page leaves out is down, and still keeps its state", async () => {
    const deps = regionDeps({ iad: false });
    deps.jobList[0] = { ...JOB, uptimeRegions: ["europe"] };
    await minutes(deps, 4);
    expect(getState(deps.sqlite, "m1")?.status).toBe("up");
    expect(alerts(deps)).toEqual([]);
    const failed = deps.sqlite
      .prepare(`SELECT COUNT(*) FROM check_result WHERE ok = 0`)
      .pluck()
      .get();
    expect(failed).toBe(0);
    const regions = deps.sqlite
      .prepare(
        `SELECT region, status FROM monitor_region_state ORDER BY region`,
      )
      .all();
    expect(regions).toEqual([
      { region: "europe", status: "up" },
      { region: "north-america", status: "down" },
    ]);
  });

  it("does not call a single failed run in one region an outage", async () => {
    const sees: Record<string, boolean> = { iad: false };
    const deps = regionDeps(sees);
    // One run of North America failing, then it is fine again.
    for (let i = 0; i < 4 && alerts(deps).length === 0; i++) {
      await minutes(deps, 1);
      const fails = deps.sqlite
        .prepare(`SELECT COUNT(*) FROM check_result WHERE ok = 0`)
        .pluck()
        .get() as number;
      if (fails > 0) break;
    }
    sees.iad = true;
    await minutes(deps, 2);
    expect(alerts(deps)).toEqual([]);
    expect(getState(deps.sqlite, "m1")?.status).toBe("up");
    // Its lane shades it rather than calling it down.
    const marked = deps.sqlite
      .prepare(
        `SELECT (SELECT COUNT(*) FROM check_region WHERE outage = 1)
              + (SELECT COUNT(*) FROM check_result WHERE outage = 1)`,
      )
      .pluck()
      .get();
    expect(marked).toBe(0);
  });

  it("keeps a region down while its place restarts, and forgets it once it is gone for good", async () => {
    const deps = regionDeps({ iad: false });
    await minutes(deps, 4);
    expect(getState(deps.sqlite, "m1")?.status).toBe("down");
    // Ashburn stops polling: a restart for a deploy changes nothing.
    deps.turns = () => ["berlin"];
    await minutes(deps, 2);
    expect(alerts(deps).map((a) => a.kind)).toEqual(["went-down"]);
    expect(getState(deps.sqlite, "m1")?.status).toBe("down");
    // Gone for longer than REGION_FORGET_MS: nobody knows, so it is not down.
    await minutes(deps, 31);
    expect(alerts(deps).map((a) => a.kind)).toEqual(["went-down", "recovered"]);
  });

  it("carries a monitor that was down before regions without alerting again", async () => {
    const deps = regionDeps({ madrid: false, berlin: false, iad: false });
    setState(deps.sqlite, {
      monitorId: "m1",
      status: "down",
      consecutiveFails: 5,
      consecutiveSlow: 0,
      since: 500,
    });
    await minutes(deps, 1);
    expect(alerts(deps)).toEqual([]);
    expect(getState(deps.sqlite, "m1")).toMatchObject({
      status: "down",
      since: 500,
    });
  });

  it("holds one region down for the page's minutes before calling the monitor down", async () => {
    const deps = regionDeps({ iad: false });
    deps.jobList[0] = { ...JOB, regionHoldMinutes: 5 };
    await minutes(deps, 4);
    // The lane is red, the monitor is not down yet, and nobody is told.
    expect(
      getRegionStates(deps.sqlite, "m1").get("north-america")?.status,
    ).toBe("down");
    expect(getState(deps.sqlite, "m1")?.status).not.toBe("down");
    expect(alerts(deps)).toEqual([]);
    expect(allIncidents(deps.db, "p1")).toEqual([]);
    await minutes(deps, 4);
    expect(getState(deps.sqlite, "m1")).toMatchObject({
      status: "down",
      scope: ["north-america"],
    });
    expect(alerts(deps).map((a) => a.kind)).toEqual(["went-down"]);
    // The incident is dated from the region's first failure, not the hold's end.
    const [open] = allIncidents(deps.db, "p1");
    const since = getRegionStates(deps.sqlite, "m1").get(
      "north-america",
    )?.since;
    expect(open.startedAt).toBe(since);
  });

  it("says nothing of one region's dip shorter than the hold, and still counts it", async () => {
    const sees: Record<string, boolean> = { iad: false };
    const deps = regionDeps(sees);
    deps.jobList[0] = { ...JOB, regionHoldMinutes: 5 };
    await minutes(deps, 4);
    sees.iad = true;
    await minutes(deps, 3);
    expect(alerts(deps)).toEqual([]);
    expect(allIncidents(deps.db, "p1")).toEqual([]);
    const failed = deps.sqlite
      .prepare(`SELECT COUNT(*) FROM check_result WHERE ok = 0`)
      .pluck()
      .get() as number;
    expect(failed).toBeGreaterThan(0);
  });

  it("does not hold an outage in every region", async () => {
    const deps = regionDeps({ iad: false, madrid: false, berlin: false });
    deps.jobList[0] = { ...JOB, regionHoldMinutes: 5 };
    await minutes(deps, 3);
    expect(getState(deps.sqlite, "m1")?.status).toBe("down");
    expect(alerts(deps).map((a) => a.kind)).toEqual(["went-down"]);
  });

  it("reopens the incident of a quick recovery, and closes it once up for a while", async () => {
    const sees: Record<string, boolean> = { iad: false };
    const deps = regionDeps(sees);
    const kinds = () => alerts(deps).map((a) => a.kind);
    await minutes(deps, 4);
    sees.iad = true;
    await minutes(deps, 2);
    expect(kinds()).toEqual(["went-down", "recovered"]);
    expect(allIncidents(deps.db, "p1")[0].resolvedAt).not.toBeNull();
    // Down again soon after: the same incident, and the people told it
    // was over are told it is not.
    sees.iad = false;
    await minutes(deps, 4);
    expect(kinds()).toEqual(["went-down", "recovered", "went-down"]);
    let list = allIncidents(deps.db, "p1");
    expect(list).toHaveLength(1);
    expect(list[0].resolvedAt).toBeNull();
    expect(list[0].updates[0].body).toBe(
      "Main site is failing again from North America.",
    );
    // Back, and down again within the wait: nobody is told either time.
    sees.iad = true;
    await minutes(deps, 2);
    list = allIncidents(deps.db, "p1");
    expect(list[0].status).toBe("monitoring");
    expect(list[0].resolvedAt).toBeNull();
    sees.iad = false;
    await minutes(deps, 4);
    expect(kinds()).toEqual(["went-down", "recovered", "went-down"]);
    // Up for the whole wait: it closes and the recovery goes once.
    sees.iad = true;
    await minutes(deps, 12);
    expect(kinds()).toEqual([
      "went-down",
      "recovered",
      "went-down",
      "recovered",
    ]);
    list = allIncidents(deps.db, "p1");
    expect(list).toHaveLength(1);
    expect(list[0].resolvedAt).not.toBeNull();
    expect(list[0].updates[0].body).toMatch(
      /^Recovered after failing on and off for \d+ min, and up for \d+ min since\. Resolved automatically\.$/,
    );
  });

  it("sends a held recovery when the owner resolves the reopened incident meanwhile", async () => {
    const sees: Record<string, boolean> = { iad: false };
    const deps = regionDeps(sees);
    const kinds = () => alerts(deps).map((a) => a.kind);
    await minutes(deps, 4);
    sees.iad = true;
    await minutes(deps, 2);
    sees.iad = false;
    await minutes(deps, 4);
    sees.iad = true;
    await minutes(deps, 2);
    expect(kinds()).toEqual(["went-down", "recovered", "went-down"]);
    // The owner resolves it by hand, which makes it theirs.
    const [own] = allIncidents(deps.db, "p1");
    const resolvedAt = deps.clock.time;
    deps.db
      .update(incident)
      .set({ auto: false, resolvedAt, status: "resolved" })
      .where(eq(incident.id, own.id))
      .run();
    await minutes(deps, 12);
    expect(kinds()).toEqual([
      "went-down",
      "recovered",
      "went-down",
      "recovered",
    ]);
    expect(allIncidents(deps.db, "p1")[0].resolvedAt).toBe(resolvedAt);
    await minutes(deps, 12);
    expect(kinds()).toHaveLength(4);
  });

  it("holds a reopened incident's recovery while a region is failing, even if not down yet", async () => {
    const sees: Record<string, boolean> = { iad: false };
    const deps = regionDeps(sees);
    deps.jobList[0] = { ...JOB, regionHoldMinutes: 5 };
    const kinds = () => alerts(deps).map((a) => a.kind);
    await minutes(deps, 8);
    sees.iad = true;
    await minutes(deps, 2);
    sees.iad = false;
    await minutes(deps, 8);
    sees.iad = true;
    await minutes(deps, 7);
    expect(kinds()).toEqual(["went-down", "recovered", "went-down"]);
    // Failing again across the end of the wait, shorter than the hold.
    sees.iad = false;
    await minutes(deps, 4);
    expect(kinds()).toEqual(["went-down", "recovered", "went-down"]);
    expect(allIncidents(deps.db, "p1")[0].resolvedAt).toBeNull();
    sees.iad = true;
    await minutes(deps, 12);
    expect(kinds()).toEqual([
      "went-down",
      "recovered",
      "went-down",
      "recovered",
    ]);
  });

  it("opens a new incident for an outage long after the last one closed", async () => {
    const sees: Record<string, boolean> = { iad: false };
    const deps = regionDeps(sees);
    await minutes(deps, 4);
    sees.iad = true;
    await minutes(deps, 35);
    sees.iad = false;
    await minutes(deps, 4);
    expect(allIncidents(deps.db, "p1")).toHaveLength(2);
    expect(alerts(deps).map((a) => a.kind)).toEqual([
      "went-down",
      "recovered",
      "went-down",
    ]);
  });
});

describe("response time locations", () => {
  type Reading = { ok: boolean; latencyMs: number; location: string };
  const at = (r: Reading) => ({ ...outcomeOf(r), location: r.location });
  const counted = {
    ...JOB,
    slowThresholdMs: 500,
    latencyLocations: ["madrid", "berlin"],
  };

  /** Deps whose checks read `readings` in turn, with no second location online. */
  function readingDeps(readings: Reading[]) {
    const deps = makeDeps([{ ok: true }]);
    deps.jobList[0] = counted;
    let i = 0;
    deps.check = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(at(readings[Math.min(i++, readings.length - 1)])),
      );
    return deps;
  }

  it("takes the page's choice, or the monitor's own", () => {
    const { db } = testDb();
    expect(loadJobs(db)[0].latencyLocations).toBeNull();
    db.update(statusPage)
      .set({ latencyLocations: ["madrid"] })
      .where(eq(statusPage.id, "p1"))
      .run();
    expect(loadJobs(db)[0].latencyLocations).toEqual(["madrid"]);
    db.update(monitor)
      .set({ latencyLocations: ["iad"] })
      .where(eq(monitor.id, "m1"))
      .run();
    expect(loadJobs(db)[0].latencyLocations).toEqual(["iad"]);
  });

  it("asks nothing about a slow reading from a location that does not count", async () => {
    const deps = readingDeps([{ ok: true, latencyMs: 900, location: "iad" }]);
    await tick(deps);
    expect(deps.confirm).not.toHaveBeenCalled();
    expect(
      deps.sqlite
        .prepare(`SELECT latency_counted AS c FROM check_result`)
        .get(),
    ).toEqual({ c: 0 });
    expect(
      deps.sqlite
        .prepare(
          `SELECT slow, latency_sum AS sum, latency_n AS n FROM check_hour`,
        )
        .get(),
    ).toEqual({ slow: 0, sum: 0, n: 0 });
    // Its own line still gets the reading.
    expect(
      deps.sqlite
        .prepare(`SELECT location, latency_sum AS sum FROM check_location_hour`)
        .get(),
    ).toEqual({ location: "iad", sum: 900 });
  });

  it("asks only the counted places of its region about a slow reading", async () => {
    const deps = readingDeps([
      { ok: true, latencyMs: 900, location: "madrid" },
    ]);
    deps.turns = () => ["berlin", "iad"];
    await tick(deps);
    expect(vi.mocked(deps.confirm).mock.calls).toHaveLength(1);
    expect(vi.mocked(deps.confirm).mock.calls[0].slice(2)).toEqual([
      "madrid",
      ["berlin"],
    ]);
  });

  it("has a place alone in its region look again itself, and ask whether it reaches anything when that fails too", async () => {
    const deps = readingDeps([
      { ok: false, latencyMs: 0, location: "iad" },
      { ok: true, latencyMs: 40, location: "madrid" },
    ]);
    deps.turns = () => ["berlin", "iad"];
    deps.canary = vi.fn().mockResolvedValue(true);
    deps.confirm = vi
      .fn()
      .mockImplementation((_spec, _now, _ranBy, among?: string[] | null) =>
        Promise.resolve(
          at(
            among?.includes("iad")
              ? { ok: false, latencyMs: 0, location: "iad" }
              : { ok: true, latencyMs: 60, location: "berlin" },
          ),
        ),
      );
    await tick(deps);
    // Ashburn is the only place in North America, so it looked again
    // itself, and failed again.
    expect(
      vi.mocked(deps.confirm).mock.calls.map((c) => c.slice(2)),
    ).toContainEqual([null, ["iad"]]);
    expect(deps.canary).toHaveBeenCalledWith("iad");
    // It reaches the internet, so its failure is the site's: the run
    // failed in North America, and that is the row uptime counts.
    expect(latestCheck(deps.sqlite, "m1")).toMatchObject({
      ok: 0,
      location: "iad",
      remoteOk: 0,
      remoteLocation: "iad",
    });
    const europe = deps.sqlite
      .prepare(`SELECT region, ok FROM check_region`)
      .all();
    expect(europe).toEqual([{ region: "europe", ok: 1 }]);
  });

  it("records a check as passed when a place alone in its region gets through on its second look", async () => {
    const deps = readingDeps([
      { ok: false, latencyMs: 10_000, location: "iad" },
      { ok: true, latencyMs: 40, location: "madrid" },
    ]);
    deps.turns = () => ["iad"];
    deps.canary = vi.fn().mockResolvedValue(true);
    deps.confirm = vi
      .fn()
      .mockResolvedValue(at({ ok: true, latencyMs: 300, location: "iad" }));
    await tick(deps);
    // A stall of a few seconds on its own path is not the site's.
    expect(deps.canary).not.toHaveBeenCalled();
    expect(latestCheck(deps.sqlite, "m1")).toMatchObject({
      ok: 1,
      location: "iad",
      remoteOk: 1,
      remoteLocation: "iad",
    });
    expect(getState(deps.sqlite, "m1")?.consecutiveFails ?? 0).toBe(0);
  });

  it("asks the region's second place instead, once there is one", async () => {
    const deps = readingDeps([
      { ok: false, latencyMs: 0, location: "iad" },
      { ok: true, latencyMs: 40, location: "madrid" },
    ]);
    // Toronto is online in North America beside Ashburn.
    deps.turns = () => ["berlin", "iad", "yyz"];
    deps.canary = vi.fn().mockResolvedValue(true);
    deps.confirm = vi
      .fn()
      .mockImplementation((_spec, _now, _ranBy, among?: string[] | null) =>
        Promise.resolve(
          at({
            ok: true,
            latencyMs: 80,
            location: among?.[0] ?? "berlin",
          }),
        ),
      );
    await tick(deps);
    const asked = vi.mocked(deps.confirm).mock.calls.map((c) => c.slice(2));
    expect(asked).toContainEqual(["iad", ["yyz"]]);
    expect(asked).not.toContainEqual([null, ["iad"]]);
    expect(deps.canary).not.toHaveBeenCalled();
    expect(latestCheck(deps.sqlite, "m1")).toMatchObject({
      ok: 1,
      location: "iad",
      remoteLocation: "yyz",
    });
  });

  it("has a place alone in another region look again itself before its failure counts there", async () => {
    const deps = readingDeps([{ ok: false, latencyMs: 0, location: "madrid" }]);
    deps.turns = () => ["berlin", "iad"];
    deps.canary = vi.fn().mockResolvedValue(true);
    let iadLooks = 0;
    deps.confirm = vi
      .fn()
      .mockImplementation((_spec, _now, _ranBy, among?: string[] | null) =>
        Promise.resolve(
          among?.includes("iad")
            ? at({ ok: iadLooks++ > 0, latencyMs: 90, location: "iad" })
            : at({ ok: false, latencyMs: 0, location: "berlin" }),
        ),
      );
    await tick(deps);
    // Asked about the failure, Ashburn failed once, then got through.
    expect(iadLooks).toBe(2);
    expect(deps.canary).not.toHaveBeenCalled();
    expect(
      deps.sqlite
        .prepare(
          `SELECT region, ok, remote_location AS second FROM check_region`,
        )
        .all(),
    ).toEqual([{ region: "north-america", ok: 1, second: "iad" }]);
  });

  it("drops the reading of a place alone in its region that cannot reach anything", async () => {
    const deps = readingDeps([{ ok: false, latencyMs: 0, location: "iad" }]);
    deps.turns = () => ["iad"];
    deps.canary = vi.fn().mockResolvedValue(false);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await tick(deps);
    expect(latestCheck(deps.sqlite, "m1")).toBeUndefined();
    expect(getState(deps.sqlite, "m1")).toBeUndefined();
    warn.mockRestore();
  });

  it("keeps a slow spell through readings that do not count", async () => {
    const deps = readingDeps([
      { ok: true, latencyMs: 900, location: "madrid" },
      { ok: true, latencyMs: 60, location: "iad" },
      { ok: true, latencyMs: 900, location: "berlin" },
      { ok: true, latencyMs: 60, location: "iad" },
      { ok: true, latencyMs: 60, location: "madrid" },
    ]);
    for (let minute = 0; minute < 5; minute++) {
      deps.clock.time = minute * 60_000;
      await tick(deps);
    }
    await new Promise((r) => setTimeout(r, 0));
    const kinds = deps.alertSpy.mock.calls.map((c) => c[1].kind);
    expect(kinds).toEqual(["went-slow", "back-to-normal"]);
  });

  it("lets every location count while none of the chosen ones can report", async () => {
    // Only berlin counts, it is offline, and this box is madrid.
    const deps = readingDeps([
      { ok: true, latencyMs: 900, location: "madrid" },
    ]);
    deps.jobList[0] = { ...counted, latencyLocations: ["berlin"] };
    deps.home = () => "madrid";
    deps.turns = () => ["iad"];
    await tick(deps);
    // This box is alone in Europe: its slow reading stands on its own.
    expect(deps.check).toHaveBeenCalledTimes(1);
    expect(deps.confirm).not.toHaveBeenCalled();
    expect(
      deps.sqlite
        .prepare(`SELECT latency_counted AS c FROM check_result`)
        .get(),
    ).toEqual({ c: 1 });
    // Once it is back, the choice stands again.
    deps.turns = () => ["iad", "berlin"];
    expect(latencyChoiceNow(deps.jobList[0], deps)).toEqual(["berlin"]);
  });

  it("does not count a reading the web process took for the box's prober", () => {
    const { row } = reconcile(
      counted,
      { ...at({ ok: true, latencyMs: 90, location: "madrid" }), inApp: true },
      null,
      5000,
    );
    expect(row).toMatchObject({ ok: 1, latencyCounted: 0 });
  });

  it("keeps no time for a pass the web process took, so the place's hours leave it out", () => {
    const inApp = {
      ...at({ ok: true, latencyMs: 250, location: "madrid" }),
      inApp: true,
      timing: { dnsMs: 1, connectMs: 2, tlsMs: 3, firstByteMs: 244 },
    };
    expect(reconcile(counted, inApp, null, 5000).row).toMatchObject({
      ok: 1,
      latencyMs: null,
      timing: null,
    });
    // A second look in the web process that alone got through.
    const { row } = reconcile(
      counted,
      at({ ok: false, latencyMs: 0, location: "iad" }),
      inApp,
      5000,
    );
    expect(row).toMatchObject({ ok: 1, latencyMs: null, timing: null });
    // A failure keeps how long it took to fail.
    expect(
      reconcile(counted, { ...inApp, ok: false, error: "timeout" }, null, 5000)
        .row,
    ).toMatchObject({ ok: 0, latencyMs: 250 });
  });

  it("prefers a counted reading to a faster one that does not count", () => {
    const { row, verdict } = reconcile(
      counted,
      at({ ok: true, latencyMs: 900, location: "madrid" }),
      at({ ok: true, latencyMs: 100, location: "iad" }),
      5000,
    );
    expect(row).toMatchObject({ latencyMs: 900, latencyCounted: 1, slow: 1 });
    expect(verdict).toEqual({ ok: true, slow: true });
  });

  it("records an uncounted second opinion that alone reached the site, with no say on speed", () => {
    const { row, verdict } = reconcile(
      counted,
      at({ ok: false, latencyMs: 0, location: "madrid" }),
      at({ ok: true, latencyMs: 900, location: "iad" }),
      5000,
    );
    expect(row).toMatchObject({
      ok: 1,
      latencyMs: 900,
      latencyCounted: 0,
      slow: 0,
    });
    expect(verdict).toEqual({ ok: true, slow: null });
  });
});

describe("one run of a job at a time", () => {
  it("waits for a run under way, and gives up after the wait", async () => {
    const memory = { inFlight: new Map() } as unknown as Parameters<
      typeof runExclusive
    >[0];
    let release!: () => void;
    const order: string[] = [];
    const first = runExclusive(memory, "m1", 1000, async () => {
      order.push("first");
      await new Promise<void>((r) => (release = r));
    });
    const second = runExclusive(memory, "m1", 1000, async () => {
      order.push("second");
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual(["first"]);
    release();
    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(true);
    expect(order).toEqual(["first", "second"]);
    const stuck = runExclusive(memory, "m2", 1000, () => new Promise(() => {}));
    await expect(runExclusive(memory, "m2", 20, async () => {})).resolves.toBe(
      false,
    );
    void stuck;
  });
});

describe("retrying deliveries", () => {
  const event = {
    kind: "went-down" as const,
    page: "Example",
    monitor: "API",
    monitorId: "m1",
    url: "https://example.com",
    pageUrl: "https://status.example.com",
    now: 1000,
  };

  it("sends a queued alert again, once, and settles it", async () => {
    const deps = makeDeps([{ ok: true }]);
    deps.db
      .update(statusPage)
      .set({ alertsEnabled: true })
      .where(eq(statusPage.id, "p1"))
      .run();
    setState(deps.sqlite, {
      monitorId: "m1",
      status: "down",
      consecutiveFails: 2,
      consecutiveSlow: 0,
      since: 0,
    });
    recordDelivery(
      deps.db,
      {
        pageId: "p1",
        kind: "alert",
        channel: "email",
        target: "owner@example.com",
        event: "went-down",
        subject: "Example: API is down",
        payload: { event },
      },
      { ok: false, error: new Error("connect ECONNREFUSED") },
      1000,
    );
    deps.alertSpy.mockResolvedValue([
      { destinationId: "account", channel: "email", ok: true },
    ]);
    expect(await retryDeliveries(deps, 1000 + BACKOFF_MS[0])).toBe(1);
    expect(deps.alertSpy).toHaveBeenCalledOnce();
    const [channels, sent] = deps.alertSpy.mock.calls[0];
    expect(channels).toEqual([
      { id: "account", kind: "email", to: "owner@example.com" },
    ]);
    expect(sent.kind).toBe("went-down");
    expect(listDeliveries(deps.db, "p1", "alert")[0].status).toBe("sent");
  });

  it("drops a queued alert the monitor has since overtaken", async () => {
    const deps = makeDeps([{ ok: true }]);
    deps.db
      .update(statusPage)
      .set({ alertsEnabled: true })
      .where(eq(statusPage.id, "p1"))
      .run();
    // Recovered in the meantime: the "down" must not page again.
    setState(deps.sqlite, {
      monitorId: "m1",
      status: "up",
      consecutiveFails: 0,
      consecutiveSlow: 0,
      since: 0,
    });
    recordDelivery(
      deps.db,
      {
        pageId: "p1",
        kind: "alert",
        channel: "email",
        target: "owner@example.com",
        event: "went-down",
        subject: "Example: API is down",
        payload: { event },
      },
      { ok: false, error: new Error("timeout") },
      1000,
    );
    await retryDeliveries(deps, 1000 + BACKOFF_MS[0]);
    expect(deps.alertSpy).not.toHaveBeenCalled();
    const [row] = listDeliveries(deps.db, "p1", "alert");
    expect(row.status).toBe("failed");
    expect(row.answer).toBe("Overtaken by a later alert.");
  });

  it("goes back to the destination it was meant for, and gives up once that is removed", async () => {
    const deps = makeDeps([{ ok: true }]);
    setState(deps.sqlite, {
      monitorId: "m1",
      status: "down",
      consecutiveFails: 2,
      consecutiveSlow: 0,
      since: 0,
    });
    const ops = addDestination(
      deps.db,
      "u1",
      { kind: "email", target: "ops@example.com" },
      1,
    ).row;
    deps.db
      .update(alertDestination)
      .set({ confirmedAt: new Date(1), token: null })
      .run();
    setPageTicks(deps.db, "u1", "p1", [ops.id]);
    const queue = (at: number) =>
      recordDelivery(
        deps.db,
        {
          pageId: "p1",
          kind: "alert",
          channel: "email",
          target: "ops@example.com",
          destinationId: ops.id,
          event: "went-down",
          subject: "Example: API is down",
          payload: { event },
        },
        { ok: false, error: new Error("timeout") },
        at,
      );
    queue(1000);
    deps.alertSpy.mockResolvedValue([
      { destinationId: ops.id, channel: "email", ok: true },
    ]);
    await retryDeliveries(deps, 1000 + BACKOFF_MS[0]);
    expect(deps.alertSpy.mock.calls[0][0]).toEqual([
      {
        id: ops.id,
        name: "ops@example.com",
        kind: "email",
        to: "ops@example.com",
      },
    ]);
    queue(5000);
    removeDestination(deps.db, "u1", ops.id);
    await retryDeliveries(deps, 5000 + BACKOFF_MS[0]);
    expect(deps.alertSpy).toHaveBeenCalledOnce();
    expect(listDeliveries(deps.db, "p1", "alert")[0]).toMatchObject({
      status: "failed",
      answer: "The destination was removed.",
    });
  });

  it("finds the destination of a row from before ids by its kind, when the page has one", () => {
    const current = [
      { id: "account", kind: "email" as const, to: "o@x.test" },
      { id: "s1", kind: "slack" as const, url: "https://hooks.slack.com/a" },
    ];
    expect(
      retryDestination(current, { channel: "slack", destinationId: null })?.id,
    ).toBe("s1");
    expect(
      retryDestination(
        [
          ...current,
          { id: "s2", kind: "slack", url: "https://hooks.slack.com/b" },
        ],
        { channel: "slack", destinationId: null },
      ),
    ).toBeUndefined();
    expect(
      retryDestination(current, { channel: "slack", destinationId: "gone" }),
    ).toBeUndefined();
  });

  it("takes the sender's word on a refusal", () => {
    const { db } = testDb();
    recordAlertResults(
      db,
      "p1",
      [{ id: "d1", kind: "email", to: "gone@example.com" }],
      event,
      [
        {
          destinationId: "d1",
          channel: "email",
          ok: false,
          error: "Message failed: 550 no such user",
          refused: true,
        },
      ],
      1000,
    );
    expect(listDeliveries(db, "p1", "alert")[0].status).toBe("failed");
  });
});

describe("on-call: an outage is an alert", () => {
  beforeEach(() => {
    vi.stubEnv(
      "BETTER_AUTH_SECRET",
      "a-test-secret-long-enough-for-better-auth",
    );
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const alertRows = (deps: ReturnType<typeof makeDeps>) =>
    deps.db.select().from(alertTable).all();

  it("opens one when the monitor goes down, sends its links, and resolves it on recovery", async () => {
    const deps = makeDeps([{ ok: false }, { ok: false }, { ok: true }]);
    deps.jobList[0] = { ...JOB, onCall: true };
    await tick(deps);
    await tick(deps);
    const [a] = alertRows(deps);
    expect(a).toMatchObject({
      pageId: "p1",
      monitorId: "m1",
      scope: "monitor",
      dedupKey: "m1",
      status: "triggered",
      severity: "critical",
      summary: "Main site is down",
      via: "monitor",
    });
    expect(deps.alertSpy.mock.calls[0][1]).toMatchObject({
      kind: "went-down",
      alertId: a.id,
      actions: { acknowledge: expect.stringContaining("/alerts/act/") },
      pushoverCallback: expect.stringContaining("/api/alerts/pushover/"),
    });
    await tick(deps);
    expect(alertRows(deps)[0]).toMatchObject({
      status: "resolved",
      resolvedBy: "The checks",
    });
    // The recovery itself carries no links: there is nothing left to do.
    expect(deps.alertSpy.mock.calls[1][1].actions).toBeUndefined();
  });

  it("stops the still-down notices once someone acknowledged it", async () => {
    const deps = makeDeps([{ ok: false }]);
    deps.jobList[0] = { ...JOB, onCall: true, repeatAlertMinutes: 30 };
    await tick(deps);
    await tick(deps);
    deps.clock.time += 30 * 60_000;
    await tick(deps);
    expect(deps.alertSpy.mock.calls.map((c) => c[1].kind)).toEqual([
      "went-down",
      "still-down",
    ]);
    acknowledgeAlert(
      deps.db,
      alertRows(deps)[0].id,
      { by: "Ana" },
      deps.clock.time,
    );
    deps.clock.time += 60 * 60_000;
    await tick(deps);
    expect(deps.alertSpy).toHaveBeenCalledTimes(2);
  });

  it("pages people through the page's escalation policy until it recovers", async () => {
    vi.stubEnv("STAFF_EMAILS", "owner@example.com");
    const deps = makeDeps([{ ok: false }, { ok: false }, { ok: true }]);
    (globalThis as { __statossDb?: unknown }).__statossDb = {
      sqlite: deps.sqlite,
      db: deps.db,
    };
    ensureOwnTeam(deps.db, { id: "u1", name: "Owner" });
    // The page's own alert goes by the job; the person's page by its row.
    deps.db
      .update(statusPage)
      .set({ alertOwnerEmail: false })
      .where(eq(statusPage.id, "p1"))
      .run();
    const made = createPolicy(deps.db, "u1", { name: "Production" }, 0);
    if ("error" in made) throw new Error(made.error);
    savePolicy(deps.db, made.policy, {
      name: "Production",
      repeat: 0,
      levels: [
        { delayMinutes: 5, targets: [{ kind: "user", id: "u1" }] },
        { delayMinutes: 5, targets: [{ kind: "user", id: "u1" }] },
      ],
    });
    setPagePolicy(deps.db, { id: "p1", userId: "u1" }, made.policy.id);
    deps.jobList[0] = { ...JOB, onCall: true };
    await tick(deps);
    await tick(deps);
    await vi.waitFor(() =>
      expect(deps.alertSpy.mock.calls.map((c) => c[1].kind)).toContain(
        "alert-page",
      ),
    );
    const paged = deps.alertSpy.mock.calls.find(
      (c) => c[1].kind === "alert-page",
    )!;
    expect(paged[0]).toEqual([
      expect.objectContaining({ id: "person:u1:account", kind: "email" }),
    ]);
    const id = alertRows(deps)[0].id;
    expect(escalationState(deps.db, id)?.nextAt).not.toBeNull();
    await tick(deps);
    expect(alertRows(deps)[0].status).toBe("resolved");
    await vi.waitFor(() =>
      expect(escalationState(deps.db, id)?.nextAt).toBeNull(),
    );
  });

  it("opens none for a team without on-call, which keeps its repeats as before", async () => {
    const deps = makeDeps([{ ok: false }]);
    deps.jobList[0] = { ...JOB, repeatAlertMinutes: 30 };
    await tick(deps);
    await tick(deps);
    expect(alertRows(deps)).toEqual([]);
    expect(deps.alertSpy.mock.calls[0][1].alertId).toBeUndefined();
  });

  it("is on while the server allows alert sources", () => {
    const { db } = testDb();
    expect(loadJobs(db)[0].onCall).toBe(true);
    vi.stubEnv("MAX_ALERT_SOURCES", "0");
    expect(loadJobs(db)[0].onCall).toBe(false);
  });
});
