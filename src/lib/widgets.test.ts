import { beforeEach, describe, expect, it } from "vitest";
import { appRelease, issue, type App } from "@/db/schema";
import { issueCounts, releaseMarkers } from "./app-dashboard";
import { createApp } from "./apps";
import type { ChClient, ChParams } from "./clickhouse";
import { ensureOwnTeam } from "./teams";
import { testDb } from "./test-db";
import {
  EMPTY_QUERY,
  WidgetError,
  readWidgetQuery,
  runWidget,
  widgetApps,
} from "./widgets";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const T = Date.UTC(2026, 9, 8, 12);
let db: ReturnType<typeof testDb>["db"];
let web: App;

beforeEach(() => {
  db = testDb().db;
  ensureOwnTeam(db, { id: "u1", name: "Owner" });
  const made = createApp(db, "u1", { name: "Web" }, T);
  if ("error" in made) throw new Error(made.error);
  web = made.app;
});

describe("readWidgetQuery", () => {
  it("fills what is left out and drops what it does not know", () => {
    expect(readWidgetQuery({ groupBy: "level", extra: 1 })).toEqual({
      ...EMPTY_QUERY,
      groupBy: "level",
    });
    expect(readWidgetQuery({})).toMatchObject({
      measure: "events",
      groupBy: "none",
    });
  });

  it("refuses what cannot run", () => {
    for (const [raw, message] of [
      [null, "A widget's query must be an object."],
      [{ measure: "bytes" }, "measure is events, users or logs."],
      [{ groupBy: "page" }, "groupBy is one of"],
      [{ groupBy: "field" }, "Grouping by a field needs the field."],
      [{ levels: "error" }, "levels must be a list of words."],
      [{ fields: [{ key: "a" }] }, "Each field has a key and a value."],
      [{ apps: Array(51).fill("x") }, "apps names at most 50."],
    ] as const) {
      expect(() => readWidgetQuery(raw), String(message)).toThrow(WidgetError);
      expect(() => readWidgetQuery(raw)).toThrow(message);
    }
  });
});

describe("widgetApps", () => {
  it("reads only the team's apps, or the chosen ones when none are named", () => {
    const other = createApp(db, "u1", { name: "Api" }, T);
    if ("error" in other) throw new Error(other.error);
    const q = readWidgetQuery({ apps: [web.id, "theirs"] });
    expect(widgetApps(db, "u1", q, []).map((a) => a.id)).toEqual([web.id]);
    expect(widgetApps(db, "u2", q, [])).toEqual([]);
    expect(
      widgetApps(db, "u1", EMPTY_QUERY, [other.app.id]).map((a) => a.name),
    ).toEqual(["Api"]);
  });
});

describe("runWidget", () => {
  it("asks for nothing without apps, and binds every value", async () => {
    const asked: { sql: string; params: ChParams }[] = [];
    const ch: ChClient = {
      async query<R>(sql: string, params?: ChParams) {
        asked.push({ sql, params: params ?? {} });
        return [{ m: "3" }] as R[];
      },
      async insert() {},
    };
    const ctx = { apps: [], env: null, from: T - 3_600_000, to: T };
    expect((await runWidget(ch, db, ctx, EMPTY_QUERY)).total).toBe(0);
    expect(asked).toEqual([]);
    const r = await runWidget(
      ch,
      db,
      { ...ctx, apps: [web] },
      readWidgetQuery({
        text: "x'); DROP",
        fields: [{ key: "k", value: "v'" }],
      }),
    );
    expect(r.total).toBe(3);
    expect(asked[0].sql).not.toContain("DROP");
    expect(asked[0].sql).not.toContain("v'");
    expect(asked[0].params).toMatchObject({ text: "x'); DROP", wfv0: "v'" });
  });

  it("reads an events widget's search as Explore does, and refuses what Explore refuses", async () => {
    const asked: { sql: string; params: ChParams }[] = [];
    const ch: ChClient = {
      async query<R>(sql: string, params?: ChParams) {
        asked.push({ sql, params: params ?? {} });
        return [{ m: "2" }] as R[];
      },
      async insert() {},
    };
    const ctx = { apps: [web], env: null, from: T - 3_600_000, to: T };
    await runWidget(
      ch,
      db,
      ctx,
      readWidgetQuery({ search: "-healthz level:error a OR b" }),
    );
    expect(asked[0].sql).toContain(
      "NOT (positionCaseInsensitiveUTF8(title, {ws0:String}) > 0",
    );
    expect(asked[0].sql).toContain("has({wlv0:Array(String)}, lvl)");
    expect(asked[0].params).toMatchObject({
      ws0: "healthz",
      ws1: "a",
      ws2: "b",
      wlv0: ["error"],
    });
    await expect(
      runWidget(ch, db, ctx, readWidgetQuery({ search: "is:unresolved" })),
    ).rejects.toThrow("search: is: is for Issues.");
  });
});

describe("the app dashboard's own counts", () => {
  it("marks releases first seen in the range and counts issues", () => {
    db.insert(appRelease)
      .values([
        {
          id: "r1",
          appId: web.id,
          version: "1.0",
          firstSeen: T - 7_200_000,
          createdAt: T,
        },
        {
          id: "r2",
          appId: web.id,
          version: "1.1",
          firstSeen: T - 600_000,
          createdAt: T,
        },
        {
          id: "r3",
          appId: web.id,
          version: "1.2",
          firstSeen: null,
          createdAt: T,
        },
      ])
      .run();
    expect(releaseMarkers(db, [web], T - 3_600_000, T)).toEqual([
      { version: "1.1", at: T - 600_000 },
    ]);
    db.insert(issue)
      .values([
        {
          id: "i1",
          appId: web.id,
          num: 1,
          title: "a",
          firstSeen: T - 60_000,
          lastSeen: T,
          createdAt: T,
        },
        {
          id: "i2",
          appId: web.id,
          num: 2,
          title: "b",
          firstSeen: T - 9e6,
          lastSeen: T,
          createdAt: T,
          status: "resolved",
        },
      ])
      .run();
    expect(issueCounts(db, [web], T - 3_600_000)).toEqual({
      fresh: 1,
      unresolved: 1,
    });
  });
});
