import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { issue, issueHash, type App } from "@/db/schema";
import {
  READ_MEMORY,
  clickhouse,
  setClickHouseForTests,
  type ChClient,
} from "./clickhouse";
import { tagSummaries } from "./issue-events";
import { testDb } from "./test-db";
import {
  EMPTY_QUERY,
  runAppLevels,
  runCategoryIssues,
  runWidget,
} from "./widgets";

/**
 * The reads' server-side limits, the stored own level and category, and the
 * grouped queries that replace many, against a real ClickHouse. Skipped
 * unless CLICKHOUSE_TEST_URL is set (see clickhouse.live.test.ts).
 */

const url = process.env.CLICKHOUSE_TEST_URL;

const T = Date.now();
const MIN = 60_000;
/** App numbers no other live test uses. */
const A = 41;
const B = 42;
const C = 43;

const SCHEMA = readFileSync("intake/schema.sql", "utf8")
  .replace(/--.*$/gm, "")
  .split(";")
  .map((s) => s.trim())
  .filter((s) => s !== "");

async function applySchema(ch: ChClient) {
  for (const statement of SCHEMA) await ch.query(statement);
}

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

/**
 * A DateTime64(3) as text. Since 26.8 a bare number in JSONEachRow is read
 * as seconds, not as milliseconds.
 */
function ms3(ms: number): string {
  return new Date(ms).toISOString().slice(0, 23).replace("T", " ");
}

let serial = 1;
function ev(app: number, hash: string, over: Record<string, unknown> = {}) {
  const n = serial++;
  return {
    app_num: app,
    event_id: uuid(app * 1_000_000 + n),
    group_hash: hash,
    ts: ms3(T - n * 1000),
    received: ms3(T),
    level: "error",
    type: "error",
    platform: "node",
    environment: "production",
    release: "web@1.0.0",
    title: `Error ${hash}`,
    culprit: "",
    message: "",
    exception_type: "Error",
    handled: 0,
    user_key: `id:${n % 4}`,
    tags: {},
    sdk_name: "sentry.javascript.node",
    sdk_version: "10.0.0",
    retention_days: 30,
    body: "{}",
    ...over,
  };
}

const times = <T>(n: number, make: () => T): T[] =>
  Array.from({ length: n }, make);

async function until(fn: () => Promise<boolean>, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((go) => setTimeout(go, 100));
  }
  return fn();
}

