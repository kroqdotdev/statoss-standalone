import { describe, expect, it } from "vitest";
import {
  APP_RATE_PER_MINUTE,
  Buckets,
  DailyBytes,
  Quotas,
  appCap,
  appQuotaRefusal,
  appRateRefusal,
  dailyCapRetry,
  dayOf,
  monthCapRetry,
  secondsToMidnight,
  monthOf,
  monthStart,
  quotaRefusal,
  rateLimitsHeader,
  rateRefusal,
  secondsToMonthEnd,
} from "./limits.ts";

const T = Date.parse("2026-10-07T12:00:00Z");

describe("Buckets", () => {
  it("lets a minute's worth through at once, then the rate", () => {
    const b = new Buckets();
    let taken = 0;
    for (let i = 0; i < 100; i++) if (b.take("7:events", 60, T)) taken++;
    expect(taken).toBe(60);
    expect(b.take("7:events", 60, T + 500)).toBe(false);
    expect(b.take("7:events", 60, T + 1000)).toBe(true);
    expect(b.take("7:events", 60, T + 1000)).toBe(false);
    // Refilled to the full minute, not past it.
    taken = 0;
    for (let i = 0; i < 100; i++)
      if (b.take("7:events", 60, T + 3_600_000)) taken++;
    expect(taken).toBe(60);
  });

  it("keeps names apart and treats 0 as no limit", () => {
    const b = new Buckets();
    expect(b.take("7:events", 1, T)).toBe(true);
    expect(b.take("7:events", 1, T)).toBe(false);
    expect(b.take("7:other", 1, T)).toBe(true);
    for (let i = 0; i < 1000; i++) expect(b.take("8:events", 0, T)).toBe(true);
  });

  it("takes one token from each bucket, or from none", () => {
    const b = new Buckets();
    const both = [
      { name: "key", perMinute: 60 },
      { name: "app", perMinute: 2 },
    ];
    expect(b.takeEach(both, T)).toBe(-1);
    expect(b.takeEach(both, T)).toBe(-1);
    // The app's bucket is empty: it is the one named, and the key keeps the
    // 58 tokens it had left.
    expect(b.takeEach(both, T)).toBe(1);
    expect(b.takeEach(both, T)).toBe(1);
    let left = 0;
    while (b.take("key", 60, T)) left++;
    expect(left).toBe(58);
  });

  it("names the key's bucket first, and leaves the app's tokens when the key is refused", () => {
    const b = new Buckets();
    const both = [
      { name: "key", perMinute: 1 },
      { name: "app", perMinute: 5 },
    ];
    expect(b.takeEach(both, T)).toBe(-1);
    expect(b.takeEach(both, T)).toBe(0);
    expect(b.takeEach(both, T)).toBe(0);
    let left = 0;
    while (b.take("app", 5, T)) left++;
    expect(left).toBe(4);
  });

  it("refills the buckets it takes from, and gives 0 a minute no limit", () => {
    const b = new Buckets();
    const both = [
      { name: "key", perMinute: 0 },
      { name: "app", perMinute: 60 },
    ];
    for (let i = 0; i < 60; i++) expect(b.takeEach(both, T)).toBe(-1);
    expect(b.takeEach(both, T)).toBe(1);
    expect(b.takeEach(both, T + 1000)).toBe(-1);
    expect(b.takeEach(both, T + 1000)).toBe(1);
    // Nothing was made for the bucket with no limit.
    expect(b.size).toBe(1);
  });

  it("forgets buckets idle for 5 minutes", () => {
    const b = new Buckets();
    b.take("a", 10, T);
    b.take("b", 10, T + 4 * 60_000);
    b.prune(T + 5 * 60_000 + 1);
    expect(b.size).toBe(1);
  });
});

describe("months", () => {
  it("are calendar months in UTC", () => {
    expect(monthOf(Date.parse("2026-10-31T23:59:59Z"))).toBe("2026-10");
    expect(monthOf(Date.parse("2026-11-01T00:00:00Z"))).toBe("2026-11");
    expect(new Date(monthStart(T)).toISOString()).toBe(
      "2026-10-01T00:00:00.000Z",
    );
    expect(secondsToMonthEnd(Date.parse("2026-10-31T23:59:30Z"))).toBe(30);
    expect(secondsToMonthEnd(Date.parse("2026-12-31T23:59:59.500Z"))).toBe(1);
  });
});

