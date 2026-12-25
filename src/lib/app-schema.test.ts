import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import {
  app,
  issue,
  member,
  schemaChange,
  schemaItem,
  schemaPlan,
  schemaRule,
  user,
  type App,
} from "@/db/schema";
import {
  SCHEMA_CAPS,
  SchemaError,
  SchemaLookup,
  appSchema,
  applyChanges,
  applyPlan,
  describeRule,
  planChanges,
  readChanges,
  recordSeen,
  schemaChanges,
  seenSeverity,
  undoChange,
  type Actor,
  type Change,
} from "./app-schema";
import { createApp } from "./apps";
import { applyGroups, type GroupRow } from "./errors-sync";
import { ensureOwnTeam } from "./teams";
import { testDb } from "./test-db";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };

const T = Date.UTC(2026, 9, 8, 12);
const ME: Actor = { id: "u1", label: "owner@example.com", via: "dashboard" };

let db: ReturnType<typeof testDb>["db"];
let web: App;

function fresh(): App {
  return db.select().from(app).where(eq(app.id, web.id)).get()!;
}

function apply(changes: unknown[], now = T) {
  return applyChanges(db, fresh(), readChanges(changes), ME, now);
}

function lookup(): SchemaLookup {
  return new SchemaLookup(appSchema(db, fresh()));
}

function refused(fn: () => unknown): SchemaError {
  try {
    fn();
  } catch (err) {
    if (err instanceof SchemaError) return err;
    throw err;
  }
  throw new Error("not refused");
}

