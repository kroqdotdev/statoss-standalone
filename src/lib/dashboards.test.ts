import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { dashboard, dashboardWidget, user, type App } from "@/db/schema";
import { createApp } from "./apps";
import {
  DASHBOARDS_MAX,
  WIDGET_BODY_MAX,
  WIDGETS_MAX,
  addWidget,
  changeWidget,
  cleanWidget,
  createDashboard,
  dashboardWidgets,
  moveWidget,
  removeDashboard,
  removeWidget,
  renameDashboard,
  teamDashboard,
  teamDashboards,
  teamWidget,
  widgetQuery,
  widgetTitle,
  type WidgetInput,
} from "./dashboards";
import { ensureOwnTeam } from "./teams";
import { testDb } from "./test-db";
import { EMPTY_QUERY } from "./widgets";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const T = Date.UTC(2026, 9, 8, 12);
let db: ReturnType<typeof testDb>["db"];
let web: App;
let theirs: App;

beforeEach(() => {
  db = testDb().db;
  ensureOwnTeam(db, { id: "u1", name: "Owner" });
  db.insert(user)
    .values({ id: "u2", name: "Other", email: "other@example.com" })
    .run();
  ensureOwnTeam(db, { id: "u2", name: "Other" });
  const made = createApp(db, "u1", { name: "Web" }, T);
  if ("error" in made) throw new Error(made.error);
  web = made.app;
  const other = createApp(db, "u2", { name: "Their app" }, T);
  if ("error" in other) throw new Error(other.error);
  theirs = other.app;
});

function make(teamId = "u1", name = "Checkout") {
  const made = createDashboard(db, teamId, teamId, name, T);
  if ("error" in made) throw new Error(made.error);
  return made.dashboard;
}

function input(over: Partial<WidgetInput> = {}): WidgetInput {
  return {
    kind: "bar",
    title: "",
    width: "half",
    body: "",
    query: { groupBy: "level" },
    ...over,
  };
}

function widget(dashboardId: string, over: Partial<WidgetInput> = {}) {
  const made = addWidget(db, "u1", dashboardId, input(over), T);
  if ("error" in made) throw new Error(made.error);
  return made.widget;
}

describe("dashboards", () => {
  it("makes, renames and removes one, its widgets with it", () => {
    const d = make("u1", "  Checkout  ");
    expect(d).toMatchObject({
      name: "Checkout",
      teamId: "u1",
      createdBy: "u1",
    });
    widget(d.id);
    widget(d.id, { kind: "text", body: "Hello." });
    expect(teamDashboards(db, "u1")).toEqual([
      { id: d.id, name: "Checkout", widgets: 2, updatedAt: T },
    ]);
    expect(renameDashboard(db, "u1", d.id, "Payments", T + 1)).toMatchObject({
      dashboard: { name: "Payments", updatedAt: T + 1 },
    });
    expect(teamDashboard(db, "u1", d.id)?.name).toBe("Payments");
    expect(removeDashboard(db, "u1", d.id)).toHaveProperty("dashboard");
    expect(teamDashboards(db, "u1")).toEqual([]);
    expect(db.select().from(dashboardWidget).all()).toEqual([]);
  });

  it("lists by name, whatever the case", () => {
    make("u1", "beta");
    make("u1", "Alpha");
    make("u1", "Gamma");
    expect(teamDashboards(db, "u1").map((d) => d.name)).toEqual([
      "Alpha",
      "beta",
      "Gamma",
    ]);
  });

  it("wants a name of 1 to 80 characters", () => {
    expect(createDashboard(db, "u1", "u1", "  ", T)).toEqual({
      error: "Give the dashboard a name.",
    });
    expect(createDashboard(db, "u1", "u1", "x".repeat(81), T)).toEqual({
      error: "Keep the name to 80 characters.",
    });
    expect(createDashboard(db, "u1", "u1", "x".repeat(80), T)).toHaveProperty(
      "dashboard",
    );
    const d = make();
    expect(renameDashboard(db, "u1", d.id, "", T)).toEqual({
      error: "Give the dashboard a name.",
    });
  });

  it("holds 50 a team", () => {
    for (let i = 0; i < DASHBOARDS_MAX; i++) make("u1", `D${i}`);
    expect(createDashboard(db, "u1", "u1", "One more", T)).toEqual({
      error: "A team holds 50 dashboards.",
    });
    // Another team's count is its own.
    expect(createDashboard(db, "u2", "u2", "Theirs", T)).toHaveProperty(
      "dashboard",
    );
  });

  it("keeps the person who made it out of it once they are gone", () => {
    const d = make("u1");
    db.insert(user)
      .values({ id: "u3", name: "Left", email: "left@example.com" })
      .run();
    db.update(dashboard)
      .set({ createdBy: "u3" })
      .where(eq(dashboard.id, d.id))
      .run();
    db.delete(user).where(eq(user.id, "u3")).run();
    expect(teamDashboard(db, "u1", d.id)?.createdBy).toBeNull();
  });
});

