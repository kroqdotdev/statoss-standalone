import { describe, expect, it } from "vitest";
import { MemoryStore } from "./fixtures/helpers.ts";
import { Keys } from "./keys.ts";
import { DailyBytes, Quotas, appCap } from "./limits.ts";
import { loadLogBytes, loadQuotas } from "./server.ts";

const T = Date.parse("2026-10-07T12:00:00Z");

/** ClickHouse as JSONEachRow gives it: 64-bit numbers in quotes. */
function store(
  snapshots: { snapshot: string; rows: number }[],
  keys: Record<string, unknown>[],
) {
  const s = new MemoryStore();
  s.rows = (sql, params) => {
    if (sql.includes("app_keys_snapshots"))
      return [...snapshots]
        .sort((a, b) => Number(b.snapshot) - Number(a.snapshot))
        .slice(0, 1);
    if (sql.includes("FROM errors.app_keys "))
      return keys.filter((k) => k.snapshot === params.snapshot);
    return [];
  };
  return s;
}

const row = (snapshot: string, key: string, app: number, team = "team_a") => ({
  snapshot,
  key,
  app_num: app,
  app_id: `app_${app}`,
  team_id: team,
  monthly_quota: 5000,
  retention_days: 30,
  rate_per_minute: 600,
  logs_on: 1,
  logs_daily_bytes: "1073741824",
  logs_retention_days: 7,
});

describe("Keys", () => {
  it("loads the newest snapshot's keys", async () => {
    const s = store(
      [
        { snapshot: "1791390000000", rows: 1 },
        { snapshot: "1791390060000", rows: 2 },
      ],
      [
        row("1791390000000", "old", 1),
        row("1791390060000", "AAAA", 7),
        row("1791390060000", "bbbb", 8, "team_b"),
      ],
    );
    const keys = new Keys();
    expect(keys.loaded).toBe(false);
    expect(await keys.poll(s, T)).toBe(true);
    expect(keys.snapshot).toBe("1791390060000");
    expect(keys.size).toBe(2);
    expect(keys.find("aaaa", 7)).toMatchObject({
      appNum: 7,
      teamId: "team_a",
      ratePerMinute: 600,
      logsOn: true,
      logsDailyBytes: 1024 ** 3,
      logsRetentionDays: 7,
    });
    expect(keys.byKeyOnly("aaaa")?.appNum).toBe(7);
    expect(keys.byKeyOnly("old")).toBeUndefined();
    expect(keys.find("aaaa", 8)).toBeUndefined();
    expect(keys.find("old", 1)).toBeUndefined();
    expect(keys.teamOf(8)).toBe("team_b");
    expect(keys.lastAnswer).toBe(T);
    // Unchanged: the keys are not read again.
    const selects = s.selects.length;
    expect(await keys.poll(s, T + 10_000)).toBe(false);
    expect(s.selects.length).toBe(selects + 1);
  });

  it("selects every column, so a table a release behind the image still answers", async () => {
    const s = store([{ snapshot: "7", rows: 1 }], [row("7", "a", 1)]);
    await new Keys().poll(s, T);
    expect(s.selects.join("\n")).toMatch(/SELECT \* FROM errors\.app_keys /);
  });

  it("reads a key's allowed websites and its app's share", async () => {
    const keys = new Keys();
    await keys.poll(
      store(
        [{ snapshot: "7", rows: 1 }],
        [
          {
            ...row("7", "a", 1),
            allowed_origins: ["Shop.Example", " *.shop.example ", "", 5],
            app_quota_share: 50,
          },
        ],
      ),
      T,
    );
    expect(keys.find("a", 1)).toMatchObject({
      allowedOrigins: ["shop.example", "*.shop.example"],
      appShare: 50,
    });
  });

  it("reads a row written before the columns as any website and no share of its own", async () => {
    const keys = new Keys();
    // The table lacks the columns.
    await keys.poll(store([{ snapshot: "7", rows: 1 }], [row("7", "a", 1)]), T);
    expect(keys.find("a", 1)).toMatchObject({
      allowedOrigins: [],
      appShare: 100,
      ratePerMinute: 600,
    });
  });

  it("waits for a snapshot whose keys are not all there yet", async () => {
    const keys = new Keys();
    expect(
      await keys.poll(
        store([{ snapshot: "5", rows: 2 }], [row("5", "a", 1)]),
        T,
      ),
    ).toBe(false);
    expect(keys.loaded).toBe(false);
  });

  it("takes a snapshot with no rows as no valid key", async () => {
    const keys = new Keys();
    await keys.poll(store([{ snapshot: "5", rows: 1 }], [row("5", "a", 1)]), T);
    expect(keys.size).toBe(1);
    await keys.poll(store([{ snapshot: "6", rows: 0 }], []), T);
    expect(keys.loaded).toBe(true);
    expect(keys.find("a", 1)).toBeUndefined();
  });

  it("keeps what it has when the table is empty", async () => {
    const keys = new Keys();
    await keys.poll(store([{ snapshot: "5", rows: 1 }], [row("5", "a", 1)]), T);
    await keys.poll(store([], []), T);
    expect(keys.find("a", 1)).toBeDefined();
  });
});

