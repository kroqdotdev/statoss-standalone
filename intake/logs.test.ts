import { beforeEach, describe, expect, it } from "vitest";
import { MemoryStore, appKey } from "./fixtures/helpers.ts";
import { Buckets, DailyBytes } from "./limits.ts";
import { type Draft, draft } from "./loglines.ts";
import {
  LOGS_RATE_PER_MINUTE,
  LOG_LINES_MAX,
  type LogBatch,
  type LogDeps,
  logsBusy,
  newLogStats,
  takeLogs,
} from "./logs.ts";
import { Outcomes } from "./outcomes.ts";
import { TABLE } from "./rows.ts";
import { Writer } from "./writer.ts";

const NOW = Date.parse("2026-10-08T12:00:30Z");
let store: MemoryStore;
let deps: LogDeps;

beforeEach(() => {
  store = new MemoryStore();
  deps = {
    writer: new Writer(store, { batch: 20_000 }),
    daily: new DailyBytes(),
    buckets: new Buckets(),
    outcomes: new Outcomes(),
    stats: newLogStats(),
  };
});

const line = (body = "hello", over: Partial<Draft> = {}) =>
  draft("json", { body, ...over });

function batch(lines: (Draft | null)[], total = lines.length): LogBatch {
  return { total, lines, rawBytes: 1000 };
}

const outcomes = () =>
  deps.outcomes
    .take(NOW, true)
    .map((o) => [o.category, o.outcome, o.reason, o.quantity].join(" "))
    .sort();

async function written() {
  deps.writer.tick();
  await new Promise((r) => setTimeout(r, 0));
  return store.lines(TABLE.logs);
}