describe("widgets", () => {
  it("adds them in order and moves one up and down", () => {
    const d = make();
    const a = widget(d.id, { title: "A" });
    const b = widget(d.id, { title: "B" });
    const c = widget(d.id, { title: "C" });
    const order = () => dashboardWidgets(db, d.id).map((w) => w.title);
    expect(order()).toEqual(["A", "B", "C"]);
    expect(moveWidget(db, "u1", c.id, "up", T + 1)).toMatchObject({
      moved: true,
    });
    expect(order()).toEqual(["A", "C", "B"]);
    expect(moveWidget(db, "u1", a.id, "up", T + 2)).toMatchObject({
      moved: false,
    });
    expect(moveWidget(db, "u1", a.id, "down", T + 3)).toMatchObject({
      moved: true,
    });
    expect(order()).toEqual(["C", "A", "B"]);
    expect(moveWidget(db, "u1", b.id, "down", T + 4)).toMatchObject({
      moved: false,
    });
    // A gap left by a removal is stepped over.
    expect(removeWidget(db, "u1", a.id, T + 5)).toHaveProperty("widget");
    expect(moveWidget(db, "u1", b.id, "up", T + 6)).toMatchObject({
      moved: true,
    });
    expect(order()).toEqual(["B", "C"]);
    expect(teamDashboard(db, "u1", d.id)?.updatedAt).toBe(T + 6);
  });

  it("changes one, and stores its query as read", () => {
    const d = make();
    const w = widget(d.id);
    expect(widgetQuery(w)).toEqual({ ...EMPTY_QUERY, groupBy: "level" });
    const done = changeWidget(
      db,
      "u1",
      w.id,
      input({
        kind: "table",
        title: " Top issues ",
        width: "full",
        query: {
          apps: [web.id, web.id],
          groupBy: "issue",
          levels: ["error"],
          fields: [{ key: "browser", value: "Firefox" }],
          text: "timeout",
          extra: true,
        },
      }),
      T + 1,
    );
    if ("error" in done) throw new Error(done.error);
    const [after] = dashboardWidgets(db, d.id);
    expect(after).toMatchObject({
      kind: "table",
      title: "Top issues",
      width: "full",
      body: null,
      updatedAt: T + 1,
    });
    expect(widgetQuery(after)).toEqual({
      ...EMPTY_QUERY,
      apps: [web.id],
      groupBy: "issue",
      levels: ["error"],
      fields: [{ key: "browser", value: "Firefox" }],
      text: "timeout",
    });
  });

  it("keeps a text widget's text and no query", () => {
    const d = make();
    const w = widget(d.id, {
      kind: "text",
      body: "  Deploys go out on Tuesdays.\r\n\r\nAsk Ana.  ",
      query: { measure: "bytes" },
    });
    expect(w).toMatchObject({
      query: null,
      body: "Deploys go out on Tuesdays.\n\nAsk Ana.",
    });
    expect(widgetTitle(w, null)).toBe("Text");
  });

  it("refuses what cannot be a widget", () => {
    const d = make();
    for (const [over, error] of [
      [{ kind: "pie" }, "Pick what the widget shows."],
      [{ width: "third" }, "Pick half or full width."],
      [{ title: "x".repeat(81) }, "Keep the title to 80 characters."],
      [{ kind: "text", body: " " }, "Write the text."],
      [
        { kind: "text", body: "x".repeat(WIDGET_BODY_MAX + 1) },
        "Keep the text to 2,000 characters.",
      ],
      [{ query: { measure: "bytes" } }, "measure is events, users or logs."],
      [{ query: "level" }, "A widget's query must be an object."],
      [{ query: { groupBy: "field" } }, "Grouping by a field needs the field."],
      [{ query: { apps: ["nope"] } }, "Pick the team's apps."],
    ] as const)
      expect(addWidget(db, "u1", d.id, input(over), T), error).toEqual({
        error,
      });
    expect(dashboardWidgets(db, d.id)).toEqual([]);
    expect(
      cleanWidget(db, "u1", input({ kind: "text", body: "x".repeat(2000) })),
    ).not.toHaveProperty("error");
  });

  it("holds 30 a dashboard", () => {
    const d = make();
    for (let i = 0; i < WIDGETS_MAX; i++) widget(d.id);
    expect(addWidget(db, "u1", d.id, input(), T)).toEqual({
      error: "A dashboard holds 30 widgets.",
    });
    // Another dashboard has room.
    expect(
      addWidget(db, "u1", make("u1", "Two").id, input(), T),
    ).toHaveProperty("widget");
  });

  it("names a widget by its query when it has no title", () => {
    const named = (kind: string, q: object) =>
      widgetTitle({ kind: kind as never, title: "" }, { ...EMPTY_QUERY, ...q });
    expect(named("bar", { groupBy: "level" })).toBe("Events by level");
    expect(named("line", { measure: "users", groupBy: "release" })).toBe(
      "Users by release",
    );
    expect(named("table", { groupBy: "field", field: "browser" })).toBe(
      "Events by browser",
    );
    expect(named("number", { groupBy: "level" })).toBe("Events");
    expect(named("bar", { groupBy: "none" })).toBe("Events");
    expect(widgetTitle({ kind: "bar", title: "Mine" }, null)).toBe("Mine");
  });
});

