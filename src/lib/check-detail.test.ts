import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkDetail, detailWindow, DETAIL_ROWS } from "./check-detail";
import { insertCheck } from "./checks";
import { testDb } from "./test-db";
import { useTestPlaces } from "./test-places";

beforeEach(() => useTestPlaces());

const NOW = Date.UTC(2026, 8, 22, 12);
const MINUTE = 60_000;
const M = { id: "m1", slowThresholdMs: 400 };

describe("the checks behind a bar", () => {
  afterEach(() => {
    delete process.env.LOCATION_LABELS;
  });

  it("lists every check with where it ran and what the second location said", () => {
    process.env.LOCATION_LABELS = "madrid=Madrid, Spain";
    const { sqlite } = testDb();
    const ok = {
      monitorId: "m1",
      ok: 1 as const,
      statusCode: 200,
      error: null,
    };
    insertCheck(sqlite, {
      ...ok,
      ts: NOW,
      latencyMs: 120,
      location: "madrid",
    });
    insertCheck(sqlite, {
      ...ok,
      ts: NOW + MINUTE,
      latencyMs: 520,
      location: "berlin",
    });
    insertCheck(sqlite, {
      monitorId: "m1",
      ts: NOW + 2 * MINUTE,
      ok: 0,
      statusCode: null,
      latencyMs: null,
      error: "timeout",
      location: "madrid",
      remoteOk: 0,
      remoteLocation: "berlin",
    });
    insertCheck(sqlite, { ...ok, ts: NOW + 9 * MINUTE, latencyMs: 90 });
    const detail = checkDetail(sqlite, M, NOW, NOW + 5 * MINUTE);
    expect(detail).toMatchObject({
      total: 3,
      passed: 2,
      timeouts: 1,
      slow: 1,
      listed: "all",
      latency: { median: 120, min: 120, max: 520 },
    });
    expect(detail.locations).toEqual([
      {
        label: "Berlin, Germany",
        checks: 1,
        medianMs: 520,
        counted: true,
      },
      { label: "Madrid, Spain", checks: 1, medianMs: 120, counted: true },
    ]);
    // Newest first.
    expect(detail.checks.map((c) => [c.ok, c.slow, c.location])).toEqual([
      [false, false, "Madrid, Spain"],
      [true, true, "Berlin, Germany"],
      [true, false, "Madrid, Spain"],
    ]);
    expect(detail.checks[0]).toMatchObject({
      problem: "Timed out",
      error: "timeout",
      second: { location: "Berlin, Germany", ok: false, kept: false },
    });
  });

  it("leaves a reading that does not count out of the figures, and marks its place", () => {
    const { sqlite } = testDb();
    const ok = {
      monitorId: "m1",
      ok: 1 as const,
      statusCode: 200,
      error: null,
    };
    insertCheck(sqlite, { ...ok, ts: NOW, latencyMs: 120, location: "near" });
    insertCheck(sqlite, {
      ...ok,
      ts: NOW + MINUTE,
      latencyMs: 900,
      location: "far",
      latencyCounted: 0,
    });
    const detail = checkDetail(sqlite, M, NOW, NOW + 5 * MINUTE);
    expect(detail).toMatchObject({
      passed: 2,
      slow: 0,
      latency: { median: 120, min: 120, max: 120 },
    });
    expect(detail.locations).toEqual([
      { label: "far", checks: 1, medianMs: 900, counted: false },
      { label: "near", checks: 1, medianMs: 120, counted: true },
    ]);
    expect(detail.checks.map((c) => [c.location, c.slow])).toEqual([
      ["far", false],
      ["near", false],
    ]);
  });

  it("shows where a reading's time went, and what a first look saw before a second overruled it", () => {
    const { sqlite } = testDb();
    insertCheck(sqlite, {
      monitorId: "m1",
      ts: NOW,
      ok: 1,
      statusCode: 200,
      latencyMs: 480,
      error: null,
      location: "berlin",
      // A second look got through under the threshold: not slow.
      remoteOk: 1,
      remoteLatencyMs: 110,
      remoteLocation: "madrid",
      timing: { dnsMs: 3, connectMs: 40, tlsMs: 90, firstByteMs: 347 },
      address: "2a06:98c1:3121::9",
    });
    insertCheck(sqlite, {
      monitorId: "m1",
      ts: NOW + MINUTE,
      ok: 1,
      statusCode: 200,
      latencyMs: 130,
      error: null,
      location: "berlin",
      remoteOk: 1,
      remoteLatencyMs: 130,
      remoteLocation: "madrid",
      firstError: "timeout",
    });
    const detail = checkDetail(sqlite, M, NOW, NOW + 5 * MINUTE);
    expect(detail.slow).toBe(0);
    expect(detail.checks[1]).toMatchObject({
      slow: false,
      timing: { dnsMs: 3, connectMs: 40, tlsMs: 90, firstByteMs: 347 },
      address: "2a06:98c1:3121::9",
      firstProblem: null,
    });
    expect(detail.checks[0]).toMatchObject({
      timing: null,
      firstProblem: "Timed out",
      firstError: "timeout",
      second: { ok: true, kept: true },
    });
    const visitor = checkDetail(sqlite, M, NOW, NOW + 5 * MINUTE, {
      rawErrors: false,
      locations: false,
    });
    expect(visitor.checks[0]).toMatchObject({
      firstProblem: "Timed out",
      firstError: null,
    });
    // The address a check reached is the owner's to see.
    expect(visitor.checks[1].address).toBeNull();
  });

  it("gives visitors the page's words, not the socket's, and locations only where the page shows them", () => {
    const { sqlite } = testDb();
    insertCheck(sqlite, {
      monitorId: "m1",
      ts: NOW,
      ok: 0,
      statusCode: null,
      latencyMs: null,
      error: "getaddrinfo ENOTFOUND internal-api.corp.example",
      location: "madrid",
      remoteOk: 0,
      remoteLocation: "berlin",
    });
    const open = checkDetail(sqlite, M, NOW, NOW + MINUTE, {
      rawErrors: false,
      locations: false,
    });
    expect(JSON.stringify(open)).not.toContain("corp.example");
    expect(JSON.stringify(open)).not.toContain("madrid");
    expect(JSON.stringify(open)).not.toContain("berlin");
    expect(open.checks[0].problem).not.toBeNull();
    expect(open.locations).toEqual([]);
  });

  it("says when the second location's reading is the one kept", () => {
    const { sqlite } = testDb();
    // This side failed, the second location got through: recorded as its pass.
    insertCheck(sqlite, {
      monitorId: "m1",
      ts: NOW,
      ok: 1,
      statusCode: 200,
      latencyMs: 140,
      error: null,
      location: "madrid",
      remoteOk: 1,
      remoteLatencyMs: 140,
      remoteLocation: "berlin",
    });
    // This side was slow but faster than the second location: its own stands.
    insertCheck(sqlite, {
      monitorId: "m1",
      ts: NOW + MINUTE,
      ok: 1,
      statusCode: 200,
      latencyMs: 450,
      error: null,
      location: "madrid",
      remoteOk: 1,
      remoteLatencyMs: 700,
      remoteLocation: "berlin",
    });
    const detail = checkDetail(sqlite, M, NOW, NOW + 5 * MINUTE);
    expect(detail.checks.map((c) => c.second?.kept)).toEqual([false, true]);
  });

  it("takes the figures from the hourly totals when part of a bar's checks are gone", () => {
    const { sqlite } = testDb();
    const hour = Math.floor(NOW / (60 * MINUTE)) * 60 * MINUTE;
    for (let i = 0; i < 6; i++)
      insertCheck(sqlite, {
        monitorId: "m1",
        ts: hour + i * 10 * MINUTE,
        ok: i === 0 ? 0 : 1,
        statusCode: i === 0 ? 503 : 200,
        latencyMs: 100,
        error: i === 0 ? "unexpected status 503" : null,
      });
    // The first half hour has been pruned, its failure with it.
    sqlite
      .prepare(`DELETE FROM check_result WHERE ts < ?`)
      .run(hour + 30 * MINUTE);
    const detail = checkDetail(sqlite, M, hour, hour + 60 * MINUTE);
    expect(detail).toMatchObject({ listed: "partial", total: 6, passed: 5 });
    expect(detail.checks).toHaveLength(3);
  });

  it("lists only the trouble when a bar holds more checks than fit", () => {
    const { sqlite } = testDb();
    sqlite.transaction(() => {
      for (let i = 0; i < DETAIL_ROWS + 50; i++)
        insertCheck(sqlite, {
          monitorId: "m1",
          ts: NOW + i * MINUTE,
          ok: i === 7 ? 0 : 1,
          statusCode: i === 7 ? 503 : 200,
          latencyMs: 100,
          error: i === 7 ? "unexpected status 503" : null,
        });
    })();
    const detail = checkDetail(sqlite, M, NOW, NOW + 24 * 60 * MINUTE);
    expect(detail.listed).toBe("trouble");
    expect(detail.checks).toHaveLength(1);
    expect(detail.total).toBe(DETAIL_ROWS + 50);
  });

  it("falls back to the hourly totals once the raw checks are gone", () => {
    const { sqlite } = testDb();
    insertCheck(sqlite, {
      monitorId: "m1",
      ts: NOW,
      ok: 1,
      statusCode: 200,
      latencyMs: 100,
      error: null,
    });
    sqlite.prepare(`DELETE FROM check_result`).run();
    expect(checkDetail(sqlite, M, NOW, NOW + 60 * MINUTE)).toMatchObject({
      listed: "none",
      total: 1,
      passed: 1,
      checks: [],
    });
  });

  it("takes only a window a bar could have", () => {
    const q = (s: string) => detailWindow(new URLSearchParams(s));
    expect(q(`monitor=m1&from=${NOW}&to=${NOW + MINUTE}`)).toEqual({
      monitorId: "m1",
      from: NOW,
      to: NOW + MINUTE,
    });
    expect(q(`monitor=m1&from=${NOW}&to=${NOW}`)).toBeNull();
    expect(q(`monitor=m1&from=0&to=${NOW}`)).toBeNull();
    expect(q(`from=${NOW}&to=${NOW + MINUTE}`)).toBeNull();
    expect(q(`monitor=m1&from=x&to=y`)).toBeNull();
  });
});