describe.skipIf(!url)("Every read's limits on the server", () => {
  let ch: ChClient;

  beforeAll(async () => {
    process.env.CLICKHOUSE_URL = url;
    process.env.CLICKHOUSE_USER = "default";
    setClickHouseForTests(undefined);
    ch = clickhouse()!;
    await applySchema(ch);
  });

  afterAll(async () => {
    await ch.query("DELETE FROM errors.events WHERE app_num = {a:UInt32}", {
      a: C,
    });
  });

  const running = async (comment: string): Promise<number> => {
    const [r] = await ch.query<{ n: string }>(
      "SELECT count() AS n FROM system.processes WHERE Settings['log_comment'] = {c:String}",
      { c: comment },
    );
    return Number(r.n);
  };

  /** About a minute of rows, one at a time. */
  const SLOW =
    "SELECT sleepEachRow(0.2) FROM numbers(300) SETTINGS max_block_size = 1";

  it("sends every read with 8 seconds, 1 GB, readonly = 2 and the cancel on close", async () => {
    const [s] = await ch.query<Record<string, string | number | boolean>>(
      `SELECT getSetting('max_execution_time') AS t, getSetting('max_memory_usage') AS m,
         getSetting('readonly') AS r,
         getSetting('cancel_http_readonly_queries_on_client_close') AS c`,
    );
    expect(s).toEqual({ t: 8, m: 1_000_000_000, r: 2, c: true });
    expect(READ_MEMORY).toBe(1_000_000_000);
    // Past the memory it is stopped (code 241), as logs read() answers too broad.
    const err = await ch
      .query("SELECT groupArray(toString(number)) FROM numbers(200000000)")
      .catch((e: unknown) => String(e));
    expect(err).toMatch(/Code: 241/);
  });

  it("stops a slow read on the server at its time limit", async () => {
    const comment = `limit-${Date.now()}`;
    const t0 = Date.now();
    const err = await ch
      .query(
        SLOW,
        {},
        { settings: { max_execution_time: 1, log_comment: comment } },
      )
      .catch((e: unknown) => String(e));
    expect(err).toMatch(/Code: 159/);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(await until(async () => (await running(comment)) === 0, 2000)).toBe(
      true,
    );
  });

  it("stops a read on the server when the client gives up on it", async () => {
    const comment = `gone-${Date.now()}`;
    // The server would let it run for 30 seconds; the client waits 600 ms.
    const asked = ch.query(
      SLOW,
      {},
      {
        settings: { max_execution_time: 30, log_comment: comment },
        timeoutMs: 600,
      },
    );
    const settled = asked.then(
      () => null,
      (err: unknown) => err,
    );
    expect(await until(async () => (await running(comment)) === 1, 3000)).toBe(
      true,
    );
    expect(await settled).not.toBeNull();
    expect(await until(async () => (await running(comment)) === 0, 3000)).toBe(
      true,
    );
  });

  it("would go on running without the setting, which is what it is there for", async () => {
    const comment = `kept-${Date.now()}`;
    await ch
      .query(
        SLOW,
        {},
        {
          settings: {
            max_execution_time: 30,
            log_comment: comment,
            cancel_http_readonly_queries_on_client_close: 0,
          },
          timeoutMs: 600,
        },
      )
      .catch(() => {});
    await new Promise((go) => setTimeout(go, 1200));
    try {
      expect(await running(comment)).toBe(1);
    } finally {
      await ch.query(
        `KILL QUERY WHERE Settings['log_comment'] = '${comment}' SYNC`,
      );
    }
    expect(await until(async () => (await running(comment)) === 0, 3000)).toBe(
      true,
    );
  });

  it("refuses a write sent as a read, and still inserts, deletes and changes tables", async () => {
    const err = await ch
      .query(
        `WITH ${C} AS x INSERT INTO errors.outcomes
           (app_num, minute, category, outcome, reason, quantity)
         SELECT x, now(), 'a', 'b', '', 1`,
      )
      .catch((e: unknown) => String(e));
    expect(err).toMatch(/Code: 164/);
    const [none] = await ch.query<{ n: string }>(
      "SELECT count() AS n FROM errors.outcomes WHERE app_num = {a:UInt32}",
      { a: C },
    );
    expect(none.n).toBe("0");
    // An insert goes through the client with no readonly.
    await ch.insert("errors.events", [ev(C, "4301")]);
    const [one] = await ch.query<{ n: string }>(
      "SELECT count() AS n FROM errors.events WHERE app_num = {a:UInt32}",
      { a: C },
    );
    expect(one.n).toBe("1");
    // And so does a statement that is no read: a delete, schema.sql again.
    await ch.query("DELETE FROM errors.events WHERE app_num = {a:UInt32}", {
      a: C,
    });
    await applySchema(ch);
  });

  it("lets a grouped read spill to disk past 500 MB, and a call set its own", async () => {
    const { GROUPED } = await import("./clickhouse");
    const [s] = await ch.query<{ b: string }>(
      "SELECT getSetting('max_bytes_before_external_group_by') AS b",
      {},
      GROUPED,
    );
    expect(Number(s.b)).toBe(500_000_000);
    // A group by far more keys than that setting lets it hold still answers.
    const rows = await ch.query<{ k: number; n: string }>(
      `SELECT number % 200000 AS k, count() AS n FROM numbers(1000000)
       GROUP BY k ORDER BY k LIMIT 2`,
      {},
      { settings: { max_bytes_before_external_group_by: 1_000_000 } },
    );
    expect(rows).toEqual([
      { k: 0, n: "5" },
      { k: 1, n: "5" },
    ]);
  });
});