describe("Quotas", () => {
  it("allows up to the quota, and everything at 0", () => {
    const q = new Quotas();
    for (let i = 0; i < 3; i++) {
      expect(q.allows("team", 3, T)).toBe(true);
      q.count("team", T);
    }
    expect(q.allows("team", 3, T)).toBe(false);
    expect(q.allows("team", 0, T)).toBe(true);
    expect(q.allows("other", 3, T)).toBe(true);
  });

  it("starts again with the month", () => {
    const q = new Quotas();
    q.count("team", T, 5);
    expect(q.allows("team", 5, T)).toBe(false);
    expect(q.allows("team", 5, Date.parse("2026-11-01T00:00:00Z"))).toBe(true);
  });

  it("raises counts to what ClickHouse holds, never lowers them", () => {
    const q = new Quotas();
    q.count("a", T, 10);
    q.load(
      new Map([
        ["a", 4],
        ["b", 7],
      ]),
      T,
    );
    expect(q.usedBy("a", T)).toBe(10);
    expect(q.usedBy("b", T)).toBe(7);
    q.load(new Map([["a", 25]]), T);
    expect(q.usedBy("a", T)).toBe(25);
  });

  it("ignores counts read before the month turned", () => {
    const q = new Quotas();
    const november = Date.parse("2026-11-01T00:00:01Z");
    q.count("a", november);
    q.load(new Map([["a", 900]]), Date.parse("2026-10-31T23:59:59Z"));
    expect(q.usedBy("a", november)).toBe(1);
  });
});

describe("rate limit answers", () => {
  it("reads as Sentry's X-Sentry-Rate-Limits", () => {
    expect(
      rateLimitsHeader([
        { categories: ["error", "default"], refusal: rateRefusal() },
      ]),
    ).toBe("60:error;default:key:rate_limited");
    const q = quotaRefusal(Date.parse("2026-10-31T23:30:00Z"));
    expect(q.retryAfter).toBe(1800);
    expect(quotaRefusal(T).retryAfter).toBe(3600);
    expect(
      rateLimitsHeader([
        { categories: ["error", "default"], refusal: q },
        { categories: ["monitor"], refusal: rateRefusal() },
      ]),
    ).toBe(
      "1800:error;default:organization:usage_exceeded, 60:monitor:key:rate_limited",
    );
  });
});

describe("Buckets.takeMany", () => {
  it("takes all of a batch or none, and says how long until there is room", () => {
    const b = new Buckets();
    expect(b.takeMany("7:logs", 60_000, 59_000, T)).toBe(0);
    expect(b.takeMany("7:logs", 60_000, 5_000, T)).toBe(4);
    // Nothing was taken by the refusal.
    expect(b.takeMany("7:logs", 60_000, 1_000, T)).toBe(0);
    expect(b.takeMany("7:logs", 60_000, 1, T)).toBe(1);
    expect(b.takeMany("7:logs", 60_000, 1_000, T + 1_000)).toBe(0);
    b.giveBack("7:logs", 60_000, 500);
    expect(b.takeMany("7:logs", 60_000, 500, T + 1_000)).toBe(0);
    expect(b.takeMany("7:logs", 0, 1e9, T)).toBe(0);
  });
});

describe("monthCapRetry", () => {
  it("asks senders back when the month ends, an hour at most", () => {
    expect(monthCapRetry(T)).toBe(3600);
    expect(monthCapRetry(Date.parse("2026-10-31T23:59:30Z"))).toBe(30);
    expect(quotaRefusal(Date.parse("2026-10-31T23:59:30Z")).retryAfter).toBe(
      30,
    );
  });
});