describe("keeping teams apart", () => {
  it("reaches nothing of another team's by its id", () => {
    const mine = make("u1");
    const w = widget(mine.id, { title: "Mine" });
    const before = JSON.stringify([
      db.select().from(dashboard).all(),
      db.select().from(dashboardWidget).all(),
    ]);
    const gone = { error: "That dashboard is gone." };
    const widgetGone = { error: "That widget is gone." };
    expect(teamDashboard(db, "u2", mine.id)).toBeUndefined();
    expect(teamWidget(db, "u2", w.id)).toBeUndefined();
    expect(teamDashboards(db, "u2")).toEqual([]);
    expect(renameDashboard(db, "u2", mine.id, "Taken", T)).toEqual(gone);
    expect(removeDashboard(db, "u2", mine.id)).toEqual(gone);
    expect(addWidget(db, "u2", mine.id, input(), T)).toEqual(gone);
    expect(changeWidget(db, "u2", w.id, input({ title: "X" }), T)).toEqual(
      widgetGone,
    );
    expect(moveWidget(db, "u2", w.id, "down", T)).toEqual(widgetGone);
    expect(removeWidget(db, "u2", w.id, T)).toEqual(widgetGone);
    expect(
      JSON.stringify([
        db.select().from(dashboard).all(),
        db.select().from(dashboardWidget).all(),
      ]),
    ).toBe(before);
  });

  it("puts no other team's app in a widget's query", () => {
    const mine = make("u1");
    expect(
      addWidget(db, "u1", mine.id, input({ query: { apps: [theirs.id] } }), T),
    ).toEqual({ error: "Pick the team's apps." });
    expect(
      addWidget(
        db,
        "u1",
        mine.id,
        input({ query: { apps: [web.id, theirs.id] } }),
        T,
      ),
    ).toEqual({ error: "Pick the team's apps." });
    expect(dashboardWidgets(db, mine.id)).toEqual([]);
  });

  it("goes with its team", () => {
    const theirsBoard = make("u2", "Theirs");
    db.delete(user).where(eq(user.id, "u2")).run();
    expect(teamDashboard(db, "u2", theirsBoard.id)).toBeUndefined();
    expect(db.select().from(dashboard).all()).toEqual([]);
  });
});