describe.skipIf(!url)("The stored own level and category", () => {
  let ch: ChClient;

  beforeAll(async () => {
    process.env.CLICKHOUSE_URL = url;
    process.env.CLICKHOUSE_USER = "default";
    setClickHouseForTests(undefined);
    ch = clickhouse()!;
    await applySchema(ch);
  });

  afterAll(async () => {
    await applySchema(ch);
    await ch.query("DELETE FROM errors.events WHERE app_num = {a:UInt32}", {
      a: 44,
    });
  });

  it("takes them out of tags as a row is written, and never takes them from an insert", async () => {
    await ch.insert("errors.events", [
      ev(44, "4401", {
        tags: {
          "statoss.level": "payment",
          "statoss.category": "billing",
          browser: "Chrome",
        },
      }),
      ev(44, "4402", { tags: { browser: "Firefox" } }),
    ]);
    const rows = await ch.query<{ h: string; l: string; c: string }>(
      `SELECT toString(group_hash) AS h, own_level AS l, own_category AS c
       FROM errors.events WHERE app_num = 44 ORDER BY h`,
    );
    expect(rows).toEqual([
      { h: "4401", l: "payment", c: "billing" },
      { h: "4402", l: "", c: "" },
    ]);
    const [kind] = await ch.query<{ k: string; t: string }>(
      `SELECT groupArray(default_kind) AS k, groupArray(type) AS t FROM system.columns
       WHERE database = 'errors' AND table = 'events' AND name IN ('own_level', 'own_category')`,
    );
    expect(kind.k).toEqual(["MATERIALIZED", "MATERIALIZED"]);
    expect(kind.t).toEqual([
      "LowCardinality(String)",
      "LowCardinality(String)",
    ]);
  });

  it("is added to a table that has not got them, and reads them for the rows already there", async () => {
    try {
      await ch.query("ALTER TABLE errors.events DROP COLUMN own_level");
      await ch.query("ALTER TABLE errors.events DROP COLUMN own_category");
      await ch.insert("errors.events", [
        ev(44, "4403", {
          tags: { "statoss.level": "audit", "statoss.category": "security" },
        }),
      ]);
      // schema.sql, as setup.sh applies it, again and again.
      await applySchema(ch);
      await applySchema(ch);
      const rows = await ch.query<{ l: string; c: string }>(
        `SELECT own_level AS l, own_category AS c FROM errors.events
         WHERE app_num = 44 AND group_hash = 4403`,
      );
      expect(rows).toEqual([{ l: "audit", c: "security" }]);
    } finally {
      await applySchema(ch);
    }
  });

  it("reads an own level and category as the tags gave them, rows with and without columns alike", async () => {
    const { OWN_CATEGORY, OWN_LEVEL } = await import("./schema-sql");
    const rows = await ch.query<{
      h: string;
      lvl: string;
      cat: string;
      was_l: string;
      was_c: string;
    }>(
      `SELECT toString(group_hash) AS h, ${OWN_LEVEL} AS lvl, ${OWN_CATEGORY} AS cat,
         if(tags['statoss.level'] != '', tags['statoss.level'], level) AS was_l,
         tags['statoss.category'] AS was_c
       FROM errors.events WHERE app_num = 44 ORDER BY h`,
    );
    expect(rows.map((r) => [r.h, r.lvl, r.cat])).toEqual([
      ["4401", "payment", "billing"],
      ["4402", "error", ""],
      ["4403", "audit", "security"],
    ]);
    // What the columns give is what the tags gave before them.
    for (const r of rows) expect([r.lvl, r.cat]).toEqual([r.was_l, r.was_c]);
  });
});

