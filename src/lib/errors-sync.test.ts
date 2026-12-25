import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  app,
  appEnvironment,
  issue,
  issueActivity,
  issueHash,
  errorsSync,
  logsSetting,
  statusPage,
  user,
} from "@/db/schema";
import {
  createApp,
  revokeKey,
  addKey,
  setErrorsShare,
  setKeyProtection,
} from "./apps";
import type { ChClient, ChParams } from "./clickhouse";
import {
  applyGroups,
  BOX_CHECK_EVERY_MS,
  CLOCK_SKEW_WARN_MS,
  CLOCK_WARN_EVERY_MS,
  clickhouseNow,
  forgetBoxCheck,
  forgetClockWarning,
  FRESH_MS,
  keySnapshot,
  PROTECTION_COLUMNS,
  PULL_LAG_MS,
  PULL_MAX_MS,
  pullGroups,
  pullWindow,
  pushKeys,
  settleFresh,
  syncState,
  takeKeyPush,
  wantKeyPush,
  type GroupRow,
} from "./errors-sync";
import { onKeyPush } from "./key-push";
import { testDb } from "./test-db";

const T = Date.UTC(2026, 9, 7, 12);

let db: ReturnType<typeof testDb>["db"];
let sqlite: ReturnType<typeof testDb>["sqlite"];

function setup() {
  const handle = testDb();
  // Some of what is asked reads the process's own handle.
  (globalThis as { __statossDb?: unknown }).__statossDb = handle;
  db = handle.db;
  sqlite = handle.sqlite;
  db.insert(user)
    .values({ id: "u2", name: "Customer", email: "customer@example.com" })
    .run();
  db.insert(statusPage)
    .values({ id: "p2", userId: "u2", name: "Theirs", slug: "theirs" })
    .run();
}

function made(r: ReturnType<typeof createApp>) {
  if ("error" in r) throw new Error(r.error);
  return r;
}

function group(over: Partial<GroupRow> = {}): GroupRow {
  return {
    app_num: 1,
    hash: "18446744073709551615",
    first: T,
    last: T + 1000,
    received: T + 1000,
    count: 3,
    title: "TypeError: x is undefined",
    culprit: "loadCart (lib/cart.ts)",
    level: "error",
    type: "error",
    platform: "node",
    environments: ["production"],
    release: "",
    firstRelease: "",
    ...over,
  };
}

/** A stand-in ClickHouse that records inserts and answers one query. */
function fakeCh(answer: unknown[] = []) {
  const inserts: { table: string; rows: readonly object[] }[] = [];
  const queries: { sql: string; params?: ChParams }[] = [];
  const ch: ChClient = {
    async query<T>(sql: string, params?: ChParams) {
      queries.push({ sql, params });
      return answer as T[];
    },
    async insert(table, rows) {
      inserts.push({ table, rows });
    },
  };
  return { ch, inserts, queries };
}

beforeEach(() => {
  forgetClockWarning();
  forgetBoxCheck();
  setup();
});

