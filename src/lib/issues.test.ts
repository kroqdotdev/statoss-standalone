import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { issue, issueActivity, issueHash, statusPage, user } from "@/db/schema";
import { createApp } from "./apps";
import type { ChClient, ChParams } from "./clickhouse";
import { applyGroups, type GroupRow } from "./errors-sync";
import {
  addComment,
  changeIssues,
  listIssues,
  markSeen,
  mergeIssues,
  parseIssueSearch,
  teamIssue,
  teamIssues,
  type IssueListQuery,
} from "./issues";
import { testDb } from "./test-db";

const T = Date.UTC(2026, 9, 7, 12);
const DAY = 24 * 60 * 60_000;

let db: ReturnType<typeof testDb>["db"];
let appNum = 0;
let appId = "";

function group(hash: string, over: Partial<GroupRow> = {}): GroupRow {
  return {
    app_num: appNum,
    hash,
    first: T - DAY,
    last: T - 60_000,
    received: T - 60_000,
    count: 1,
    title: `Error ${hash}`,
    culprit: `fn${hash} (file.ts)`,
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
  db = testDb().db;
  db.insert(user)
    .values({ id: "u2", name: "Other", email: "other@example.com" })
    .run();
  db.insert(statusPage)
    .values({ id: "p2", userId: "u2", name: "Theirs", slug: "theirs" })
    .run();
  const made = createApp(db, "u1", { name: "Web" }, T);
  if ("error" in made) throw new Error(made.error);
  appNum = made.app.num;
  appId = made.app.id;
  applyGroups(
    db,
    [
      group("1"),
      group("2", { level: "warning", title: "Slow query", last: T - 120_000 }),
      group("3", { first: T - 3 * DAY, last: T - 2 * DAY }),
    ],
    T,
  );
});

function query(over: Partial<IssueListQuery> = {}): IssueListQuery {
  return {
    teamId: "u1",
    userId: "u1",
    appIds: [appId],
    env: null,
    rangeMs: DAY,
    tab: "unresolved",
    sort: "last",
    search: "",
    page: 0,
    now: T,
    ...over,
  };
}

/** ClickHouse answering counts per hash, and nothing for the sparklines. */
function counts(by: Record<string, [number, number]>) {
  const asked: ChParams[] = [];
  const ch: ChClient = {
    async query<R>(sql: string, params?: ChParams) {
      asked.push(params ?? {});
      if (sql.includes("uniqExactIf"))
        return Object.entries(by).map(([hash, [n, u]]) => ({
          app_num: appNum,
          hash,
          n: String(n),
          u: String(u),
        })) as R[];
      return [] as R[];
    },
    async insert() {},
  };
  return { ch, asked };
}

describe("parseIssueSearch", () => {
  it("reads key:value tokens and keeps the rest as words", () => {
    expect(
      parseIssueSearch(
        'level:error priority:high assigned:me is:unread "slow query" boom',
      ),
    ).toEqual({
      text: ["slow query", "boom"],
      level: ["error"],
      category: [],
      priority: ["high"],
      assigned: "me",
      is: ["unread"],
      tags: [],
      clauses: [],
      error: null,
    });
  });

  it("reads categories and fields, quotes after a colon included", () => {
    const s = parseIssueSearch(
      'category:Billing browser:"Chrome 141" user.id:42 http://x',
    );
    expect(s.category).toEqual(["Billing"]);
    expect(s.tags).toEqual([
      { key: "browser", value: "Chrome 141", token: "browser:Chrome 141" },
      { key: "user.id", value: "42", token: "user.id:42" },
    ]);
    // An address is a word, as it was once no field named http was found.
    expect(s.text).toEqual(["http://x"]);
  });

  it("refuses a priority or is: it does not know, where it once let it go", () => {
    expect(parseIssueSearch("priority:urgent").error).toBe(
      "priority: takes high, medium or low.",
    );
    expect(parseIssueSearch("is:bookmarked").error).toBe(
      "is: takes unresolved, resolved, archived, ignored, for_review, new, regressed, unassigned, assigned or unread.",
    );
  });
});