describe("takeLogs", () => {
  it("writes the lines and counts them, in lines and in bytes as stored", async () => {
    const key = appKey({ logsRetentionDays: 7 });
    const r = takeLogs(
      batch([line("hello"), line("héllo", { attributes: [["k", "v"]] })]),
      key,
      deps,
      { received: NOW },
    );
    expect(r).toEqual({ accepted: 2, rejected: 0, why: "", refusal: null });
    const rows = await written();
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({
      app_num: 7,
      body: "héllo",
      severity_number: 9,
      severity_text: "info",
      source: "json",
      attributes: { k: "v" },
      bytes: 8,
      retention_days: 7,
      ts: "2026-10-08 12:00:30.000000000",
    });
    expect(rows[0].id).toMatch(/^\d+$/);
    // observed, pattern and pattern_hash are ClickHouse's.
    expect(Object.keys(rows[0]).sort()).toEqual(
      [
        "app_num",
        "attributes",
        "body",
        "bytes",
        "environment",
        "id",
        "release",
        "retention_days",
        "service",
        "severity_number",
        "severity_text",
        "source",
        "span_id",
        "trace_id",
        "ts",
      ].sort(),
    );
    expect(outcomes()).toEqual([
      "log_byte accepted  13",
      "log_item accepted  2",
    ]);
    expect(deps.daily.usedBy("team_a", NOW)).toBe(13);
  });

  it("gives a 30-day key's accepted bytes their own reason, counted once against the cap", async () => {
    const key = appKey({ logsRetentionDays: 30 });
    takeLogs(batch([line("hello"), line("world")]), key, deps, {
      received: NOW,
    });
    expect(outcomes()).toEqual([
      `log_byte accepted  10`,
      "log_item accepted  2",
    ]);
    expect(deps.daily.usedBy("team_a", NOW)).toBe(10);
    // Other retentions keep the reason empty, refusals keep theirs.
    for (const days of [3, 7, 14]) {
      takeLogs(
        batch([line("hello")]),
        appKey({ logsRetentionDays: days }),
        deps,
        { received: NOW },
      );
      expect(outcomes()).toContain("log_byte accepted  5");
    }
    takeLogs(
      batch([line("hello")]),
      appKey({ logsRetentionDays: 30, logsDailyBytes: 10 }),
      deps,
      { received: NOW },
    );
    expect(outcomes()).toEqual([
      "log_byte rate_limited daily_cap 1000",
      "log_item rate_limited daily_cap 1",
    ]);
  });

  it("counts lines past LOG_LINES_MAX, unreadable lines and lines too old", async () => {
    const old = line("old", { time: { ms: NOW - 20 * 86_400_000, ns: 0 } });
    const r = takeLogs(
      batch([line(), null, old], LOG_LINES_MAX + 3),
      appKey(),
      deps,
      { received: NOW },
    );
    expect(r.accepted).toBe(1);
    expect(r.rejected).toBe(LOG_LINES_MAX + 3 - 1);
    expect(r.why).toBe(
      `more than ${LOG_LINES_MAX} lines; 1 unreadable; 1 older than the team keeps`,
    );
    expect(outcomes()).toEqual([
      "log_byte accepted  5",
      "log_item accepted  1",
      "log_item filtered too_old 1",
      "log_item invalid invalid_line 1",
      `log_item invalid too_many_lines ${LOG_LINES_MAX}`,
    ]);
  });

  it("refuses a team past its daily cap until midnight, an hour at most", async () => {
    const key = appKey({ logsDailyBytes: 10 });
    expect(
      takeLogs(batch([line("12345678")]), key, deps, { received: NOW }).refusal,
    ).toBeNull();
    // 8 bytes of 10: still under, so this batch goes, and passes the cap.
    expect(
      takeLogs(batch([line("12345678")]), key, deps, { received: NOW }).refusal,
    ).toBeNull();
    const r = takeLogs(batch([line(), line()]), key, deps, { received: NOW });
    expect(r.refusal).toEqual({
      status: 429,
      reason: "daily_cap",
      retryAfter: 3600,
      detail: "daily log cap reached",
    });
    expect(r.accepted).toBe(0);
    const late = takeLogs(batch([line()]), key, deps, {
      received: Date.parse("2026-10-08T23:59:00Z"),
    });
    expect(late.refusal?.retryAfter).toBe(60);
    // A new day, a new count.
    expect(
      takeLogs(batch([line()]), key, deps, {
        received: Date.parse("2026-10-09T00:00:01Z"),
      }).refusal,
    ).toBeNull();
    const counted = outcomes();
    // Two minutes: the first refusal and the late one.
    expect(
      counted.filter((o) => o.startsWith("log_item rate_limited")),
    ).toEqual([
      "log_item rate_limited daily_cap 1",
      "log_item rate_limited daily_cap 2",
    ]);
    expect(
      counted.filter((o) => o.startsWith("log_byte rate_limited")),
    ).toEqual([
      "log_byte rate_limited daily_cap 1000",
      "log_byte rate_limited daily_cap 1000",
    ]);
    expect(await written()).toHaveLength(3);
  });

  it("holds an app to 60,000 lines a minute, all of a batch or none", () => {
    const many = (n: number) => batch(Array.from({ length: n }, () => line()));
    let taken = 0;
    while (
      takeLogs(many(LOG_LINES_MAX), appKey(), deps, { received: NOW })
        .refusal === null
    )
      taken += LOG_LINES_MAX;
    expect(taken).toBe(LOGS_RATE_PER_MINUTE);
    const r = takeLogs(many(10), appKey(), deps, { received: NOW });
    expect(r.refusal).toMatchObject({
      status: 429,
      reason: "rate",
      retryAfter: 1,
    });
    // A second later there is room for a thousand more.
    expect(
      takeLogs(many(1000), appKey(), deps, { received: NOW + 1000 }).refusal,
    ).toBeNull();
    // Another app has its own.
    expect(
      takeLogs(many(10), appKey({ appNum: 8 }), deps, { received: NOW })
        .refusal,
    ).toBeNull();
    // The batch that found the minute spent, and the ten after it.
    expect(outcomes()).toContain(
      `log_item rate_limited rate ${LOG_LINES_MAX + 10}`,
    );
  });

  it("answers busy past the logs' writer budget, without counting the lines lost", () => {
    deps.budget = 300;
    store.fail = 1_000;
    const big = () => batch([line("x".repeat(200))]);
    expect(
      takeLogs(big(), appKey(), deps, { received: NOW }).refusal,
    ).toBeNull();
    // The writer holds a row of about 400 bytes: past the budget now.
    expect(logsBusy(deps)).toBe(true);
    const r = takeLogs(big(), appKey(), deps, { received: NOW });
    expect(r.refusal).toEqual({
      status: 503,
      reason: "busy",
      retryAfter: 1,
      detail: "busy, try again shortly",
    });
    expect(deps.stats.busy).toBe(1);
    expect(outcomes().filter((o) => o.includes("busy"))).toEqual([]);
    // Sentry's SDKs do not send again: theirs are counted.
    takeLogs(big(), appKey(), deps, { received: NOW, countBusy: true });
    expect(outcomes()).toContain("log_item rate_limited busy 1");
  });

  it("refuses a batch that would take the writer past its budget, and gives its tokens back", () => {
    deps.budget = 2_000;
    store.fail = 1_000;
    takeLogs(batch([line("a")]), appKey(), deps, { received: NOW });
    const bytes = deps.writer.bytes;
    expect(bytes).toBeGreaterThan(0);
    const r = takeLogs(
      batch(Array.from({ length: 20 }, () => line("y".repeat(100)))),
      appKey(),
      deps,
      { received: NOW },
    );
    expect(r.refusal?.status).toBe(503);
    expect(deps.writer.bytes).toBe(bytes);
    // Every token came back: a full minute still goes.
    for (let i = 0; i < LOGS_RATE_PER_MINUTE / LOG_LINES_MAX - 1; i++) {
      deps.budget = Infinity;
      expect(
        takeLogs(
          batch(Array.from({ length: LOG_LINES_MAX }, () => line())),
          appKey(),
          deps,
          { received: NOW },
        ).refusal,
      ).toBeNull();
    }
  });

  it("takes an empty batch as nothing", () => {
    expect(takeLogs(batch([]), appKey(), deps, { received: NOW })).toEqual({
      accepted: 0,
      rejected: 0,
      why: "",
      refusal: null,
    });
  });
});