describe("keySnapshot", () => {
  it("holds every team's live keys, with the server's quota and retention", () => {
    const mine = made(createApp(db, "u1", { name: "Web" }, T));
    const second = addKey(db, mine.app, "CI", T + 1);
    if ("error" in second) throw new Error(second.error);
    expect(revokeKey(db, mine.app, second.key, T + 2)).toBeNull();
    const theirs = made(createApp(db, "u2", { name: "Theirs" }, T));
    vi.stubEnv("ERRORS_PER_MONTH", "500000");
    vi.stubEnv("ERROR_RETENTION_DAYS", "60");
    const rows = keySnapshot(db, 42);
    vi.unstubAllEnvs();
    expect(rows.map((r) => [r.team_id, r.key]).sort()).toEqual([
      ["u1", mine.key],
      ["u2", theirs.key],
    ]);
    expect(rows.filter((r) => r.team_id === "u1")).toEqual([
      {
        snapshot: 42,
        key: mine.key,
        app_num: mine.app.num,
        app_id: mine.app.id,
        team_id: "u1",
        monthly_quota: 500_000,
        retention_days: 60,
        rate_per_minute: 1_200,
        allowed_origins: [],
        // The team's only app: its share guards nothing, so it is all.
        app_quota_share: 100,
        logs_on: 1,
        logs_daily_bytes: 1024 ** 3,
        logs_retention_days: 14,
      },
    ]);
  });

  it("carries the team's own logs cap and retention", () => {
    made(createApp(db, "u1", { name: "Web" }, T));
    db.insert(logsSetting)
      .values({
        teamId: "u1",
        dailyCapBytes: 5 * 1024 ** 3,
        retentionDays: 30,
        updatedAt: T,
      })
      .run();
    const [row] = keySnapshot(db, 1);
    expect(row).toMatchObject({
      logs_on: 1,
      logs_daily_bytes: 5 * 1024 ** 3,
      logs_retention_days: 30,
    });
  });

  it("carries every key's own rate and websites, and its app's share of the month", () => {
    const web = made(createApp(db, "u1", { name: "Web" }, T));
    const shop = made(createApp(db, "u1", { name: "Shop" }, T + 1));
    const site = addKey(db, web.app, "Site", T + 2, {
      allowedWebsites: ["widgets.example", "*.widgets.example"],
      ratePerMinute: 300,
    });
    if ("error" in site) throw new Error(site.error);
    const old = addKey(db, web.app, "Old", T + 3, { ratePerMinute: 50 });
    if ("error" in old) throw new Error(old.error);
    expect(revokeKey(db, web.app, old.key, T + 4)).toBeNull();
    expect(setErrorsShare(db, shop.app, 25)).toBeNull();
    const rows = Object.fromEntries(keySnapshot(db, 1).map((r) => [r.key, r]));
    // Defaults for the keys and apps that set nothing: any website, today's
    // rate, and half of the team's month.
    expect(rows[web.key]).toMatchObject({
      allowed_origins: [],
      rate_per_minute: 1_200,
      app_quota_share: 50,
    });
    expect(rows[site.key]).toMatchObject({
      allowed_origins: ["widgets.example", "*.widgets.example"],
      rate_per_minute: 300,
      app_quota_share: 50,
    });
    expect(rows[shop.key]).toMatchObject({
      allowed_origins: [],
      rate_per_minute: 1_200,
      app_quota_share: 25,
    });
    // A revoked key is not pushed at all.
    expect(rows[old.key]).toBeUndefined();
  });
});