describe("listIssues", () => {
  it("lists issues seen in the range, latest first, with their counts", async () => {
    const { ch, asked } = counts({ "1": [10, 3], "2": [4, 4] });
    const list = await listIssues(db, ch, query());
    expect(
      list.rows.map((r) => [r.issue.title, r.stats?.events, r.shortId]),
    ).toEqual([
      ["Error 1", 10, "WEB-1"],
      ["Slow query", 4, "WEB-2"],
    ]);
    expect(list.rows.every((r) => r.unread)).toBe(true);
    expect(asked[0]).toMatchObject({ apps: [appNum], env: "" });
  });

  it("keeps two apps' counts apart when they share a hash", async () => {
    const other = createApp(db, "u1", { name: "Api" }, T);
    if ("error" in other) throw new Error(other.error);
    applyGroups(db, [group("1", { app_num: other.app.num })], T);
    const ch: ChClient = {
      async query<R>(sql: string) {
        if (!sql.includes("uniqExactIf")) return [] as R[];
        return [
          { app_num: appNum, hash: "1", n: "10", u: "1" },
          { app_num: other.app.num, hash: "1", n: "2", u: "1" },
        ] as R[];
      },
      async insert() {},
    };
    const list = await listIssues(
      db,
      ch,
      query({ appIds: [appId, other.app.id], sort: "events" }),
    );
    const byApp = list.rows
      .filter((r) => r.issue.title === "Error 1")
      .map((r) => [r.app.name, r.stats?.events]);
    expect(byApp).toEqual([
      ["Web", 10],
      ["Api", 2],
    ]);
  });

  it("sorts by events and narrows to an environment", async () => {
    const { ch } = counts({ "2": [9, 1] });
    const list = await listIssues(
      db,
      ch,
      query({ sort: "events", env: "staging" }),
    );
    expect(list.rows.map((r) => r.issue.title)).toEqual(["Slow query"]);
  });

  it("searches, and keeps rows without counts when ClickHouse is away", async () => {
    const list = await listIssues(
      db,
      null,
      query({ search: "level:warning", rangeMs: 7 * DAY }),
    );
    expect(list.statsError).not.toBeNull();
    expect(list.rows.map((r) => [r.issue.title, r.stats])).toEqual([
      ["Slow query", null],
    ]);
  });

  it("finds nothing of another team's", async () => {
    const list = await listIssues(db, null, query({ teamId: "u2" }));
    expect(list.rows).toEqual([]);
    expect(teamIssue(db, "u2", list.rows[0]?.issue.id ?? "x")).toBeUndefined();
    const ids = db
      .select({ id: issue.id })
      .from(issue)
      .all()
      .map((r) => r.id);
    expect(teamIssues(db, "u2", ids)).toEqual([]);
    expect(teamIssues(db, "u1", ids)).toHaveLength(3);
  });

  it("drops the unread dot once opened, until a newer event", async () => {
    const id = db.select().from(issue).where(eq(issue.num, 1)).get()!.id;
    markSeen(db, "u1", id, T);
    let list = await listIssues(db, null, query());
    expect(list.rows.find((r) => r.issue.id === id)?.unread).toBe(false);
    applyGroups(db, [group("1", { last: T + 1000 })], T + 2000);
    list = await listIssues(db, null, query({ now: T + 3000 }));
    expect(list.rows.find((r) => r.issue.id === id)?.unread).toBe(true);
  });
});