describe.skipIf(!url)("Dashboards over real events", () => {
  let ch: ChClient;
  let handle: ReturnType<typeof testDb>;
  let web: App;
  let shop: App;
  const ctx = () => ({
    apps: [web],
    env: null,
    from: T - 60 * MIN,
    to: T + MIN,
  });

  /** An issue holding hashes, as the pull would make it. */
  function makeIssue(app: App, num: number, hashes: string[]): string {
    const id = `${app.slug}-live-${num}`;
    handle.db
      .insert(issue)
      .values({
        id,
        appId: app.id,
        num,
        title: `Issue ${num}`,
        firstSeen: T - MIN,
        lastSeen: T,
        createdAt: T,
      })
      .run();
    for (const groupHash of hashes)
      handle.db
        .insert(issueHash)
        .values({ appId: app.id, groupHash, issueId: id })
        .run();
    return id;
  }

  beforeAll(async () => {
    process.env.CLICKHOUSE_URL = url;
    process.env.CLICKHOUSE_USER = "default";
    process.env.BETTER_AUTH_SECRET ??=
      "a-test-secret-long-enough-for-better-auth";
    setClickHouseForTests(undefined);
    ch = clickhouse()!;
    await applySchema(ch);
    handle = testDb();
    (globalThis as { __statossDb?: unknown }).__statossDb = handle;
    const { ensureOwnTeam } = await import("./teams");
    ensureOwnTeam(handle.db, { id: "u1", name: "Owner" });
    const { createApp } = await import("./apps");
    const apps: App[] = [];
    for (let i = 1; i <= B; i++) {
      const made = createApp(handle.db, "u1", { name: `D${i}` }, T);
      if ("error" in made) throw new Error(made.error);
      apps.push(made.app);
    }
    web = apps[A - 1];
    shop = apps[B - 1];
    expect([web.num, shop.num]).toEqual([A, B]);
    await ch.query("DELETE FROM errors.events WHERE app_num IN (41, 42)");
    const cat = (c: string) => ({ "statoss.category": c });
    await ch.insert("errors.events", [
      // Billing: 4101 five times, 4102 three, 4103 once.
      ...times(5, () => ev(A, "4101", { tags: cat("billing") })),
      ...times(3, () => ev(A, "4102", { tags: cat("billing") })),
      ...times(1, () => ev(A, "4103", { tags: cat("billing") })),
      // Api: 4104 four times, and the issue of 4101 twice more.
      ...times(4, () => ev(A, "4104", { tags: cat("api") })),
      ...times(2, () => ev(A, "4101", { tags: cat("api") })),
      // No category, and an own level.
      ...times(7, () => ev(A, "4105")),
      ...times(2, () =>
        ev(A, "4106", {
          level: "warning",
          tags: { "statoss.level": "payment", ...cat("billing") },
        }),
      ),
      ...times(3, () => ev(B, "4201", { level: "fatal" })),
      ...times(4, () => ev(B, "4202", { level: "warning" })),
    ]);
    makeIssue(web, 1, ["4101", "4106"]);
    makeIssue(web, 2, ["4102"]);
    makeIssue(web, 3, ["4103"]);
    makeIssue(web, 4, ["4104"]);
    makeIssue(web, 5, ["4105"]);
    makeIssue(shop, 1, ["4201", "4202"]);
  });

  afterAll(async () => {
    await ch.query("DELETE FROM errors.events WHERE app_num IN (41, 42)");
  });

  it("gives each category its largest issues in one statement, as one widget per category does", async () => {
    const categories = ["billing", "api"];
    const together = await runCategoryIssues(
      ch,
      handle.db,
      ctx(),
      EMPTY_QUERY,
      categories,
      5,
    );
    for (const c of categories) {
      const alone = await runWidget(
        ch,
        handle.db,
        ctx(),
        { ...EMPTY_QUERY, groupBy: "issue", categories: [c] },
        { rows: true },
      );
      expect(together.get(c), c).toEqual(alone.rows.slice(0, 5));
    }
    // Issue 1 holds 4101 (5 billing, 2 api) and 4106 (2 billing).
    expect(together.get("billing")?.map((r) => [r.label, r.value])).toEqual([
      ["Issue 1", 7],
      ["Issue 2", 3],
      ["Issue 3", 1],
    ]);
    expect(together.get("api")?.map((r) => [r.label, r.value])).toEqual([
      ["Issue 4", 4],
      ["Issue 1", 2],
    ]);
  });

  it("keeps only a category's largest issues, and a filter on top of it", async () => {
    const one = await runCategoryIssues(
      ch,
      handle.db,
      ctx(),
      EMPTY_QUERY,
      ["billing"],
      1,
    );
    expect(one.get("billing")?.map((r) => r.label)).toEqual(["Issue 1"]);
    const staging = await runCategoryIssues(
      ch,
      handle.db,
      ctx(),
      { ...EMPTY_QUERY, text: "Error 4102" },
      ["billing", "api"],
      5,
    );
    expect(staging.get("billing")?.map((r) => [r.label, r.value])).toEqual([
      ["Issue 2", 3],
    ]);
    expect(staging.get("api")).toEqual([]);
  });

  it("gives every app its totals, users, levels and bars in three statements, as one widget per app does", async () => {
    const asked: string[] = [];
    const counting: ChClient = {
      query: (sql, params, options) => {
        asked.push(sql);
        return ch.query(sql, params, options);
      },
      insert: (t, r) => ch.insert(t, r),
    };
    const both = {
      apps: [web, shop],
      env: null,
      from: T - 60 * MIN,
      to: T + MIN,
    };
    const together = await runAppLevels(counting, handle.db, both, 12);
    expect(asked).toHaveLength(3);
    for (const a of [web, shop]) {
      const alone = {
        ...both,
        apps: [a],
      };
      const levels = await runWidget(
        ch,
        handle.db,
        alone,
        { ...EMPTY_QUERY, groupBy: "level" },
        { series: 12 },
      );
      const users = await runWidget(ch, handle.db, alone, {
        ...EMPTY_QUERY,
        measure: "users",
        groupBy: "none",
      });
      const mine = together.get(a.id)!;
      expect(mine.levels, a.name).toEqual(levels);
      expect(mine.users, a.name).toBe(users.total);
    }
    const w = together.get(web.id)!;
    expect(w.levels.total).toBe(24);
    // The own level counts as its own, apart from the Sentry level.
    expect(w.levels.rows.map((r) => [r.key, r.value]).sort()).toEqual([
      ["error", 22],
      ["payment", 2],
    ]);
    const s = together.get(shop.id)!;
    expect(s.levels.rows.map((r) => [r.key, r.value])).toEqual([
      ["warning", 4],
      ["fatal", 3],
    ]);
  });
});