describe("pushKeys", () => {
  it("writes the keys, then the snapshot's own row, even with no keys", async () => {
    const { ch, inserts } = fakeCh();
    expect(await pushKeys(ch, db, 7)).toBe(0);
    made(createApp(db, "u1", { name: "Web" }, T));
    expect(await pushKeys(ch, db, 8)).toBe(1);
    expect(inserts.map((i) => [i.table, i.rows.length])).toEqual([
      ["errors.app_keys", 0],
      ["errors.app_keys_snapshots", 1],
      ["errors.app_keys", 1],
      ["errors.app_keys_snapshots", 1],
    ]);
    expect(inserts[3].rows).toEqual([{ snapshot: 8, rows: 1 }]);
  });

  it("pushes each key's websites and rate and its app's share", async () => {
    const { ch, inserts } = fakeCh();
    const web = made(createApp(db, "u1", { name: "Web" }, T));
    setKeyProtection(db, web.app, web.key, {
      allowedWebsites: ["widgets.example"],
      ratePerMinute: 100,
    });
    setErrorsShare(db, web.app, 10);
    // Alone, the app may use the whole quota whatever its share says.
    await pushKeys(ch, db, 9);
    expect(inserts[0].rows).toMatchObject([
      {
        key: web.key,
        rate_per_minute: 100,
        allowed_origins: ["widgets.example"],
        app_quota_share: 100,
      },
    ]);
    // Beside another app, its share holds; the other keeps the default.
    const api = made(createApp(db, "u1", { name: "API" }, T));
    await pushKeys(ch, db, 10);
    const pushed = inserts.filter((i) => i.table === "errors.app_keys").at(-1)
      ?.rows as Array<{ key: string; app_quota_share: number }>;
    expect(pushed.find((r) => r.key === web.key)?.app_quota_share).toBe(10);
    expect(pushed.find((r) => r.key === api.key)?.app_quota_share).toBe(50);
  });

  describe("on a box whose schema is behind", () => {
    const warning = /lacks the columns for allowed websites/;

    it("says so, once an hour, and still pushes", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      // errors.app_keys has neither of the two columns.
      const { ch, inserts } = fakeCh([{ n: "0" }]);
      made(createApp(db, "u1", { name: "Web" }, T));
      expect(await pushKeys(ch, db, T)).toBe(1);
      expect(inserts.map((i) => i.table)).toEqual([
        "errors.app_keys",
        "errors.app_keys_snapshots",
      ]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toMatch(warning);
      await pushKeys(ch, db, T + 60_000);
      expect(warn).toHaveBeenCalledTimes(1);
      await pushKeys(ch, db, T + BOX_CHECK_EVERY_MS);
      expect(warn).toHaveBeenCalledTimes(2);
      warn.mockRestore();
    });

    it("is quiet when both columns are there, or when ClickHouse cannot say", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      made(createApp(db, "u1", { name: "Web" }, T));
      const { ch } = fakeCh([{ n: "2" }]);
      await pushKeys(ch, db, T);
      forgetBoxCheck();
      const failing: ChClient = {
        async query() {
          throw new Error("ClickHouse answered 500");
        },
        async insert() {},
      };
      expect(await pushKeys(failing, db, T + 1)).toBe(1);
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it("asks which columns by name, from the box's own system tables", async () => {
      const { ch, queries } = fakeCh([{ n: "2" }]);
      await pushKeys(ch, db, T);
      expect(queries[0].sql).toMatch(/FROM system\.columns/);
      expect(queries[0].params).toEqual({ names: PROTECTION_COLUMNS });
      expect(PROTECTION_COLUMNS).toEqual([
        "allowed_origins",
        "app_quota_share",
      ]);
    });
  });

  it("is asked for once, across copies of the module", () => {
    expect(takeKeyPush()).toBe(false);
    wantKeyPush();
    expect(takeKeyPush()).toBe(true);
    expect(takeKeyPush()).toBe(false);
  });

  it("starts the scheduler's errors run at once, after the caller's own writes", async () => {
    const run = vi.fn(() => takeKeyPush());
    onKeyPush(run);
    try {
      wantKeyPush();
      expect(run).not.toHaveBeenCalled();
      await new Promise((r) => setTimeout(r, 0));
      expect(run).toHaveBeenCalledTimes(1);
      expect(run.mock.results[0].value).toBe(true);
    } finally {
      onKeyPush(undefined);
    }
  });
});

describe("applyGroups", () => {
  it("makes an issue per new hash, numbered per app, and sets the app's first event", () => {
    const a = made(createApp(db, "u1", { name: "Web" }, T)).app;
    const r = applyGroups(
      db,
      [
        group({ app_num: a.num, hash: "1" }),
        group({ app_num: a.num, hash: "2", level: "warning", first: T - 5000 }),
      ],
      T + 2000,
    );
    expect(r).toMatchObject({ made: 2, updated: 0, regressed: 0 });
    const issues = db.select().from(issue).orderBy(issue.num).all();
    // Each group says which issue it went to, for the alert rules.
    expect(r.touched).toEqual(
      issues.map((i, n) => ({
        issueId: i.id,
        appId: a.id,
        appNum: a.num,
        hash: String(n + 1),
        made: true,
        regressed: false,
      })),
    );
    expect(issues.map((i) => [i.num, i.priority, i.substatus])).toEqual([
      [1, "high", "new"],
      [2, "medium", "new"],
    ]);
    expect(db.select().from(issueHash).all()).toHaveLength(2);
    expect(
      db.select({ kind: issueActivity.kind }).from(issueActivity).all(),
    ).toEqual([{ kind: "first-seen" }, { kind: "first-seen" }]);
    const after = db.select().from(app).where(eq(app.id, a.id)).get()!;
    expect([after.firstEventAt, after.lastEventAt]).toEqual([
      T - 5000,
      T + 1000,
    ]);
    expect(db.select().from(appEnvironment).all()).toMatchObject([
      { appId: a.id, name: "production" },
    ]);
  });

  it("moves a known issue on, and a later event after a resolve regresses it", () => {
    const a = made(createApp(db, "u1", { name: "Web" }, T)).app;
    applyGroups(db, [group({ app_num: a.num })], T);
    const id = db.select().from(issue).get()!.id;
    db.update(issue)
      .set({ status: "resolved", resolvedAt: T + 5000 })
      .where(eq(issue.id, id))
      .run();
    // Events that arrived before the resolve, read late: no regression.
    applyGroups(
      db,
      [
        group({
          app_num: a.num,
          first: T + 2000,
          last: T + 4000,
          received: T + 4000,
          count: 2,
        }),
      ],
      T + 6000,
    );
    let it = db.select().from(issue).where(eq(issue.id, id)).get()!;
    expect([it.status, it.timesSeen, it.lastSeen]).toEqual([
      "resolved",
      5,
      T + 4000,
    ]);
    // An event that arrived after the resolve, though its own clock says
    // earlier: the app's clock runs slow, and it still regresses.
    const r = applyGroups(
      db,
      [
        group({
          app_num: a.num,
          first: T + 3000,
          last: T + 3000,
          received: T + 9000,
          count: 1,
        }),
      ],
      T + 10_000,
    );
    expect(r.regressed).toBe(1);
    expect(r.touched).toMatchObject([
      { issueId: id, made: false, regressed: true },
    ]);
    it = db.select().from(issue).where(eq(issue.id, id)).get()!;
    expect([it.status, it.substatus, it.resolvedAt]).toEqual([
      "unresolved",
      "regressed",
      null,
    ]);
  });

  it("opens an archive that ran out, keeps one for good, and keeps a priority a person set", () => {
    const a = made(createApp(db, "u1", { name: "Web" }, T)).app;
    applyGroups(
      db,
      [
        group({ app_num: a.num, hash: "1" }),
        group({ app_num: a.num, hash: "2" }),
      ],
      T,
    );
    const [one, two] = db.select().from(issue).orderBy(issue.num).all();
    db.update(issue)
      .set({ status: "archived", archivedUntil: T + 1000 })
      .where(eq(issue.id, one.id))
      .run();
    db.update(issue)
      .set({ status: "archived", priority: "low", prioritySet: true })
      .where(eq(issue.id, two.id))
      .run();
    applyGroups(
      db,
      [
        group({ app_num: a.num, hash: "1", last: T + 5000 }),
        group({ app_num: a.num, hash: "2", last: T + 5000, level: "fatal" }),
      ],
      T + 6000,
    );
    const [o, t] = db.select().from(issue).orderBy(issue.num).all();
    expect([o.status, o.substatus]).toEqual(["unresolved", "ongoing"]);
    expect([t.status, t.priority, t.level]).toEqual([
      "archived",
      "low",
      "fatal",
    ]);
  });

  it("skips groups of an app that is gone", () => {
    expect(applyGroups(db, [group({ app_num: 999 })], T)).toEqual({
      made: 0,
      updated: 0,
      regressed: 0,
      touched: [],
    });
  });
});

describe("settleFresh", () => {
  it("turns new and regressed into ongoing a week on", () => {
    const a = made(createApp(db, "u1", { name: "Web" }, T)).app;
    applyGroups(db, [group({ app_num: a.num })], T);
    expect(settleFresh(db, T + FRESH_MS - 1)).toBe(0);
    expect(settleFresh(db, T + FRESH_MS + 1)).toBe(1);
    expect(db.select().from(issue).get()!.substatus).toBe("ongoing");
  });
});

describe("settleFresh's index", () => {
  it("is read through issue_substatus_idx, not by scanning every issue", () => {
    const plan = sqlite
      .prepare(
        `EXPLAIN QUERY PLAN UPDATE issue SET substatus = 'ongoing', substatus_at = 5
         WHERE substatus IN ('new', 'regressed') AND substatus_at < 3`,
      )
      .all() as { detail: string }[];
    expect(plan.map((p) => p.detail).join("\n")).toContain(
      "issue_substatus_idx",
    );
  });
});

describe("pullWindow", () => {
  it("reads up to the lag behind ClickHouse's clock, all of it the first time", () => {
    expect(pullWindow(db, T)).toEqual({ from: 0, to: T - PULL_LAG_MS });
  });

  it("reads at most an hour of inserted time, so a stall is caught up in pieces", async () => {
    const { ch, queries } = fakeCh([]);
    // The cursor is three hours behind ClickHouse's clock.
    db.insert(errorsSync).values({ id: 1, receivedUpTo: T }).run();
    const chNow = T + 3 * 60 * 60_000;
    expect(pullWindow(db, chNow)).toEqual({ from: T, to: T + PULL_MAX_MS });
    await pullGroups(ch, db, chNow);
    await pullGroups(ch, db, chNow);
    await pullGroups(ch, db, chNow);
    expect(queries.map((q) => q.params)).toEqual([
      { from: T, to: T + PULL_MAX_MS },
      { from: T + PULL_MAX_MS, to: T + 2 * PULL_MAX_MS },
      { from: T + 2 * PULL_MAX_MS, to: chNow - PULL_LAG_MS },
    ]);
    // Caught up: nothing is due until the lag has passed again.
    expect(pullWindow(db, chNow)).toBeNull();
    expect(syncState(db)?.receivedUpTo).toBe(chNow - PULL_LAG_MS);
  });
});

describe("clickhouseNow", () => {
  function clockOf(at: number) {
    return fakeCh([{ now: String(at) }]);
  }

  it("returns ClickHouse's clock", async () => {
    const { ch, queries } = clockOf(T + 2_000);
    expect(await clickhouseNow(ch, T)).toBe(T + 2_000);
    expect(queries[0].sql).toContain("now64(3)");
  });

  it("warns when the clocks are more than 5 seconds apart, once an hour at most", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // Within the limit: quiet.
    await clickhouseNow(clockOf(T + CLOCK_SKEW_WARN_MS).ch, T);
    expect(warn).not.toHaveBeenCalled();
    // The errors box 20 seconds behind: one warning, naming the gap.
    expect(await clickhouseNow(clockOf(T - 20_000).ch, T)).toBe(T - 20_000);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("20 s behind");
    // Again a minute later, or 59 minutes later: still the same hour.
    await clickhouseNow(clockOf(T + 60_000 - 20_000).ch, T + 60_000);
    await clickhouseNow(clockOf(T + 59 * 60_000 + 20_000).ch, T + 59 * 60_000);
    expect(warn).toHaveBeenCalledTimes(1);
    // An hour on, ahead this time.
    await clickhouseNow(
      clockOf(T + CLOCK_WARN_EVERY_MS + 9_000).ch,
      T + CLOCK_WARN_EVERY_MS,
    );
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[1][0]).toContain("9 s ahead");
    warn.mockRestore();
  });

  it("refuses an answer that is no time", async () => {
    await expect(clickhouseNow(fakeCh([]).ch, T)).rejects.toThrow(
      "did not tell the time",
    );
  });
});