describe("changes", () => {
  it("resolves, archives, sets priority and assignee, each once in the activity", () => {
    const all = db.select().from(issue).all();
    expect(changeIssues(db, all, { kind: "resolve" }, "u1", T)).toBe(3);
    expect(
      changeIssues(
        db,
        db.select().from(issue).all(),
        { kind: "resolve" },
        "u1",
        T,
      ),
    ).toBe(0);
    const one = db.select().from(issue).where(eq(issue.num, 1)).all();
    changeIssues(db, one, { kind: "archive", until: T + DAY }, "u1", T);
    changeIssues(db, one, { kind: "priority", priority: "low" }, "u1", T);
    changeIssues(
      db,
      one,
      { kind: "assign", userId: "u1", name: "Owner" },
      "u1",
      T,
    );
    const it = db.select().from(issue).where(eq(issue.num, 1)).get()!;
    expect([
      it.status,
      it.archivedUntil,
      it.priority,
      it.prioritySet,
      it.assigneeId,
    ]).toEqual(["archived", T + DAY, "low", true, "u1"]);
    const kinds = db
      .select({ kind: issueActivity.kind })
      .from(issueActivity)
      .where(eq(issueActivity.issueId, it.id))
      .all()
      .map((r) => r.kind)
      .sort();
    expect(kinds).toEqual([
      "archived",
      "assigned",
      "first-seen",
      "priority",
      "resolved",
    ]);
  });

  it("refuses empty and overlong comments", () => {
    const id = db.select().from(issue).get()!.id;
    expect(addComment(db, id, "u1", "  ", T)).toBe("Write something first.");
    expect(addComment(db, id, "u1", "x".repeat(5001), T)).toMatch(/5,000/);
    expect(addComment(db, id, "u1", "Looking.", T)).toBeNull();
  });

  it("merges into the oldest issue: hashes and activity move, the rest go", () => {
    const all = db.select().from(issue).all();
    expect(mergeIssues(db, all.slice(0, 1), "u1", T)).toMatch(/two or more/);
    expect(mergeIssues(db, all, "u1", T)).toBeNull();
    const left = db.select().from(issue).all();
    expect(left.map((i) => i.num)).toEqual([1]);
    expect(
      db
        .select()
        .from(issueHash)
        .all()
        .every((h) => h.issueId === left[0].id),
    ).toBe(true);
    expect(left[0].timesSeen).toBe(3);
    // A new issue after the merge takes a number never given before.
    applyGroups(db, [group("9")], T);
    expect(
      db
        .select({ num: issue.num })
        .from(issue)
        .all()
        .map((r) => r.num)
        .sort(),
    ).toEqual([1, 4]);
  });
});

