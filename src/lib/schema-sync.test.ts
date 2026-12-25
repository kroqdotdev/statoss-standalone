import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import { app, issue, member, schemaItem, user, type App } from "@/db/schema";
import { applyChanges, readChanges } from "./app-schema";
import { createApp } from "./apps";
import type { ChClient, ChParams } from "./clickhouse";
import { applyGroups, type GroupRow } from "./errors-sync";
import { exploreEvents } from "./issue-events";
import { severityOf } from "./issue-alerts";
import {
  applyRules,
  applyRulesOrLater,
  forgetRereads,
  rereadChanged,
  rulesByNum,
} from "./schema-sync";
import { RULES_PER_QUERY } from "./schema-sql";
import { ensureOwnTeam, forgetMember } from "./teams";
import { testDb } from "./test-db";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
const T = Date.UTC(2026, 9, 8, 12);
const ME = { id: "u1", label: "owner@example.com", via: "dashboard" as const };

let db: ReturnType<typeof testDb>["db"];
let web: App;
let other: App;

function fresh(a: App): App {
  return db.select().from(app).where(eq(app.id, a.id)).get()!;
}

function group(over: Partial<GroupRow> = {}): GroupRow {
  return {
    app_num: web.num,
    hash: "1",
    first: T,
    last: T,
    received: T,
    count: 1,
    title: "Boom",
    culprit: "",
    level: "error",
    type: "error",
    platform: "node",
    environments: [],
    release: "",
    firstRelease: "",
    ...over,
  };
}

beforeEach(() => {
  forgetRereads();
  const handle = testDb();
  globals.__statossDb = handle;
  db = handle.db;
  ensureOwnTeam(db, { id: "u1", name: "Owner" });
  const a = createApp(db, "u1", { name: "Web" }, T);
  const b = createApp(db, "u1", { name: "Api" }, T);
  if ("error" in a || "error" in b) throw new Error("no app");
  web = a.app;
  other = b.app;
  applyChanges(
    db,
    web,
    readChanges([
      {
        op: "add_rule",
        rule: { subject: "logger", value: "payments", category: "billing" },
      },
    ]),
    ME,
    T,
  );
});

describe("rules in the pull", () => {
  it("asks only for apps with rules, and sets what ClickHouse read", async () => {
    const asked: ChParams[] = [];
    const ch: ChClient = {
      async query<R>(_sql: string, params?: ChParams) {
        asked.push(params ?? {});
        return [
          { app_num: web.num, hash: "1", lvl: "error", cat: "billing" },
        ] as R[];
      },
      async insert() {},
    };
    const groups = [group(), group({ app_num: other.num })];
    await applyRules(ch, db, groups, { from: 0, to: T });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ apps: [web.num], src0: "billing" });
    expect(groups.map((g) => g.category ?? "")).toEqual(["billing", ""]);
    expect([...rulesByNum(db, [web.num, other.num]).keys()]).toEqual([web.num]);
  });

  it("leaves groups as sent when ClickHouse fails, and reads the app again later", async () => {
    const failing: ChClient = {
      async query() {
        throw new Error("down");
      },
      async insert() {},
    };
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    db.update(app).set({ rulesRead: 1 }).where(eq(app.id, web.id)).run();
    const groups = [group()];
    await applyRulesOrLater(failing, db, groups, { from: 0, to: T });
    expect(groups[0].category).toBeUndefined();
    expect(fresh(web).rulesRead).toBe(fresh(web).rulesVersion - 1);
    applyGroups(db, groups, T);
    // The re-read sets the issue's category from the rules.
    const ch: ChClient = {
      async query<R>() {
        return [
          { hash: "1", lvl: "error", cat: "billing", last: String(T) },
        ] as R[];
      },
      async insert() {},
    };
    await rereadChanged(ch, db);
    expect(db.select().from(issue).get()?.category).toBe("billing");
    expect(fresh(web).rulesRead).toBe(fresh(web).rulesVersion);
    spy.mockRestore();
  });
});