describe("syncState", () => {
  it("is null before the sync has run, then holds the key push and the cursor", async () => {
    expect(syncState(db)).toBeNull();
    const { ch } = fakeCh([]);
    await pushKeys(ch, db, T);
    expect(syncState(db)).toEqual({ keysPushedAt: T, receivedUpTo: 0 });
    await pullGroups(ch, db, T + 60_000);
    expect(syncState(db)).toEqual({
      keysPushedAt: T,
      receivedUpTo: T + 60_000 - PULL_LAG_MS,
    });
  });
});

describe("pullGroups", () => {
  it("reads up to the lag, applies, and moves the cursor", async () => {
    const a = made(createApp(db, "u1", { name: "Web" }, T)).app;
    const { ch, queries } = fakeCh([
      {
        app_num: a.num,
        hash: "77",
        first: String(T),
        last: String(T + 10),
        rcv: String(T + 20),
        n: "4",
        title: "Error: boom",
        culprit: "main (index.ts)",
        lvl: "warning",
        slevel: "warning",
        type: "error",
        platform: "node",
        envs: ["staging"],
      },
    ]);
    // This box's clock is 7 seconds ahead of ClickHouse's: the pull reads
    // by ClickHouse's.
    const r = await pullGroups(ch, db, T + 67_000, T + 60_000);
    expect(r).toMatchObject({ groups: 1, made: 1 });
    expect(queries[0].params).toEqual({ from: 0, to: T + 45_000 });
    const next = await pullGroups(ch, db, T + 61_000);
    expect(queries[1].params).toEqual({ from: T + 45_000, to: T + 46_000 });
    // The same group again moves the issue on rather than making another.
    expect(next).toMatchObject({ made: 0, updated: 1 });
    expect(db.select().from(issue).get()).toMatchObject({
      timesSeen: 8,
      level: "warning",
      priority: "medium",
    });
  });
});