describe("the app's schema in the list", () => {
  const ME = {
    id: "u1",
    label: "owner@example.com",
    via: "dashboard" as const,
  };

  async function change(changes: unknown[]) {
    const { app } = await import("@/db/schema");
    const { applyChanges, readChanges } = await import("./app-schema");
    const a = db.select().from(app).where(eq(app.id, appId)).get()!;
    applyChanges(db, a, readChanges(changes), ME, T);
  }

  it("shows levels and categories as the schema has them, merges followed", async () => {
    db.update(issue)
      .set({ category: "biling" })
      .where(eq(issue.title, "Error 1"))
      .run();
    await change([
      {
        op: "set",
        kind: "category",
        key: "billing",
        label: "Billing",
        color: "plum",
      },
      { op: "keep", kind: "category", key: "biling" },
      { op: "merge", kind: "category", key: "biling", into: "billing" },
      { op: "set", kind: "level", key: "warning", label: "Heads-up" },
    ]);
    const { ch } = counts({});
    const list = await listIssues(db, ch, query());
    expect(
      list.rows.map((r) => [
        r.issue.title,
        r.level.label,
        r.category?.label ?? null,
      ]),
    ).toEqual([
      ["Error 1", "Error", "Billing"],
      ["Slow query", "Heads-up", null],
    ]);
    const billing = await listIssues(
      db,
      ch,
      query({ search: "category:billing" }),
    );
    expect(billing.rows.map((r) => r.issue.title)).toEqual(["Error 1"]);
    const byLabel = await listIssues(
      db,
      ch,
      query({ search: 'level:"heads-up"' }),
    );
    expect(byLabel.rows.map((r) => r.issue.title)).toEqual(["Slow query"]);
  });

  it("searches a field's events in ClickHouse, and keeps other keys as words", async () => {
    const { recordSeen } = await import("./app-schema");
    recordSeen(db, [{ appNum, kind: "field", key: "route", like: "" }], T);
    const asked: { sql: string; params: ChParams }[] = [];
    const ch: ChClient = {
      async query<R>(sql: string, params?: ChParams) {
        asked.push({ sql, params: params ?? {} });
        if (sql.includes("SELECT DISTINCT"))
          return [{ app_num: appNum, hash: "2" }] as R[];
        return [] as R[];
      },
      async insert() {},
    };
    const found = await listIssues(db, ch, query({ search: "route:/cart" }));
    expect(found.rows.map((r) => r.issue.title)).toEqual(["Slow query"]);
    expect(asked[0].sql).toContain(
      "(app_num IN {ffa0_0:Array(UInt32)} AND (tags[{ffk0_0_0:String}] = {ffv0:String}))",
    );
    expect(asked[0].params).toMatchObject({
      ffa0_0: [appNum],
      ffk0_0_0: "route",
      ffv0: "/cart",
    });
    // No field by that name: a word, which matches nothing here.
    const words = await listIssues(db, ch, query({ search: "nothing:here" }));
    expect(words.rows).toEqual([]);
    // Without ClickHouse a field search says so, as the search's answer.
    expect(
      (await listIssues(db, null, query({ search: "route:/cart" })))
        .searchError,
    ).toBe("No error store is set up to search events.");
  });

  it("reads Sentry's forms on fields, all holding on one event", async () => {
    const { recordSeen } = await import("./app-schema");
    recordSeen(db, [{ appNum, kind: "field", key: "route", like: "" }], T);
    const asked: { sql: string; params: ChParams }[] = [];
    const ch: ChClient = {
      async query<R>(sql: string, params?: ChParams) {
        asked.push({ sql, params: params ?? {} });
        if (sql.includes("SELECT DISTINCT"))
          return [{ app_num: appNum, hash: "1" }] as R[];
        return [] as R[];
      },
      async insert() {},
    };
    const found = await listIssues(
      db,
      ch,
      query({
        search: "route:/cart !route:/pay route:[/a*, /b] has:route boom",
      }),
    );
    expect(found.searchError).toBeNull();
    expect(found.rows).toEqual([]);
    expect(asked).toHaveLength(1);
    // One statement: the plain field, then the rest, every one on one event.
    expect(asked[0].sql).toContain(
      "AND ((app_num IN {ffa0_0:Array(UInt32)} AND (tags[{ffk0_0_0:String}] = {ffv0:String}))) AND NOT ((app_num IN {ie1:Array(UInt32)} AND (tags[{ie2:String}] = {ie0:String}))) AND (((app_num IN {ie4:Array(UInt32)} AND (startsWith(tags[{ie5:String}], {ie3:String})))) OR ((app_num IN {ie7:Array(UInt32)} AND (tags[{ie8:String}] = {ie6:String})))) AND ((app_num IN {ie9:Array(UInt32)} AND (mapContains(tags, {ie10:String}))))\n",
    );
    expect(asked[0].params).toMatchObject({
      ffv0: "/cart",
      ie0: "/pay",
      ie3: "/a",
      ie6: "/b",
      ie10: "route",
    });
    // A field and an issue's own term cannot share an OR.
    expect(
      (
        await listIssues(
          db,
          ch,
          query({ search: "route:/cart OR level:error" }),
        )
      ).searchError,
    ).toBe(
      "OR joins fields with fields, and an issue's own terms with each other.",
    );
  });

  it("reads negation, OR, lists, ranges and Sentry's issue terms on the issue itself", async () => {
    const { ch } = counts({});
    const titles = async (search: string) => {
      const list = await listIssues(db, ch, query({ search }));
      expect(list.searchError, search).toBeNull();
      return list.rows.map((r) => r.issue.title);
    };
    const both = ["Error 1", "Slow query"];
    expect(await titles("-slow")).toEqual(["Error 1"]);
    expect(await titles("!level:warning")).toEqual(["Error 1"]);
    expect(await titles("-level:warning")).toEqual(["Error 1"]);
    expect(await titles("level:error OR level:warning")).toEqual(both);
    expect(await titles("level:[error, warning]")).toEqual(both);
    expect(await titles("level:>=error")).toEqual(["Error 1"]);
    expect(await titles("level:>=warn")).toEqual(both);
    expect(await titles('"slow" OR fn1')).toEqual(both);
    expect(await titles("is:unresolved")).toEqual(both);
    expect(await titles("is:resolved")).toEqual([]);
    expect(await titles("!is:unresolved")).toEqual([]);
    // Nobody is assigned: a NULL still reads as not being me.
    expect(await titles("!assigned:me")).toEqual(both);
    expect(await titles("assigned:[me, none]")).toEqual(both);
    expect(await titles("priority:[high, medium, low]")).toEqual(both);
    expect(await titles("age:-2h")).toEqual([]);
    expect(await titles("age:-2d")).toEqual(both);
    expect(await titles("age:+2h")).toEqual(both);
    expect(await titles("lastSeen:-1m")).toEqual(["Error 1"]);
    expect(await titles("firstSeen:>2026-10-05")).toEqual(both);
    expect(await titles("firstSeen:<2026-10-06")).toEqual([]);
    expect(await titles("times_seen:>=1")).toEqual(both);
    expect(await titles("timesSeen:>100")).toEqual([]);
    expect(await titles("is:for_review")).toEqual(both);
  });

  it("finds a regular expression's issues in ClickHouse, and leaves them out with a minus", async () => {
    const asked: { sql: string; params: ChParams }[] = [];
    const ch: ChClient = {
      async query<R>(sql: string, params?: ChParams) {
        asked.push({ sql, params: params ?? {} });
        if (sql.includes("SELECT DISTINCT"))
          return [{ app_num: appNum, hash: "2" }] as R[];
        return [] as R[];
      },
      async insert() {},
    };
    const found = await listIssues(db, ch, query({ search: "/sl(o|e)w/i" }));
    expect(found.rows.map((r) => r.issue.title)).toEqual(["Slow query"]);
    expect(asked[0].sql).toContain(
      "(match(title, {re:String}) OR match(culprit, {re:String}))",
    );
    expect(asked[0].params).toMatchObject({ re: "(?i)sl(o|e)w" });
    const without = await listIssues(db, ch, query({ search: "-/slow/" }));
    expect(without.rows.map((r) => r.issue.title)).toEqual(["Error 1"]);
  });

  it("takes the names every object has as fields, not times", async () => {
    const { ch } = counts({});
    for (const key of ["constructor", "toString", "__proto__", "valueOf"]) {
      const list = await listIssues(db, ch, query({ search: `${key}:-24h` }));
      expect(list.rows, key).toEqual([]);
    }
  });

  it("refuses to leave out a regular expression's issues past the cut", async () => {
    const many: ChClient = {
      async query<R>(sql: string) {
        if (sql.includes("match(title"))
          return Array.from({ length: 5_000 }, (_, i) => ({
            app_num: appNum,
            hash: `h${i}`,
          })) as R[];
        return [] as R[];
      },
      async insert() {},
    };
    expect(
      (await listIssues(db, many, query({ search: "-/boom/" }))).searchError,
    ).toBe("Too many issues match to leave them out.");
    expect(
      (await listIssues(db, many, query({ search: "/boom/" }))).searchError,
    ).toBeNull();
  });

  it("refuses, in one clause, what Issues cannot honour", async () => {
    const { ch } = counts({});
    for (const [search, says] of [
      ["priority:urgent", "priority: takes high, medium or low."],
      ["!is:bookmarked", "is: takes unresolved"],
      ["pattern:12", "pattern: is for Logs."],
      ["age:yesterday", "age: takes -24h, +7d or a date"],
      ["times_seen:many", "times_seen: takes a number"],
      ["has:nothing", "has:nothing names no field of these apps."],
      ["nothing:x*", "nothing names no field of these apps."],
      ["category:bil*", "category: takes a category's name."],
      ["/a/ /b/ /c/ /d/", "at most 3 regular expressions"],
      // Each occurrence binds its issues again, so repeats count too.
      ["/a/ /a/ /a/ /a/", "at most 3 regular expressions"],
      ["/(/", "/(/ is not a regular expression."],
    ] as const) {
      const list = await listIssues(db, ch, query({ search }));
      expect(list.searchError, search).toContain(says);
      expect(list.rows).toEqual([]);
    }
  });
});