describe("DailyBytes", () => {
  it("counts a team's bytes by the UTC day they arrived", () => {
    const d = new DailyBytes();
    expect(d.allows("t", 100, T)).toBe(true);
    d.add("t", 100, T);
    expect(d.allows("t", 100, T)).toBe(false);
    expect(d.allows("t", 0, T)).toBe(true);
    expect(d.allows("u", 100, T)).toBe(true);
    expect(d.allows("t", 100, Date.parse("2026-10-08T00:00:00Z"))).toBe(true);
  });

  it("raises its counts to what the outcomes say, for the day they were read", () => {
    const d = new DailyBytes();
    d.add("t", 50, T);
    d.load(
      new Map([
        ["t", 40],
        ["u", 70],
      ]),
      T,
    );
    expect(d.usedBy("t", T)).toBe(50);
    expect(d.usedBy("u", T)).toBe(70);
    // Read just before midnight, applied after: yesterday's, left out.
    d.add("t", 1, Date.parse("2026-10-08T00:00:01Z"));
    d.load(new Map([["t", 999]]), T);
    expect(d.usedBy("t", Date.parse("2026-10-08T00:00:02Z"))).toBe(1);
  });

  it("counts a request from before midnight, handled after one from after it, under its own day", () => {
    const d = new DailyBytes();
    const before = Date.parse("2026-10-07T23:59:59.900Z");
    const after = Date.parse("2026-10-08T00:00:00.050Z");
    d.add("t", 10, before);
    d.add("t", 5, after);
    // Handled last, received first: today's count stays.
    expect(d.allows("t", 100, before)).toBe(true);
    d.add("t", 3, before);
    expect(d.usedBy("t", after)).toBe(5);
    expect(d.usedBy("t", before)).toBe(13);
    expect(d.allows("t", 13, before)).toBe(false);
    expect(d.allows("t", 6, after)).toBe(true);
    // Older than yesterday: neither counted nor refused.
    const older = Date.parse("2026-10-06T12:00:00Z");
    d.add("t", 1000, older);
    expect(d.allows("t", 1, older)).toBe(true);
    expect(d.usedBy("t", after)).toBe(5);
    // The day moves on again: the day before is kept, today starts at 0.
    const next = Date.parse("2026-10-09T00:00:01Z");
    expect(d.usedBy("t", next)).toBe(0);
    expect(d.usedBy("t", after)).toBe(5);
    expect(d.usedBy("t", before)).toBe(0);
  });

  it("asks senders back at midnight, an hour at most", () => {
    expect(dayOf(T)).toBe("2026-10-07");
    expect(secondsToMidnight(Date.parse("2026-10-07T23:59:30Z"))).toBe(30);
    expect(dailyCapRetry(Date.parse("2026-10-07T23:59:30Z"))).toBe(30);
    expect(dailyCapRetry(T)).toBe(3600);
  });
});

describe("appCap", () => {
  it("is the team's quota times the app's share, at least 1", () => {
    expect(appCap(500_000, 50)).toBe(250_000);
    expect(appCap(5_000, 1)).toBe(50);
    expect(appCap(5_000, 33)).toBe(1_650);
    expect(appCap(10, 1)).toBe(1);
  });

  it("is no cap for a team without a quota, a full share, and rows without one", () => {
    expect(appCap(0, 50)).toBe(0);
    expect(appCap(500_000, 100)).toBe(0);
    expect(appCap(500_000, 150)).toBe(0);
    expect(appCap(500_000, 0)).toBe(0);
  });
});

describe("the app's share", () => {
  it("answers as a project's limit until the month's end, an hour at most", () => {
    const r = appQuotaRefusal(Date.parse("2026-10-31T23:30:00Z"));
    expect(r).toEqual({
      scope: "project",
      reason: "app_quota",
      retryAfter: 1800,
    });
    expect(appQuotaRefusal(T).retryAfter).toBe(3600);
    expect(rateLimitsHeader([{ categories: ["error"], refusal: r }])).toBe(
      "1800:error:project:app_quota",
    );
  });

  it("counts per app through Quotas, starts again with the month and is raised from the outcomes", () => {
    const apps = new Quotas();
    const cap = appCap(10, 50);
    for (let i = 0; i < 5; i++) apps.count("7", T);
    expect(apps.allows("7", cap, T)).toBe(false);
    expect(apps.allows("8", cap, T)).toBe(true);
    const november = Date.parse("2026-11-01T00:00:01Z");
    expect(apps.allows("7", cap, november)).toBe(true);
    // After a restart the counts come back from the outcomes.
    const restarted = new Quotas();
    restarted.load(new Map([["7", 5]]), T);
    expect(restarted.allows("7", cap, T)).toBe(false);
    // A reading from the month before does not count in the new one.
    restarted.count("7", november);
    restarted.load(new Map([["7", 900]]), Date.parse("2026-10-31T23:59:59Z"));
    expect(restarted.usedBy("7", november)).toBe(1);
  });
});

describe("the app's rate", () => {
  it("is as many events a minute as the most a key may be given", () => {
    expect(APP_RATE_PER_MINUTE).toBe(1200);
  });

  it("is refused for the project, to be retried in a minute", () => {
    expect(appRateRefusal()).toEqual({
      scope: "project",
      reason: "rate_limited",
      retryAfter: 60,
    });
    expect(
      rateLimitsHeader([{ categories: ["error"], refusal: appRateRefusal() }]),
    ).toBe("60:error:project:rate_limited");
  });
});