describe("after the review", () => {
  it("re-reads other apps while one keeps failing, and waits longer after each failure", async () => {
    applyChanges(
      db,
      other,
      readChanges([
        {
          op: "add_rule",
          rule: { subject: "logger", value: "x", category: "c" },
        },
      ]),
      ME,
      T,
    );
    const failing = web.id < other.id ? web : other;
    const fine = failing === web ? other : web;
    const asked: number[] = [];
    const ch: ChClient = {
      async query<R>(_sql: string, params?: ChParams) {
        const num = Number(params?.num);
        asked.push(num);
        if (num === failing.num) throw new Error("down");
        return [] as R[];
      },
      async insert() {},
    };
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    await rereadChanged(ch, db, T);
    await rereadChanged(ch, db, T + 5_000);
    expect(asked).toEqual([failing.num, fine.num]);
    expect(fresh(fine).rulesRead).toBe(fresh(fine).rulesVersion);
    // A minute after the first failure, then two after the second.
    await rereadChanged(ch, db, T + 30_000);
    await rereadChanged(ch, db, T + 60_000);
    await rereadChanged(ch, db, T + 150_000);
    await rereadChanged(ch, db, T + 180_000);
    expect(asked).toEqual([failing.num, fine.num, failing.num, failing.num]);
    spy.mockRestore();
  });

  it("sends a level's alerts with the severity its range gives", () => {
    applyChanges(
      db,
      fresh(web),
      readChanges([
        { op: "set", kind: "level", key: "signup-failed", like: "info" },
        { op: "set", kind: "level", key: "down-hard", like: "fatal" },
      ]),
      ME,
      T,
    );
    expect(severityOf("signup-failed", web.id, db)).toBe("info");
    expect(severityOf("down-hard", web.id, db)).toBe("critical");
    expect(severityOf("warning", web.id, db)).toBe("warning");
    expect(severityOf("fatal")).toBe("critical");
  });

  it("lets go of a member's categories when they leave", () => {
    db.insert(user)
      .values({ id: "u9", name: "Ana", email: "ana@example.com" })
      .run();
    db.insert(member)
      .values({
        id: "m9",
        organizationId: "u1",
        userId: "u9",
        role: "member",
        createdAt: new Date(T),
      })
      .run();
    applyChanges(
      db,
      fresh(web),
      readChanges([
        {
          op: "set",
          kind: "category",
          key: "billing",
          owner: "ana@example.com",
        },
      ]),
      ME,
      T,
    );
    forgetMember(db, "u1", "u9");
    expect(
      db.select().from(schemaItem).where(eq(schemaItem.key, "billing")).get()
        ?.ownerId,
    ).toBeNull();
  });

  it("splits Explore's rules over queries, and merges their latest", async () => {
    const many = Array.from({ length: 50 }, (_, i) => ({
      position: i,
      subject: "logger" as const,
      tagKey: null,
      match: "is" as const,
      value: `v${i}`,
      level: null,
      category: "c",
    }));
    const rules = new Map(
      Array.from({ length: 9 }, (_, i) => [i + 1, many] as const),
    );
    const asked: number[][] = [];
    const ch: ChClient = {
      async query<R>(_sql: string, params?: ChParams) {
        const apps = params?.apps as number[];
        asked.push(apps);
        return apps.map((n) => ({
          id: `id-${n}`,
          at: String(T + n),
          lvl: "error",
          cat: "",
          title: `App ${n}`,
          culprit: "",
          environment: "",
          release: "",
          app_num: n,
          hash: "1",
        })) as R[];
      },
      async insert() {},
    };
    const rows = await exploreEvents(ch, {
      appNums: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      env: null,
      rules,
      text: "",
      from: 0,
      to: T,
    });
    expect(asked).toEqual([[1, 2, 3, 4, 10], [5, 6, 7, 8], [9]]);
    expect(4 * 50).toBeLessThanOrEqual(RULES_PER_QUERY);
    expect(rows.map((r) => r.appNum)).toEqual([10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
  });
});