describe.skipIf(!url)("An issue's tags over its newest events", () => {
  let ch: ChClient;
  const APP = 45;

  beforeAll(async () => {
    process.env.CLICKHOUSE_URL = url;
    process.env.CLICKHOUSE_USER = "default";
    setClickHouseForTests(undefined);
    ch = clickhouse()!;
    await applySchema(ch);
    await ch.query("DELETE FROM errors.events WHERE app_num = {a:UInt32}", {
      a: APP,
    });
    // 50,010 events a second apart, the oldest ten of another browser.
    await ch.query(
      `INSERT INTO errors.events
         (app_num, event_id, group_hash, ts, received, level, type, platform,
          environment, release, title, culprit, message, exception_type, handled,
          user_key, tags, sdk_name, sdk_version, retention_days, body)
       SELECT ${APP}, generateUUIDv4(), 4501,
         fromUnixTimestamp64Milli({t:Int64}) - toIntervalSecond(number),
         now64(3), 'error', 'error', 'node', 'production', 'r', 't', '', '',
         'Error', 0, '', map('browser', if(number >= 50000, 'Ancient', 'Chrome'),
                              'os', ['Linux', 'macOS'][1 + number % 2]),
         's', '1', 30, '{}'
       FROM numbers(50010)`,
      { t: T },
    );
  });

  afterAll(async () => {
    await ch.query("DELETE FROM errors.events WHERE app_num = {a:UInt32}", {
      a: APP,
    });
  });

  it("counts the newest 50,000 events only, and says nothing of older ones", async () => {
    const tags = await tagSummaries(ch, APP, ["4501"], T - 86_400_000);
    const browser = tags.find((t) => t.key === "browser")!;
    expect(browser.total).toBe(50_000);
    expect(browser.values).toEqual([{ value: "Chrome", count: 50_000 }]);
    const os = tags.find((t) => t.key === "os")!;
    expect(os.total).toBe(50_000);
    expect(os.values.map((v) => v.count)).toEqual([25_000, 25_000]);
  });

  it("counts every event of an issue with fewer", async () => {
    // From a point 20 seconds back: 21 events, all inside the sample.
    const tags = await tagSummaries(ch, APP, ["4501"], T - 20_000);
    expect(tags.find((t) => t.key === "browser")?.total).toBe(21);
  });
});