describe("loadQuotas", () => {
  it("sums the month's accepted errors and messages per team", async () => {
    const keys = new Keys();
    keys.use("1", [
      {
        key: "a",
        appNum: 7,
        appId: "x",
        teamId: "t1",
        monthlyQuota: 10,
        retentionDays: 30,
        ratePerMinute: 0,
        allowedOrigins: [],
        appShare: 100,
        logsOn: false,
        logsDailyBytes: 0,
        logsRetentionDays: 14,
      },
      {
        key: "b",
        appNum: 8,
        appId: "y",
        teamId: "t1",
        monthlyQuota: 10,
        retentionDays: 30,
        ratePerMinute: 0,
        allowedOrigins: [],
        appShare: 100,
        logsOn: false,
        logsDailyBytes: 0,
        logsRetentionDays: 14,
      },
    ]);
    const s = new MemoryStore();
    let params: Record<string, string> = {};
    s.rows = (_sql, p) => {
      params = p;
      return [
        { app_num: 7, n: "4" },
        { app_num: 8, n: "5" },
        { app_num: 9, n: "100" },
      ];
    };
    const quotas = new Quotas();
    await loadQuotas(s, keys, quotas, T);
    expect(params.start).toBe(
      String(Date.parse("2026-10-01T00:00:00Z") / 1000),
    );
    expect(s.selects[0]).toMatch(
      /outcome = 'accepted' AND category IN \('error', 'default'\)/,
    );
    expect(quotas.usedBy("t1", T)).toBe(9);
    expect(quotas.allows("t1", 10, T)).toBe(true);
    quotas.count("t1", T);
    expect(quotas.allows("t1", 10, T)).toBe(false);
  });

  const appKeys = () => {
    const keys = new Keys();
    const k = (key: string, appNum: number, team: string) => ({
      key,
      appNum,
      appId: `app_${appNum}`,
      teamId: team,
      monthlyQuota: 10,
      retentionDays: 30,
      ratePerMinute: 0,
      allowedOrigins: [],
      appShare: 50,
      logsOn: false,
      logsDailyBytes: 0,
      logsRetentionDays: 14,
    });
    keys.use("1", [k("a", 7, "t1"), k("b", 8, "t1"), k("c", 9, "t2")]);
    return keys;
  };

  it("restores each app's month after a restart, for its share of the team's quota", async () => {
    const s = new MemoryStore();
    s.rows = () => [
      { app_num: 7, n: "5" },
      { app_num: 8, n: "2" },
      { app_num: 9, n: "1" },
      // An app no live key names is not counted.
      { app_num: 99, n: "1000" },
    ];
    const quotas = new Quotas();
    const apps = new Quotas();
    await loadQuotas(s, appKeys(), quotas, T, apps);
    expect(quotas.usedBy("t1", T)).toBe(7);
    expect(apps.usedBy("7", T)).toBe(5);
    expect(apps.usedBy("8", T)).toBe(2);
    expect(apps.usedBy("9", T)).toBe(1);
    expect(apps.usedBy("99", T)).toBe(0);
    // App 7 is at its share (half of 10); app 8 is not.
    expect(apps.allows("7", appCap(10, 50), T)).toBe(false);
    expect(apps.allows("8", appCap(10, 50), T)).toBe(true);
  });

  it("only raises an app's count, and a reading from the month before does not count in the new one", async () => {
    const s = new MemoryStore();
    const apps = new Quotas();
    apps.count("7", T, 8);
    s.rows = () => [{ app_num: 7, n: "5" }];
    await loadQuotas(s, appKeys(), new Quotas(), T, apps);
    expect(apps.usedBy("7", T)).toBe(8);
    const november = Date.parse("2026-11-01T00:00:05Z");
    apps.count("7", november, 1);
    s.rows = () => [{ app_num: 7, n: "9999" }];
    await loadQuotas(
      s,
      appKeys(),
      new Quotas(),
      Date.parse("2026-10-31T23:59:59Z"),
      apps,
    );
    expect(apps.usedBy("7", november)).toBe(1);
  });

  it("still loads the team's quota where no app counts are asked for", async () => {
    const s = new MemoryStore();
    s.rows = () => [{ app_num: 7, n: "5" }];
    const quotas = new Quotas();
    await loadQuotas(s, appKeys(), quotas, T);
    expect(quotas.usedBy("t1", T)).toBe(5);
  });
});

describe("loadLogBytes", () => {
  it("sums today's accepted log bytes per team", async () => {
    const keys = new Keys();
    keys.use("1", [
      {
        key: "a",
        appNum: 7,
        appId: "x",
        teamId: "t1",
        monthlyQuota: 0,
        retentionDays: 30,
        ratePerMinute: 0,
        allowedOrigins: [],
        appShare: 100,
        logsOn: true,
        logsDailyBytes: 100,
        logsRetentionDays: 14,
      },
      {
        key: "b",
        appNum: 8,
        appId: "y",
        teamId: "t1",
        monthlyQuota: 0,
        retentionDays: 30,
        ratePerMinute: 0,
        allowedOrigins: [],
        appShare: 100,
        logsOn: true,
        logsDailyBytes: 100,
        logsRetentionDays: 14,
      },
    ]);
    const s = new MemoryStore();
    let params: Record<string, string> = {};
    s.rows = (_sql, p) => {
      params = p;
      return [
        { app_num: 7, n: "60" },
        { app_num: 8, n: "50" },
      ];
    };
    const daily = new DailyBytes();
    await loadLogBytes(s, keys, daily, T);
    expect(params.start).toBe(
      String(Date.parse("2026-10-07T00:00:00Z") / 1000),
    );
    expect(s.selects[0]).toMatch(
      /outcome = 'accepted' AND category = 'log_byte'/,
    );
    // Every reason alike.
    expect(s.selects[0]).not.toMatch(/reason/);
    expect(s.selects[0]).toMatch(/GROUP BY app_num /);
    expect(daily.usedBy("t1", T)).toBe(110);
    expect(daily.allows("t1", 100, T)).toBe(false);
  });
});