beforeEach(() => {
  const handle = testDb();
  globals.__statossDb = handle;
  db = handle.db;
  ensureOwnTeam(db, { id: "u1", name: "Owner" });
  const made = createApp(db, "u1", { name: "Web", pageId: "p1" }, T);
  if ("error" in made) throw new Error(made.error);
  web = made.app;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("reading a schema", () => {
  it("always has the five built-in levels, highest first", () => {
    const s = appSchema(db, fresh());
    expect(s.levels.map((l) => [l.key, l.severity, l.like])).toEqual([
      ["fatal", 21, "fatal"],
      ["error", 17, "error"],
      ["warning", 13, "warning"],
      ["info", 9, "info"],
      ["debug", 5, "debug"],
    ]);
    expect(s.levels.every((l) => l.builtIn && l.kept)).toBe(true);
    expect(s.categories).toEqual([]);
    expect(s.rules).toEqual([]);
  });

  it("ranks a seen level by the Sentry level beside it", () => {
    expect(seenSeverity("payment-failed", "error")).toBe(18);
    expect(seenSeverity("slow-query", "warning")).toBe(14);
    expect(seenSeverity("odd", "")).toBe(18);
    expect(seenSeverity("trace", "")).toBe(1);
    expect(seenSeverity("notice", "")).toBe(10);
    expect(seenSeverity("warning", "error")).toBe(13);
  });

  it("shows unknown values with defaults and follows merges one step", () => {
    apply([
      { op: "set", kind: "category", key: "billing", label: "Billing" },
      { op: "keep", kind: "category", key: "biling" },
      { op: "merge", kind: "category", key: "biling", into: "billing" },
    ]);
    const l = lookup();
    expect(l.category("biling")?.label).toBe("Billing");
    expect(l.category("")).toBeNull();
    expect(l.category("search")?.label).toBe("search");
    expect(l.level("payment-failed")).toMatchObject({
      severity: 18,
      kept: false,
    });
    expect(l.categoryKeys("Billing").sort()).toEqual(["biling", "billing"]);
    expect(l.categoryKeys("billing").sort()).toEqual(["biling", "billing"]);
    expect(l.categoryKeys("nothing")).toEqual(["nothing"]);
  });

  it("leaves hidden categories out", () => {
    apply([{ op: "set", kind: "category", key: "noise", hidden: true }]);
    expect(lookup().category("noise")).toBeNull();
  });
});

describe("changes", () => {
  it("adds a level of the app's own inside a range, and it sets the priority", () => {
    apply([
      {
        op: "set",
        kind: "level",
        key: "Slow-Query",
        label: "Slow query",
        like: "warning",
      },
    ]);
    const l = lookup().level("slow-query");
    expect(l).toMatchObject({
      label: "Slow query",
      severity: 14,
      like: "warning",
      // The first colour no level or category has, not the range's amber.
      color: "blue",
      kept: true,
    });
    expect(lookup().priority("slow-query")).toBe("medium");
  });

  it("gives each new category and own level the first colour nothing else has", () => {
    apply([
      { op: "set", kind: "category", key: "billing" },
      { op: "set", kind: "category", key: "auth" },
      // A colour somebody chose counts as taken.
      { op: "set", kind: "category", key: "search", color: "aqua" },
      { op: "set", kind: "category", key: "mail" },
      { op: "set", kind: "level", key: "slow-query", like: "warning" },
      { op: "set", kind: "level", key: "dropped", like: "error" },
    ]);
    const s = appSchema(db, fresh());
    expect(s.categories.map((c) => [c.key, c.color])).toEqual([
      ["billing", "blue"],
      ["auth", "orange"],
      ["search", "aqua"],
      // Categories take the checked order: blue, orange, (aqua taken) yellow.
      ["mail", "yellow"],
    ]);
    // Levels share the app's colours with categories: those are taken, so
    // an own level goes on to the first one left.
    const own = s.levels.filter((l) => !l.builtIn);
    expect(own.map((l) => [l.key, l.color])).toEqual([
      ["dropped", "violet"],
      ["slow-query", "magenta"],
    ]);
    const colors = [...s.categories, ...own].map((x) => x.color);
    expect(new Set(colors).size).toBe(colors.length);
  });

  it("draws info in the chart's ink unless the app chose its colour", () => {
    const s = appSchema(db, fresh());
    expect(
      Object.fromEntries(s.levels.map((l) => [l.key, l.color])),
    ).toMatchObject({
      fatal: "crimson",
      error: "red",
      warning: "amber",
      info: "ink",
      debug: "ash",
    });
    // A stored colour wins, the old default among them.
    apply([{ op: "set", kind: "level", key: "info", color: "indigo" }]);
    expect(lookup().level("info").color).toBe("indigo");
    apply([{ op: "set", kind: "level", key: "info", color: null }]);
    expect(lookup().level("info").color).toBe("ink");
  });

  it("gives an own level the ink only once every other colour is taken", () => {
    // Info chooses plum, so the ink is free and plum taken; debug and
    // trace hold the ash.
    apply([{ op: "set", kind: "level", key: "info", color: "plum" }]);
    const keys = Array.from({ length: 11 }, (_, i) => `own-${i}`);
    apply(keys.map((key) => ({ op: "set", kind: "level", key, like: "info" })));
    const colors = keys.map((key) => lookup().level(key).color);
    expect(colors).toEqual([
      "blue",
      "orange",
      "aqua",
      "yellow",
      "magenta",
      "violet",
      "green",
      "teal",
      "indigo",
      "grey",
      "ink",
    ]);
  });

  it("keeps a colour once it is stored and gives a recoloured one back its choice", () => {
    apply([{ op: "set", kind: "category", key: "billing" }]);
    apply([{ op: "set", kind: "category", key: "auth" }]);
    apply([{ op: "set", kind: "category", key: "billing", color: "violet" }]);
    // Billing's old blue is free again for the next category.
    apply([{ op: "set", kind: "category", key: "mail" }]);
    expect(
      appSchema(db, fresh()).categories.map((c) => [c.key, c.color]),
    ).toEqual([
      ["billing", "violet"],
      ["auth", "orange"],
      ["mail", "blue"],
    ]);
  });

  it("reads a row without a stored colour as it always did", () => {
    db.insert(schemaItem)
      .values({
        id: "old1",
        appId: web.id,
        kind: "category",
        key: "billing",
        kept: true,
        position: 0,
        createdAt: T,
        updatedAt: T,
      })
      .run();
    const before = appSchema(db, fresh()).categories[0].color;
    expect(before).toBeTruthy();
    // A category made later does not take the colour that row paints with.
    apply([{ op: "set", kind: "category", key: "auth" }]);
    const s = appSchema(db, fresh());
    expect(s.categories.find((c) => c.key === "billing")!.color).toBe(before);
    expect(s.categories.find((c) => c.key === "auth")!.color).not.toBe(before);
  });

  it("refuses what does not fit, naming the change", () => {
    expect(
      refused(() =>
        readChanges([
          { op: "keep", kind: "category", key: "ok" },
          { op: "set", kind: "level", key: "x", like: "error", severity: 3 },
        ]),
      ).message,
    ).toBe(
      "Change 2: Severity 3 is not in the error range; error runs 17 to 20.",
    );
    expect(refused(() => readChanges([])).message).toBe("changes is empty.");
    expect(
      refused(() =>
        readChanges([{ op: "set", kind: "level", key: "x", hidden: true }]),
      ).message,
    ).toContain("A level has no hidden");
    expect(
      refused(() =>
        readChanges([{ op: "keep", kind: "field", key: "statoss.level" }]),
      ).message,
    ).toContain("not fields");
    expect(
      refused(() =>
        readChanges([{ op: "keep", kind: "level", key: "x".repeat(33) }]),
      ).message,
    ).toContain("at most 32");
    expect(
      refused(() =>
        readChanges([{ op: "move", kind: "level", key: "x", position: 0 }]),
      ).message,
    ).toContain("ordered by severity");
    expect(
      refused(() =>
        readChanges([
          { op: "add_rule", rule: { subject: "logger", value: "x" } },
        ]),
      ).message,
    ).toContain("sets a level, a category or both");
    expect(
      refused(() =>
        apply([{ op: "set", kind: "level", key: "error", like: "info" }]),
      ).message,
    ).toBe("The built-in level error keeps severity 17.");
    expect(
      refused(() =>
        apply([{ op: "merge", kind: "level", key: "error", into: "fatal" }]),
      ).message,
    ).toBe("The built-in level error cannot be merged.");
    expect(
      refused(() => apply([{ op: "remove", kind: "level", key: "info" }]))
        .message,
    ).toBe("The built-in level info cannot be removed.");
    const missing = refused(() =>
      apply([{ op: "merge", kind: "category", key: "a", into: "b" }]),
    );
    expect(missing.status).toBe(404);
  });

  it("refuses an owner outside the team and takes one inside by email", () => {
    expect(
      refused(() =>
        apply([
          { op: "set", kind: "category", key: "billing", owner: "x@y.z" },
        ]),
      ).message,
    ).toBe("x@y.z is not a member of the team.");
    const email = db.select().from(user).where(eq(user.id, "u1")).get()!.email;
    apply([
      {
        op: "set",
        kind: "category",
        key: "billing",
        owner: email.toUpperCase(),
      },
    ]);
    expect(lookup().category("billing")?.owner).toEqual({ id: "u1", email });
    expect(db.select().from(member).all().length).toBeGreaterThan(0);
  });

  it("merges one step deep: what read as the merged one follows it", () => {
    apply([
      { op: "keep", kind: "category", key: "a" },
      { op: "keep", kind: "category", key: "b" },
      { op: "keep", kind: "category", key: "c" },
      { op: "merge", kind: "category", key: "a", into: "b" },
    ]);
    expect(
      refused(() =>
        apply([{ op: "merge", kind: "category", key: "c", into: "a" }]),
      ).message,
    ).toBe("a is merged into b; merge into b instead.");
    apply([{ op: "merge", kind: "category", key: "b", into: "c" }]);
    const s = appSchema(db, fresh());
    expect(
      Object.fromEntries(s.categories.map((c) => [c.key, c.mergedInto])),
    ).toEqual({ a: "c", b: "c", c: null });
    expect(lookup().category("a")?.key).toBe("c");
  });

  it("moves categories and keeps positions in a row", () => {
    apply([
      { op: "keep", kind: "category", key: "a" },
      { op: "keep", kind: "category", key: "b" },
      { op: "keep", kind: "category", key: "c" },
      { op: "move", kind: "category", key: "c", position: 0 },
    ]);
    expect(
      appSchema(db, fresh()).categories.map((c) => [c.key, c.position]),
    ).toEqual([
      ["c", 0],
      ["a", 1],
      ["b", 2],
    ]);
  });

  it("keeps a rule's level and category, and refuses to remove them while it stands", () => {
    const applied = apply([
      {
        op: "add_rule",
        rule: {
          subject: "logger",
          match: "is",
          value: "payments",
          level: "payment-failed",
          category: "billing",
        },
      },
    ]);
    expect(applied.rulesChanged).toBe(true);
    const s = appSchema(db, fresh());
    expect(s.rules).toHaveLength(1);
    expect(s.categories.map((c) => [c.key, c.kept])).toEqual([
      ["billing", true],
    ]);
    expect(s.levels.find((l) => l.key === "payment-failed")?.kept).toBe(true);
    const err = refused(() =>
      apply([{ op: "remove", kind: "category", key: "billing" }]),
    );
    expect(err.status).toBe(409);
    expect(err.message).toContain("remove the rule first");
    expect(fresh().rulesVersion).toBe(1);
    apply([{ op: "remove_rule", id: s.rules[0].id }]);
    apply([{ op: "remove", kind: "category", key: "billing" }]);
    expect(appSchema(db, fresh()).categories).toEqual([]);
    expect(fresh().rulesVersion).toBe(2);
  });

  it("orders rules and describes them", () => {
    apply([
      {
        op: "add_rule",
        rule: { subject: "logger", value: "a", category: "one" },
      },
      {
        op: "add_rule",
        rule: {
          subject: "tag",
          tagKey: "route",
          match: "starts",
          value: "/api",
          category: "two",
        },
      },
      {
        op: "add_rule",
        rule: {
          subject: "title",
          match: "contains",
          value: "timeout",
          level: "warning",
        },
        position: 0,
      },
    ]);
    const rules = appSchema(db, fresh()).rules;
    expect(rules.map((r) => [r.position, r.value])).toEqual([
      [0, "timeout"],
      [1, "a"],
      [2, "/api"],
    ]);
    expect(describeRule(rules[2])).toBe(
      'When the tag route starts with "/api": category two',
    );
    apply([{ op: "move_rule", id: rules[2].id, position: 0 }]);
    expect(appSchema(db, fresh()).rules.map((r) => r.value)).toEqual([
      "/api",
      "timeout",
      "a",
    ]);
  });

  it("holds an app to its caps", () => {
    db.insert(schemaItem)
      .values(
        Array.from({ length: SCHEMA_CAPS.level }, (_, i) => ({
          id: `l${i}`,
          appId: web.id,
          kind: "level" as const,
          key: `level-${i}`,
          createdAt: T,
          updatedAt: T,
        })),
      )
      .run();
    expect(
      refused(() => apply([{ op: "keep", kind: "level", key: "one-more" }]))
        .message,
    ).toContain("at most 50 levels");
  });

  it("moves issue priorities with a level's severity, but not ones a person set", () => {
    const g = (hash: string): GroupRow => ({
      app_num: web.num,
      hash,
      first: T,
      last: T,
      received: T,
      count: 1,
      title: `T${hash}`,
      culprit: "",
      level: "slow-query",
      type: "error",
      platform: "node",
      environments: [],
      release: "",
      firstRelease: "",
      category: "search",
    });
    applyGroups(db, [g("1"), g("2")], T);
    const issues = db.select().from(issue).all();
    expect(issues.map((i) => [i.priority, i.category])).toEqual([
      ["high", "search"],
      ["high", "search"],
    ]);
    db.update(issue)
      .set({ prioritySet: true })
      .where(eq(issue.id, issues[1].id))
      .run();
    apply([{ op: "set", kind: "level", key: "slow-query", like: "debug" }]);
    expect(
      db
        .select()
        .from(issue)
        .all()
        .map((i) => i.priority),
    ).toEqual(["low", "high"]);
  });
});

describe("history and undo", () => {
  it("records who changed what and how, and undoes it", () => {
    apply(
      [
        {
          op: "set",
          kind: "category",
          key: "billing",
          label: "Billing",
          color: "plum",
        },
      ],
      T,
    );
    const second = apply(
      [{ op: "set", kind: "category", key: "billing", label: "Money" }],
      T + 1000,
    );
    const history = schemaChanges(db, web.id);
    expect(history.map((c) => [c.summary, c.via, c.actor])).toEqual([
      ["Changed the category billing", "dashboard", "owner@example.com"],
      ["Added the category billing", "dashboard", "owner@example.com"],
    ]);
    expect(second.effects).toEqual([
      expect.objectContaining({
        what: "category billing",
        action: "changed",
        before: expect.objectContaining({ label: "Billing" }),
        after: expect.objectContaining({ label: "Money" }),
      }),
    ]);
    // Undoing the first while the second stands is refused.
    const first = history[1];
    expect(
      refused(() => undoChange(db, fresh(), first.id, ME, T + 2000)).message,
    ).toBe("Changed since: the category billing. Undo the later change first.");
    undoChange(db, fresh(), second.change.id, ME, T + 2000);
    expect(lookup().category("billing")?.label).toBe("Billing");
    undoChange(db, fresh(), first.id, ME, T + 3000);
    expect(appSchema(db, fresh()).categories).toEqual([]);
    expect(
      refused(() => undoChange(db, fresh(), first.id, ME, T + 4000)).message,
    ).toBe("That change is already undone.");
    const latest = schemaChanges(db, web.id)[0];
    expect(latest.summary).toBe("Undid: Added the category billing");
    expect(latest.undoOf).toBe(first.id);
  });

  it("brings back a removed row over the seen one events made since", () => {
    apply([{ op: "set", kind: "category", key: "billing", label: "Billing" }]);
    const removed = apply([{ op: "remove", kind: "category", key: "billing" }]);
    recordSeen(
      db,
      [{ appNum: web.num, kind: "category", key: "billing", like: "" }],
      T + 5000,
    );
    expect(appSchema(db, fresh()).categories[0]).toMatchObject({ kept: false });
    undoChange(db, fresh(), removed.change.id, ME, T + 6000);
    expect(appSchema(db, fresh()).categories[0]).toMatchObject({
      label: "Billing",
      kept: true,
      lastSeen: T + 5000,
    });
  });

  it("undoes rules too", () => {
    const made = apply([
      {
        op: "add_rule",
        rule: { subject: "logger", value: "x", category: "c" },
      },
    ]);
    undoChange(db, fresh(), made.change.id, ME, T + 1);
    const s = appSchema(db, fresh());
    expect(s.rules).toEqual([]);
    expect(s.categories).toEqual([]);
    expect(fresh().rulesVersion).toBe(2);
  });

  it("keeps another app's changes apart", () => {
    const other = createApp(db, "u1", { name: "Api" }, T);
    if ("error" in other) throw new Error(other.error);
    const made = apply([{ op: "keep", kind: "category", key: "x" }]);
    expect(
      refused(() => undoChange(db, other.app, made.change.id, ME, T)).status,
    ).toBe(404);
  });
});

describe("plans", () => {
  const changes: Change[] = [
    { op: "keep", kind: "category", key: "billing" },
    { op: "merge", kind: "category", key: "biling", into: "billing" },
  ];

  it("checks without writing, then applies by handle once", () => {
    apply([{ op: "keep", kind: "category", key: "biling" }]);
    db.insert(issue)
      .values({
        id: "i1",
        appId: web.id,
        num: 1,
        title: "x",
        category: "biling",
        firstSeen: T,
        lastSeen: T,
        createdAt: T,
      })
      .run();
    const plan = planChanges(db, fresh(), changes, "k1", T);
    expect(plan.confirm).toBe(true);
    expect(plan.summary).toBe(
      "Kept the category billing; Merged the category biling into billing",
    );
    expect(plan.effects.map((e) => [e.what, e.action])).toEqual([
      ["category billing", "added"],
      ["category biling", "changed"],
    ]);
    expect(plan.warnings).toEqual(["1 issue reads as billing after this."]);
    expect(appSchema(db, fresh()).categories.map((c) => c.key)).toEqual([
      "biling",
    ]);
    // Another key cannot apply it.
    expect(
      refused(() =>
        applyPlan(db, fresh(), plan.handle, "k2", { ...ME, via: "api" }, T),
      ).status,
    ).toBe(404);
    const applied = applyPlan(
      db,
      fresh(),
      plan.handle,
      "k1",
      { ...ME, via: "api" },
      T + 1,
    );
    expect(applied.change.via).toBe("api");
    expect(lookup().category("biling")?.key).toBe("billing");
    expect(db.select().from(schemaPlan).all()).toEqual([]);
  });

  it("refuses a plan made before a later change, or past its time", () => {
    const plan = planChanges(db, fresh(), [changes[0]], "k1", T);
    apply([{ op: "keep", kind: "category", key: "other" }]);
    const err = refused(() =>
      applyPlan(db, fresh(), plan.handle, "k1", ME, T + 1),
    );
    expect(err.status).toBe(409);
    const late = planChanges(db, fresh(), [changes[0]], "k1", T);
    expect(
      refused(() =>
        applyPlan(db, fresh(), late.handle, "k1", ME, T + 16 * 60_000),
      ).status,
    ).toBe(404);
  });

  it("refuses a plan whose changes do not apply", () => {
    expect(
      refused(() => planChanges(db, fresh(), [changes[1]], "k1", T)).message,
    ).toBe("There is no category biling.");
    expect(db.select().from(schemaChange).all()).toEqual([]);
  });
});

describe("seen values", () => {
  it("adds new values as seen, built-ins as kept, and stops at the caps", () => {
    recordSeen(
      db,
      [
        { appNum: web.num, kind: "level", key: "error", like: "error" },
        {
          appNum: web.num,
          kind: "level",
          key: "payment-failed",
          like: "error",
        },
        { appNum: web.num, kind: "category", key: "billing", like: "" },
        { appNum: web.num, kind: "field", key: "browser", like: "" },
        { appNum: web.num, kind: "field", key: "route", like: "" },
        { appNum: web.num, kind: "field", key: "statoss.level", like: "" },
        { appNum: 999999, kind: "field", key: "lost", like: "" },
      ],
      T,
    );
    const s = appSchema(db, fresh());
    expect(s.levels.find((l) => l.key === "payment-failed")).toMatchObject({
      severity: 18,
      kept: false,
      firstSeen: T,
    });
    expect(s.categories.map((c) => [c.key, c.kept])).toEqual([
      ["billing", false],
    ]);
    // Colours are given as values are first seen: built-in levels keep
    // theirs, a new category and an own level take the first one free.
    expect(s.levels.find((l) => l.key === "payment-failed")!.color).toBe(
      "blue",
    );
    expect(s.categories[0].color).toBe("orange");
    expect(s.levels.find((l) => l.key === "error")!.color).toBe("red");
    expect(s.fields.map((f) => [f.key, f.kept, f.label, f.filterable])).toEqual(
      [
        ["browser", true, "Browser", true],
        ["route", false, "route", false],
      ],
    );
    recordSeen(
      db,
      [{ appNum: web.num, kind: "category", key: "billing", like: "" }],
      T + 10,
    );
    expect(appSchema(db, fresh()).categories[0]).toMatchObject({
      firstSeen: T,
      lastSeen: T + 10,
    });
  });

  it("does not move the schema's version, so plans stand", () => {
    const before = fresh().schemaVersion;
    recordSeen(
      db,
      [{ appNum: web.num, kind: "category", key: "x", like: "" }],
      T,
    );
    expect(fresh().schemaVersion).toBe(before);
    expect(db.select().from(schemaRule).all()).toEqual([]);
  });
});

describe("after the review", () => {
  it("refuses an undo that would leave a merge chain or a cycle", () => {
    apply([
      { op: "keep", kind: "category", key: "a" },
      { op: "keep", kind: "category", key: "b" },
      { op: "keep", kind: "category", key: "c" },
      { op: "merge", kind: "category", key: "a", into: "b" },
    ]);
    const unmerge = apply([{ op: "unmerge", kind: "category", key: "a" }]);
    apply([{ op: "merge", kind: "category", key: "b", into: "c" }]);
    const err = refused(() =>
      undoChange(db, fresh(), unmerge.change.id, ME, T + 1),
    );
    expect(err.status).toBe(409);
    expect(err.message).toBe(
      "Undoing it would leave the category a merged into b, which is merged into c. Undo the later change first.",
    );
    // Nothing was put back.
    expect(lookup().category("a")?.key).toBe("a");
  });

  it("refuses an undo that would leave a rule naming a level that is gone", () => {
    const first = apply([
      {
        op: "add_rule",
        rule: { subject: "logger", value: "a", level: "payment-failed" },
      },
    ]);
    apply([
      {
        op: "add_rule",
        rule: { subject: "logger", value: "b", level: "payment-failed" },
      },
    ]);
    expect(
      refused(() => undoChange(db, fresh(), first.change.id, ME, T + 1))
        .message,
    ).toBe(
      "Undoing it would leave a rule setting the level payment-failed, which is gone. Undo the later change first.",
    );
  });

  it("puts back an owner only while they are on the team", () => {
    const email = db.select().from(user).where(eq(user.id, "u1")).get()!.email;
    db.insert(user)
      .values({ id: "u9", name: "Gone", email: "gone@example.com" })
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
    apply([
      {
        op: "set",
        kind: "category",
        key: "billing",
        owner: "gone@example.com",
      },
    ]);
    const change = apply([
      { op: "set", kind: "category", key: "billing", owner: email },
    ]);
    db.delete(member).where(eq(member.id, "m9")).run();
    undoChange(db, fresh(), change.change.id, ME, T + 1);
    expect(lookup().category("billing")?.owner).toBeNull();
  });

  it("undoes the removal of a built-in field that events brought back", () => {
    recordSeen(
      db,
      [{ appNum: web.num, kind: "field", key: "browser", like: "" }],
      T,
    );
    const removed = apply([{ op: "remove", kind: "field", key: "browser" }]);
    recordSeen(
      db,
      [{ appNum: web.num, kind: "field", key: "browser", like: "" }],
      T + 10,
    );
    undoChange(db, fresh(), removed.change.id, ME, T + 20);
    expect(lookup().field("browser")).toMatchObject({
      label: "Browser",
      kept: true,
    });
  });

  it("searches a merged spelling as the value it reads as", () => {
    apply([
      { op: "keep", kind: "category", key: "billing" },
      { op: "keep", kind: "category", key: "biling" },
      { op: "keep", kind: "category", key: "bilingg" },
      { op: "merge", kind: "category", key: "biling", into: "billing" },
      { op: "merge", kind: "category", key: "bilingg", into: "billing" },
    ]);
    expect(lookup().categoryKeys("biling").sort()).toEqual([
      "biling",
      "bilingg",
      "billing",
    ]);
  });

  it("checks a plan against the schema as it is when applied", () => {
    const stale = fresh();
    const p1 = planChanges(
      db,
      stale,
      [{ op: "keep", kind: "category", key: "x" }],
      "k1",
      T,
    );
    const p2 = planChanges(
      db,
      stale,
      [{ op: "keep", kind: "category", key: "y" }],
      "k1",
      T,
    );
    applyPlan(db, stale, p1.handle, "k1", ME, T + 1);
    // The same stale copy of the app, as a request read it before its body.
    expect(
      refused(() => applyPlan(db, stale, p2.handle, "k1", ME, T + 2)).status,
    ).toBe(409);
  });

  it("ranks a level with no row yet by the Sentry level beside it", () => {
    const l = lookup();
    expect(l.priority("signup-failed", "info")).toBe("low");
    expect(l.priority("signup-failed", "")).toBe("high");
    expect(l.priority("warning", "error")).toBe("medium");
  });

  it("leaves the built-in levels out of the level cap", () => {
    recordSeen(
      db,
      Object.keys({ fatal: 1, error: 1, warning: 1, info: 1, debug: 1 }).map(
        (key) => ({
          appNum: web.num,
          kind: "level" as const,
          key,
          like: key,
        }),
      ),
      T,
    );
    db.insert(schemaItem)
      .values(
        Array.from({ length: SCHEMA_CAPS.level - 1 }, (_, i) => ({
          id: `own${i}`,
          appId: web.id,
          kind: "level" as const,
          key: `own-${i}`,
          createdAt: T,
          updatedAt: T,
        })),
      )
      .run();
    apply([{ op: "keep", kind: "level", key: "last-one" }]);
    expect(
      refused(() => apply([{ op: "keep", kind: "level", key: "one-more" }]))
        .message,
    ).toBe("An app holds at most 50 levels; remove one first.");
    expect(
      refused(() =>
        apply(
          Array.from({ length: 3 }, (_, i) => ({
            op: "keep",
            kind: "category",
            key: `c${i}`,
          })).concat([{ op: "keep", kind: "level", key: "x" }] as never),
        ),
      ).message,
    ).toContain("Change 4");
  });
});

describe("after the second review", () => {
  it("refuses a rule with no value as a bad change, not a crash", () => {
    for (const value of [null, undefined])
      expect(
        refused(() =>
          readChanges([
            {
              op: "add_rule",
              rule: { subject: "logger", value, category: "c" },
            },
          ]),
        ).message,
      ).toBe("Change 1: rule.value is required.");
    expect(
      refused(() => readChanges([{ op: "remove_rule", id: null }])).message,
    ).toBe("Change 1: id is required.");
  });

  it("plans on the schema as it is, not on a stale copy of the app", () => {
    const stale = fresh();
    apply([{ op: "keep", kind: "category", key: "x" }]);
    const plan = planChanges(
      db,
      stale,
      [{ op: "keep", kind: "category", key: "y" }],
      "k1",
      T,
    );
    expect(plan.version).toBe(fresh().schemaVersion);
    applyPlan(db, fresh(), plan.handle, "k1", ME, T + 1);
    expect(lookup().category("y")?.kept).toBe(true);
  });

  it("undoes a change after others only renumbered its rows", () => {
    apply([
      { op: "keep", kind: "category", key: "a" },
      { op: "keep", kind: "category", key: "b" },
      { op: "keep", kind: "category", key: "c" },
    ]);
    const label = apply([
      { op: "set", kind: "category", key: "b", label: "Bee" },
    ]);
    // Moving c to the top renumbers a and b.
    apply([{ op: "move", kind: "category", key: "c", position: 0 }]);
    undoChange(db, fresh(), label.change.id, ME, T + 1);
    const s = appSchema(db, fresh());
    expect(s.categories.map((c) => [c.key, c.label, c.position])).toEqual([
      ["c", "c", 0],
      ["a", "a", 1],
      ["b", "b", 2],
    ]);
  });

  it("leaves a level with no row out when priorities move", () => {
    db.insert(issue)
      .values({
        id: "i1",
        appId: web.id,
        num: 1,
        title: "x",
        level: "minor",
        priority: "low",
        firstSeen: T,
        lastSeen: T,
        createdAt: T,
      })
      .run();
    apply([{ op: "set", kind: "level", key: "error", color: "plum" }]);
    expect(db.select().from(issue).get()?.priority).toBe("low");
  });
});

describe("a schema as code declares it", () => {
  async function diff(desired: unknown, prune = false) {
    const { desiredChanges, readDesired } = await import("./app-schema");
    return desiredChanges(db, fresh(), readDesired(desired), prune).changes;
  }

  it("adds what is missing, keeps what is seen, and leaves alone what already matches", async () => {
    recordSeen(
      db,
      [{ appNum: web.num, kind: "category", key: "auth", like: "" }],
      T,
    );
    const changes = await diff({
      levels: {
        "payment-failed": { like: "error", label: "Payment failed" },
        "slow-query": "warning",
        error: "error",
      },
      categories: ["auth", "billing"],
      fields: { route: { filterable: true } },
    });
    expect(changes).toEqual([
      {
        op: "set",
        kind: "level",
        key: "payment-failed",
        label: "Payment failed",
        like: "error",
      },
      { op: "set", kind: "level", key: "slow-query", like: "warning" },
      { op: "keep", kind: "category", key: "auth" },
      { op: "set", kind: "category", key: "billing" },
      { op: "set", kind: "field", key: "route", filterable: true },
    ]);
    apply(changes);
    expect(
      await diff({
        levels: {
          "payment-failed": { like: "error", label: "Payment failed" },
        },
        categories: { auth: {}, billing: {} },
        fields: { route: { filterable: true } },
      }),
    ).toEqual([]);
    // Only what differs is set.
    expect(
      await diff({
        levels: {
          "payment-failed": { like: "fatal", label: "Payment failed" },
        },
      }),
    ).toEqual([
      { op: "set", kind: "level", key: "payment-failed", like: "fatal" },
    ]);
  });

  it("removes what it leaves out only when asked, never built-in levels or merged spellings", async () => {
    apply([
      { op: "set", kind: "category", key: "billing" },
      { op: "set", kind: "category", key: "old" },
      { op: "keep", kind: "category", key: "biling" },
      { op: "merge", kind: "category", key: "biling", into: "billing" },
      { op: "set", kind: "level", key: "error", label: "Oops" },
      {
        op: "add_rule",
        rule: { subject: "logger", value: "x", category: "old" },
      },
    ]);
    recordSeen(
      db,
      [{ appNum: web.num, kind: "field", key: "seen-only", like: "" }],
      T,
    );
    expect(await diff({ categories: ["billing"] })).toEqual([]);
    const pruned = await diff({ categories: ["billing"], rules: [] }, true);
    expect(pruned).toEqual([
      { op: "remove_rule", id: appSchema(db, fresh()).rules[0].id },
      { op: "remove", kind: "category", key: "old" },
    ]);
    apply(pruned);
    expect(
      appSchema(db, fresh())
        .categories.map((c) => c.key)
        .sort(),
    ).toEqual(["biling", "billing"]);
  });

  it("adds the rules it lists that the app lacks, once", async () => {
    const rule = { subject: "logger", value: "payments", category: "billing" };
    const changes = await diff({ rules: [rule, rule] });
    expect(changes.map((c) => c.op)).toEqual(["add_rule"]);
    apply(changes);
    expect(await diff({ rules: [rule] })).toEqual([]);
  });

  it("refuses what is not a schema, naming the place", async () => {
    const { readDesired } = await import("./app-schema");
    expect(() => readDesired([])).toThrow("desired must be a schema");
    expect(() => readDesired({ tables: {} })).toThrow("desired has no tables");
    expect(() => readDesired({ levels: { x: { like: "loud" } } })).toThrow(
      "desired.levels.x: like must be one of",
    );
    expect(() => readDesired({ categories: { x: { severity: 3 } } })).toThrow(
      "desired.categories.x has no severity; a category takes label, color, hidden, owner.",
    );
    expect(() => readDesired({ rules: [{ subject: "logger" }] })).toThrow(
      "desired.rules 1:",
    );
  });

  it("says nothing for a built-in level that ranks as itself", async () => {
    expect(
      await diff({ levels: { warning: "warning", info: { like: "info" } } }),
    ).toEqual([]);
  });
});

describe("pruning a declared schema, after the review", () => {
  async function plan(desired: unknown, prune = true) {
    const { desiredChanges, readDesired } = await import("./app-schema");
    return desiredChanges(db, fresh(), readDesired(desired), prune);
  }

  it("never prunes built-in fields, and leaves out kinds the code says nothing of", async () => {
    recordSeen(
      db,
      ["environment", "logger"].map((key) => ({
        appNum: web.num,
        kind: "field" as const,
        key,
        like: "",
      })),
      T,
    );
    apply([
      { op: "set", kind: "level", key: "payment-failed", like: "error" },
      { op: "set", kind: "field", key: "route" },
      { op: "set", kind: "field", key: "environment", label: "Env" },
    ]);
    // Fields named, levels not: the levels stay.
    expect((await plan({ fields: { route: {} } })).changes).toEqual([]);
    expect((await plan({ categories: ["billing"] })).changes).toEqual([
      { op: "set", kind: "category", key: "billing" },
    ]);
  });

  it("keeps a value a rule that stays still names, and says so", async () => {
    apply([
      { op: "set", kind: "category", key: "old" },
      {
        op: "add_rule",
        rule: { subject: "logger", value: "x", category: "old" },
      },
    ]);
    // The code says nothing of rules: the dashboard's rule stays, and so does old.
    const kept = await plan({ categories: [] });
    expect(kept.changes).toEqual([]);
    expect(kept.notes).toEqual(["Kept the category old: a rule sets it."]);
    // The code's own rule names a category it does not list: kept too.
    const own = await plan({
      categories: [],
      rules: [{ subject: "logger", value: "x", category: "old" }],
    });
    expect(own.changes).toEqual([]);
    // Without the rule, both go, the rule first.
    const gone = await plan({ categories: [], rules: [] });
    expect(gone.changes.map((c) => c.op)).toEqual(["remove_rule", "remove"]);
  });

  it("keeps a value others are merged into", async () => {
    apply([
      { op: "set", kind: "category", key: "billing" },
      { op: "keep", kind: "category", key: "biling" },
      { op: "merge", kind: "category", key: "biling", into: "billing" },
    ]);
    const kept = await plan({ categories: [] });
    expect(kept.changes).toEqual([]);
    expect(kept.notes).toEqual([
      "Kept the category billing: values are merged into it.",
    ]);
  });

  it("removes before it adds, so a kind at its cap can be reshaped", async () => {
    db.insert(schemaItem)
      .values(
        Array.from({ length: SCHEMA_CAPS.level }, (_, i) => ({
          id: `l${i}`,
          appId: web.id,
          kind: "level" as const,
          key: `level-${i}`,
          kept: true,
          severity: 18,
          createdAt: T,
          updatedAt: T,
        })),
      )
      .run();
    const levels = Object.fromEntries(
      Array.from({ length: SCHEMA_CAPS.level - 1 }, (_, i) => [
        `level-${i}`,
        "error",
      ]),
    );
    const reshaped = await plan({ levels: { ...levels, renamed: "error" } });
    expect(reshaped.changes.map((c) => c.op)).toEqual(["remove", "set"]);
    apply(reshaped.changes);
    expect(lookup().level("renamed").kept).toBe(true);
  });

  it("reads a built-in level or field with no row as its defaults", async () => {
    expect(
      (
        await plan(
          {
            levels: { error: { label: "Error", color: "red" } },
            fields: { logger: { label: "Logger", filterable: true } },
          },
          false,
        )
      ).changes,
    ).toEqual([]);
  });
});
