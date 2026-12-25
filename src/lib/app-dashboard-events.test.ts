import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { app as appTable, issue } from "@/db/schema";
import { chartWindow } from "./app-dashboard";
import { eventFilter, freshIssues, readAppView } from "./app-dashboard-events";
import { appSchema } from "./app-schema";
import { createApp } from "./apps";
import type { ChClient } from "./clickhouse";
import { ensureOwnTeam } from "./teams";
import { testDb } from "./test-db";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

// Saturday 14 Nov 2026, 12:20 UTC.
const T = Date.UTC(2026, 10, 14, 12, 20);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

let handle: ReturnType<typeof testDb>;

beforeEach(() => {
  handle = testDb();
});

function sending() {
  ensureOwnTeam(handle.db, { id: "u1", name: "Owner" });
  const made = createApp(handle.db, "u1", { name: "Web" }, T);
  if ("error" in made) throw new Error(made.error);
  handle.db
    .update(appTable)
    .set({ firstEventAt: T - 3 * DAY, lastEventAt: T })
    .where(eq(appTable.id, made.app.id))
    .run();
  return handle.db
    .select()
    .from(appTable)
    .where(eq(appTable.id, made.app.id))
    .get()!;
}

let num = 0;
function issueAt(appId: string, firstSeen: number) {
  num++;
  handle.db
    .insert(issue)
    .values({
      id: `is-${num}`,
      appId,
      num,
      title: "Boom",
      firstSeen,
      lastSeen: firstSeen,
      createdAt: firstSeen,
      substatusAt: firstSeen,
    })
    .run();
}

describe("an app's new issues bar by bar", () => {
  it("counts each bar of the window and the window before it", () => {
    const a = sending();
    const other = createApp(handle.db, "u1", { name: "Api" }, T);
    if ("error" in other) throw new Error(other.error);
    // A day in 48 bars of half an hour.
    const win = chartWindow("24h", T);
    issueAt(a.id, win.from); // the first bar
    issueAt(a.id, win.from + 31 * MIN); // the second
    issueAt(a.id, T - MIN); // the newest
    issueAt(a.id, T - MIN);
    issueAt(a.id, win.from - 1); // the day before
    issueAt(a.id, win.from - DAY); // the day before's first moment
    issueAt(a.id, win.from - DAY - 1); // older: not counted
    issueAt(other.app.id, T - MIN); // another app's
    const fresh = freshIssues(handle.db, a.id, win);
    expect(fresh.bars).toHaveLength(48);
    expect(fresh.bars[0]).toBe(1);
    expect(fresh.bars[1]).toBe(1);
    expect(fresh.bars[47]).toBe(2);
    expect(fresh.bars.reduce((x, y) => x + y, 0)).toBe(4);
    expect(fresh.before).toBe(2);
  });

  it("is nothing for an app with no issue", () => {
    const a = sending();
    const fresh = freshIssues(handle.db, a.id, chartWindow("7d", T));
    expect(fresh.bars).toEqual(new Array(56).fill(0));
    expect(fresh.before).toBe(0);
  });
});

describe("an app's figures against the window before", () => {
  const pick = { range: "24h", env: null } as const;

  /** ClickHouse counting 9 events in the window and 5 in the one before. */
  function counting(): { ch: ChClient; asked: string[] } {
    const asked: string[] = [];
    const ch: ChClient = {
      async query<R>(sql: string, params: Record<string, unknown> = {}) {
        asked.push(sql);
        if (!sql.includes("sum(m) AS m")) return [] as R[];
        const before = Number(params.to) <= T - DAY;
        return [{ m: before ? "5" : "9" }] as R[];
      },
      async insert() {},
    };
    return { ch, asked };
  }

  it("reads the events before in one more query, and the new issues", async () => {
    const a = sending();
    issueAt(a.id, T - HOUR);
    issueAt(a.id, T - 30 * HOUR);
    const { ch, asked } = counting();
    const filter = eventFilter(appSchema(handle.db, a), {});
    const view = await readAppView(ch, handle.db, a, pick, filter, T);
    expect(view.events?.levels.total).toBe(9);
    expect(view.eventsBefore).toBe(5);
    expect(view.than).toBe("the day before");
    expect(view.counts.fresh).toBe(1);
    expect(view.fresh?.before).toBe(1);
    expect(view.fresh?.bars.reduce((x, y) => x + y, 0)).toBe(1);
    // The window before asks for its total alone: one statement more.
    expect(asked.filter((sql) => sql.includes("sum(m) AS m"))).toHaveLength(4);
  });

  it("keeps the events when only the window before is not read", async () => {
    const a = sending();
    const ch: ChClient = {
      async query<R>(sql: string, params: Record<string, unknown> = {}) {
        if (Number(params.to) <= T + DAY)
          throw new Error("connect ECONNREFUSED");
        return (sql.includes("sum(m) AS m") ? [{ m: "3" }] : []) as R[];
      },
      async insert() {},
    };
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const filter = eventFilter(appSchema(handle.db, a), {});
      const view = await readAppView(
        ch,
        handle.db,
        a,
        pick,
        filter,
        T + 2 * DAY,
      );
      expect(view.events?.levels.total).toBe(3);
      expect(view.eventsBefore).toBeNull();
      expect(said).toHaveBeenCalledTimes(1);
    } finally {
      said.mockRestore();
    }
  });

  it("asks for no window before that the server no longer keeps", async () => {
    const a = sending();
    const { ch, asked } = counting();
    const filter = eventFilter(appSchema(handle.db, a), {});
    // 90 days before 90 days is past every plan's keeping.
    const view = await readAppView(
      ch,
      handle.db,
      a,
      { range: "90d", env: null },
      filter,
      T,
    );
    expect(view.events).not.toBeNull();
    expect(view.eventsBefore).toBeNull();
    expect(asked.filter((sql) => sql.includes("sum(m) AS m"))).toHaveLength(3);
  });

  it("knows neither without ClickHouse, and no new issues of an app that sent nothing", async () => {
    const a = sending();
    const filter = eventFilter(appSchema(handle.db, a), {});
    const view = await readAppView(null, handle.db, a, pick, filter, T);
    expect(view.events).toBeNull();
    expect(view.eventsBefore).toBeNull();
    expect(view.fresh?.bars).toHaveLength(48);
    const quiet = { ...a, firstEventAt: null };
    expect(
      (await readAppView(null, handle.db, quiet, pick, filter, T)).fresh,
    ).toBeNull();
  });
});
