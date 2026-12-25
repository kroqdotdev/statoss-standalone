import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as listRoute } from "@/app/api/v1/dashboards/route";
import { GET as getRoute } from "@/app/api/v1/dashboards/[dashboardId]/route";
import { POST as planRoute } from "@/app/api/v1/dashboards/plan/route";
import { POST as applyRoute } from "@/app/api/v1/dashboards/apply/route";
import { POST as mcpRoute } from "@/app/api/v1/mcp/route";
import { openDb } from "@/db";
import {
  auditEvent,
  dashboard,
  dashboardWidget,
  statusPage,
  user,
  type App,
  type Dashboard,
} from "@/db/schema";
import { PLAN_MS } from "./api-dashboards";
import { createApiKey } from "./api-keys";
import { createApp } from "./apps";
import {
  setClickHouseForTests,
  type ChClient,
  type ChParams,
} from "./clickhouse";
import {
  addWidget,
  createDashboard,
  dashboardWidgets,
  renameDashboard,
  type WidgetInput,
} from "./dashboards";
import { ensureOwnTeam } from "./teams";
import { testDb } from "./test-db";
import { widgetCache } from "./ttl-cache";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
const T = Date.UTC(2026, 9, 8, 12);

let db: ReturnType<typeof testDb>["db"];
let web: App;
let shop: App;
let theirs: App;
const keys = { write: "", write2: "", read: "", shop: "", other: "" };

function key(
  userId: string,
  name: string,
  access: "read" | "write",
  pageId: string | null = null,
): string {
  const made = createApiKey(
    db,
    { userId, name, access, pageId, createdBy: userId },
    T,
  );
  if ("error" in made) throw new Error(made.error);
  return made.secret;
}

function madeApp(result: ReturnType<typeof createApp>): App {
  if ("error" in result) throw new Error(result.error);
  return result.app;
}

function board(name: string, teamId = "u1", at = T): Dashboard {
  const made = createDashboard(db, teamId, teamId, name, at);
  if ("error" in made) throw new Error(made.error);
  return made.dashboard;
}

function widget(
  d: Dashboard,
  over: Partial<WidgetInput> = {},
  teamId = "u1",
): string {
  const made = addWidget(
    db,
    teamId,
    d.id,
    {
      kind: "bar",
      title: "",
      width: "half",
      body: "",
      query: { groupBy: "level" },
      ...over,
    },
    T,
  );
  if ("error" in made) throw new Error(made.error);
  return made.widget.id;
}

beforeEach(() => {
  widgetCache.clear();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T);
  const handle = testDb();
  globals.__statossDb = handle;
  db = handle.db;
  ensureOwnTeam(db, { id: "u1", name: "Owner" });
  db.insert(user)
    .values({ id: "u2", name: "Two", email: "two@example.com" })
    .run();
  ensureOwnTeam(db, { id: "u2", name: "Two" });
  db.insert(statusPage)
    .values([
      { id: "p9", userId: "u1", name: "Shop", slug: "shop" },
      { id: "p2", userId: "u2", name: "Theirs", slug: "theirs" },
    ])
    .run();
  web = madeApp(createApp(db, "u1", { name: "Web", pageId: "p1" }, T));
  shop = madeApp(createApp(db, "u1", { name: "Shop", pageId: "p9" }, T + 1));
  theirs = madeApp(createApp(db, "u2", { name: "Theirs", pageId: "p2" }, T));
  keys.write = key("u1", "CI", "write");
  keys.write2 = key("u1", "Deploys", "write");
  keys.read = key("u1", "Read", "read");
  keys.shop = key("u1", "Shop CI", "write", "p9");
  keys.other = key("u2", "Theirs", "write");
  setClickHouseForTests(null);
});

afterEach(() => {
  setClickHouseForTests(undefined);
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Body = Record<string, unknown> & {
  error?: { code: string; message: string };
};

type Route = (request: Request, ctx: never) => Promise<Response>;

async function call(
  route: Route,
  secret: string,
  opts: {
    params?: Record<string, string>;
    body?: unknown;
    query?: string;
  } = {},
): Promise<{ status: number; body: Body }> {
  const res = await route(
    new Request(`https://statoss.test/api/v1/dashboards${opts.query ?? ""}`, {
      method: opts.body === undefined ? "GET" : "POST",
      headers: {
        authorization: `Bearer ${secret}`,
        "content-type": "application/json",
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    }),
    { params: Promise.resolve(opts.params ?? {}) } as never,
  );
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Body) : {} };
}

const get = (secret: string, id: string, query = "") =>
  call(getRoute as Route, secret, { params: { dashboardId: id }, query });
const plan = (secret: string, body: unknown) =>
  call(planRoute as Route, secret, { body });
const apply = (secret: string, handle: unknown) =>
  call(applyRoute as Route, secret, { body: { handle } });

const audits = (action: string) =>
  db.select().from(auditEvent).where(eq(auditEvent.action, action)).all();

type Shown = {
  id: string;
  position: number;
  kind: string;
  title: string;
  shownTitle: string;
  query: { apps: string[] } | null;
  data?: {
    total: number;
    series: Array<{ label: string; points: number[] }>;
    rows: Array<{ label: string; value: number }>;
  } | null;
  dataError?: string | null;
};
const widgetsOf = (body: Body) =>
  (body.dashboard as { widgets: Shown[] }).widgets;

/**
 * A stand-in ClickHouse: the total is 7, and by environment production
 * has 5 and staging 2. It counts the queries in flight at once.
 */
function fakeClickHouse(fail?: (params: ChParams) => boolean) {
  const asked: ChParams[] = [];
  let flying = 0;
  let most = 0;
  const ch: ChClient = {
    async query<R>(sql: string, params?: ChParams) {
      const p = params ?? {};
      asked.push(p);
      flying++;
      most = Math.max(most, flying);
      await new Promise((go) => setTimeout(go, 3));
      flying--;
      if (fail?.(p)) throw new Error("ClickHouse said no");
      const num = (p.apps as number[])[0];
      if (sql.includes("sum(m) AS m")) return [{ m: "7" }] as R[];
      if (sql.includes(" AS sg"))
        return [
          { app_num: num, sg: "production", b: "0", m: "5" },
          { app_num: num, sg: "staging", b: "1", m: "2" },
        ] as R[];
      return [
        { app_num: num, g: "production", m: "5" },
        { app_num: num, g: "staging", m: "2" },
      ] as R[];
    },
    async insert() {},
  };
  setClickHouseForTests(ch);
  return { asked, most: () => most };
}

describe("reading dashboards", () => {
  it("lists the team's own newest first, a page at a time", async () => {
    const older = board("Older", "u1", T - 1000);
    widget(older);
    widget(older, { kind: "number" });
    const newer = board("Newer");
    board("Theirs", "u2");
    const first = await call(listRoute as Route, keys.write, {
      query: "?limit=1",
    });
    expect(first.status).toBe(200);
    expect(first.body.dashboards).toEqual([
      {
        id: newer.id,
        name: "Newer",
        widgets: 0,
        createdAt: new Date(T).toISOString(),
        updatedAt: new Date(T).toISOString(),
      },
    ]);
    expect(first.body.cursor).toEqual(expect.any(String));
    const second = await call(listRoute as Route, keys.write, {
      query: `?limit=1&cursor=${String(first.body.cursor)}`,
    });
    expect(second.body).toMatchObject({
      dashboards: [{ id: older.id, name: "Older", widgets: 2 }],
      cursor: null,
    });
    for (const query of ["?limit=0", "?limit=101", "?cursor=zz"])
      expect(
        (await call(listRoute as Route, keys.write, { query })).status,
        query,
      ).toBe(400);
  });

  it("reads one with its widgets in order", async () => {
    const d = board("Ops");
    const chart = widget(d, { query: { apps: [web.id], groupBy: "level" } });
    const note = widget(d, { kind: "text", body: "Look here", width: "full" });
    const res = await get(keys.write, d.id);
    expect(res.status).toBe(200);
    expect(res.body.dashboard).toMatchObject({ id: d.id, name: "Ops" });
    const [a, b] = widgetsOf(res.body);
    expect(a).toMatchObject({
      id: chart,
      position: 0,
      kind: "bar",
      title: "",
      shownTitle: "Events by level",
      width: "half",
      query: { apps: [web.id], measure: "events", groupBy: "level" },
      body: null,
    });
    expect(a).not.toHaveProperty("data");
    expect(b).toMatchObject({
      id: note,
      position: 1,
      kind: "text",
      query: null,
      body: "Look here",
    });
    expect((await get(keys.write, "nope")).status).toBe(404);
  });

  it("with data=1, reads each widget's numbers, at most six queries at once", async () => {
    const ch = fakeClickHouse();
    const d = board("Ops");
    // Each reads something else, so none shares another's answer.
    for (let i = 0; i < 8; i++)
      widget(d, { kind: "number", query: { apps: [web.id], text: `w${i}` } });
    widget(d, { kind: "table", query: { groupBy: "environment" } });
    widget(d, { kind: "line", query: { groupBy: "environment" } });
    widget(d, { kind: "text", body: "Notes" });
    const res = await get(
      keys.write,
      d.id,
      "?data=1&range=24h&environment=production",
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.dashboard).toMatchObject({
      range: "24h",
      environment: "production",
      from: new Date(T - 24 * 3_600_000).toISOString(),
      to: new Date(T).toISOString(),
    });
    const shown = widgetsOf(res.body);
    for (const w of shown.slice(0, 8))
      expect(w).toMatchObject({ data: { total: 7 }, dataError: null });
    const table = shown[8].data!;
    expect(table.rows.map((r) => [r.label, r.value])).toEqual([
      ["production", 5],
      ["staging", 2],
    ]);
    const line = shown[9].data!;
    expect(line.series.map((s) => s.label)).toEqual(["production", "staging"]);
    expect(line.series[0].points).toHaveLength(30);
    expect(shown[10]).toMatchObject({ data: null, dataError: null });
    expect(ch.most()).toBe(6);
    // The environment and range go to every query.
    for (const p of ch.asked) {
      expect(p.env).toBe("production");
      expect(p.from).toBe(T - 24 * 3_600_000);
    }
    // A widget with no apps reads every app the key reaches.
    expect(
      ch.asked.some(
        (p) =>
          JSON.stringify(p.apps) === JSON.stringify([web.num, shop.num]) ||
          JSON.stringify(p.apps) === JSON.stringify([shop.num, web.num]),
      ),
    ).toBe(true);
  });

  it("serves a widget's numbers again for 30 seconds, one read for widgets that ask the same", async () => {
    const ch = fakeClickHouse();
    const d = board("Ops");
    // Three widgets with one query, and a chart.
    for (let i = 0; i < 3; i++)
      widget(d, { kind: "number", query: { apps: [web.id] } });
    widget(d, { kind: "line", query: { groupBy: "environment" } });
    const read = async (query = "?data=1&range=24h") =>
      widgetsOf((await get(keys.write, d.id, query)).body);
    const first = await read();
    // One total for the three numbers; the chart's total, rows and series.
    expect(ch.asked).toHaveLength(4);
    expect(first.map((w) => w.data?.total)).toEqual([7, 7, 7, 7]);
    // Asked again within the time, nothing goes to ClickHouse.
    vi.setSystemTime(T + 29_000);
    const again = await get(keys.write, d.id, "?data=1&range=24h");
    expect(ch.asked).toHaveLength(4);
    // The window each widget was read over is still said, the dashboard's
    // as the oldest of them.
    expect(again.body.dashboard).toMatchObject({
      from: new Date(T - 24 * 3_600_000).toISOString(),
      to: new Date(T).toISOString(),
    });
    expect(widgetsOf(again.body)[0].data).toMatchObject({
      to: new Date(T).toISOString(),
    });
    // Another range or environment is another read, and so is a later time.
    await read("?data=1&range=7d");
    expect(ch.asked).toHaveLength(8);
    await read("?data=1&range=24h&environment=staging");
    expect(ch.asked).toHaveLength(12);
    vi.setSystemTime(T + 31_000);
    const later = await get(keys.write, d.id, "?data=1&range=24h");
    expect(ch.asked).toHaveLength(16);
    expect(later.body.dashboard).toMatchObject({
      to: new Date(T + 31_000).toISOString(),
    });
  });

  it("does not serve one team's numbers to another, and a failed read is tried again", async () => {
    const mine = board("Ops");
    widget(mine, { kind: "number", query: {} });
    const theirBoard = board("Ops", "u2");
    widget(theirBoard, { kind: "number", query: {} }, "u2");
    const ch = fakeClickHouse();
    await get(keys.write, mine.id, "?data=1");
    expect(ch.asked).toHaveLength(1);
    await get(keys.other, theirBoard.id, "?data=1");
    expect(ch.asked).toHaveLength(2);
    expect(ch.asked[1].apps).toEqual([theirs.num]);
    // A read that failed is not kept.
    widgetCache.clear();
    vi.spyOn(console, "error").mockImplementation(() => {});
    let fail = true;
    const failing = fakeClickHouse(() => fail);
    const bad = widgetsOf((await get(keys.write, mine.id, "?data=1")).body);
    expect(bad[0].dataError).toBe("The numbers could not be read.");
    fail = false;
    const good = widgetsOf((await get(keys.write, mine.id, "?data=1")).body);
    expect(good[0].data?.total).toBe(7);
    expect(failing.asked.length).toBeGreaterThanOrEqual(2);
  });

  it("says which widgets could not be read, and reads the rest", async () => {
    const d = board("Ops");
    widget(d, { kind: "number", query: { apps: [web.id] } });
    const broken = widget(d, { kind: "number", query: { text: "boom" } });
    db.update(dashboardWidget)
      .set({ query: "{not json" })
      .where(eq(dashboardWidget.id, broken))
      .run();
    widget(d, { kind: "number", query: { text: "boom" } });
    vi.spyOn(console, "error").mockImplementation(() => {});
    fakeClickHouse((p) => p.text === "boom");
    const shown = widgetsOf((await get(keys.write, d.id, "?data=true")).body);
    expect(shown.map((w) => [w.data?.total ?? null, w.dataError])).toEqual([
      [7, null],
      [null, "This widget's query no longer reads."],
      [null, "The numbers could not be read."],
    ]);
    // Without ClickHouse every chart says so; the text stays.
    setClickHouseForTests(null);
    const none = widgetsOf((await get(keys.write, d.id, "?data=1")).body);
    expect(none[0]).toMatchObject({
      data: null,
      dataError: "The numbers could not be read.",
    });
    for (const query of ["?data=maybe", "?data=1&range=2y"])
      expect((await get(keys.write, d.id, query)).status, query).toBe(400);
  });
});

describe("plan and apply", () => {
  it("makes a dashboard with widgets in one plan, and nothing until applied", async () => {
    const planned = await plan(keys.write, {
      changes: [
        { op: "create_dashboard", name: "Checkout" },
        { op: "add_widget", kind: "bar", query: { groupBy: "level" } },
        {
          op: "add_widget",
          kind: "number",
          title: "Shop events",
          width: "full",
          query: { apps: [shop.id] },
        },
      ],
    });
    expect(planned.status, JSON.stringify(planned.body)).toBe(200);
    expect(planned.body).toMatchObject({
      handle: expect.any(String),
      expiresAt: new Date(T + PLAN_MS).toISOString(),
      dashboardId: null,
      summary:
        "Made the dashboard Checkout; added the widget Events by level; added the widget Shop events",
      warnings: [],
      confirm: false,
    });
    expect((planned.body.effects as unknown[])[1]).toMatchObject({
      what: "widget Events by level",
      action: "added",
      before: null,
      after: { position: 0, kind: "bar", width: "half" },
    });
    expect(db.select().from(dashboard).all()).toEqual([]);

    const done = await apply(keys.write, planned.body.handle);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.summary).toBe(planned.body.summary);
    const made = done.body.dashboard as { id: string; name: string };
    expect(made.name).toBe("Checkout");
    expect(
      widgetsOf(done.body).map((w) => [w.position, w.shownTitle, w.query]),
    ).toEqual([
      [0, "Events by level", expect.objectContaining({ apps: [] })],
      [1, "Shop events", expect.objectContaining({ apps: [shop.id] })],
    ]);
    expect(audits("dashboard.created")).toMatchObject([{ targetId: made.id }]);
    expect(audits("dashboard.changed")).toMatchObject([
      {
        targetId: made.id,
        detail:
          "Added the widget Events by level; added the widget Shop events",
      },
    ]);
    // A handle is used once.
    expect(await apply(keys.write, planned.body.handle)).toMatchObject({
      status: 404,
      body: { error: { code: "not_found" } },
    });
  });

  it("renames, changes, moves and removes widgets; a removal sets confirm", async () => {
    const d = board("Ops");
    const a = widget(d, { title: "A" });
    const b = widget(d, { title: "B" });
    const c = widget(d, { title: "C" });
    const quiet = await plan(keys.write, {
      dashboardId: d.id,
      changes: [
        { op: "rename", name: "Operations" },
        { op: "change_widget", widgetId: a, kind: "line", width: "full" },
        { op: "move_widget", widgetId: c, position: 0 },
      ],
    });
    expect(quiet.body).toMatchObject({ dashboardId: d.id, confirm: false });
    expect(quiet.body.effects).toMatchObject([
      {
        what: "dashboard Ops",
        action: "renamed",
        before: { name: "Ops" },
        after: { name: "Operations" },
      },
      {
        what: "widget A",
        action: "changed",
        before: { kind: "bar", width: "half" },
        after: { kind: "line", width: "full", title: "A" },
      },
      {
        what: "widget C",
        action: "moved",
        before: { position: 2 },
        after: { position: 0 },
      },
    ]);
    const done = await apply(keys.write, quiet.body.handle);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect((done.body.dashboard as { name: string }).name).toBe("Operations");
    expect(widgetsOf(done.body).map((w) => [w.title, w.kind])).toEqual([
      ["C", "bar"],
      ["A", "line"],
      ["B", "bar"],
    ]);

    const removing = await plan(keys.write, {
      dashboardId: d.id,
      changes: [
        { op: "move_widget", widgetId: b, direction: "up" },
        { op: "remove_widget", widgetId: c },
      ],
    });
    expect(removing.body).toMatchObject({
      confirm: true,
      summary: "Moved the widget B; removed the widget C",
    });
    expect(dashboardWidgets(db, d.id)).toHaveLength(3);
    const removed = await apply(keys.write, removing.body.handle);
    expect(widgetsOf(removed.body).map((w) => w.title)).toEqual(["B", "A"]);
    expect(audits("dashboard.changed")).toHaveLength(2);
  });

  it("removes a dashboard through a plan that says confirm", async () => {
    const d = board("Old");
    widget(d);
    const planned = await plan(keys.write, {
      dashboardId: d.id,
      changes: [{ op: "remove_dashboard" }],
    });
    expect(planned.body).toMatchObject({
      confirm: true,
      summary: "Removed the dashboard Old",
      effects: [
        {
          what: "dashboard Old",
          action: "removed",
          before: { name: "Old", widgets: 1 },
          after: null,
        },
      ],
    });
    expect(db.select().from(dashboard).all()).toHaveLength(1);
    const done = await apply(keys.write, planned.body.handle);
    expect(done).toMatchObject({ status: 200, body: { dashboard: null } });
    expect(db.select().from(dashboard).all()).toEqual([]);
    expect(db.select().from(dashboardWidget).all()).toEqual([]);
    expect(audits("dashboard.removed")).toMatchObject([{ targetId: d.id }]);
    expect(audits("dashboard.changed")).toEqual([]);
  });

  it("refuses a plan when the dashboard changed since", async () => {
    const d = board("Ops");
    const w = widget(d);
    const first = await plan(keys.write, {
      dashboardId: d.id,
      changes: [{ op: "rename", name: "First" }],
    });
    const second = await plan(keys.write, {
      dashboardId: d.id,
      changes: [{ op: "change_widget", widgetId: w, title: "Second" }],
    });
    expect((await apply(keys.write, first.body.handle)).status).toBe(200);
    expect(await apply(keys.write, second.body.handle)).toMatchObject({
      status: 409,
      body: {
        error: {
          code: "conflict",
          message: "The dashboard changed since the plan; plan again.",
        },
      },
    });
    expect(dashboardWidgets(db, d.id)[0].title).toBe("");

    // A change from the dashboard itself counts too.
    const third = await plan(keys.write, {
      dashboardId: d.id,
      changes: [{ op: "rename", name: "Third" }],
    });
    widget(d, { kind: "number" });
    expect((await apply(keys.write, third.body.handle)).status).toBe(409);
    const fourth = await plan(keys.write, {
      dashboardId: d.id,
      changes: [{ op: "rename", name: "Fourth" }],
    });
    vi.setSystemTime(T + 1);
    renameDashboard(db, "u1", d.id, "Elsewhere", T + 1);
    expect((await apply(keys.write, fourth.body.handle)).status).toBe(409);
    expect(
      db.select().from(dashboard).where(eq(dashboard.id, d.id)).get()?.name,
    ).toBe("Elsewhere");
  });

  it("keeps a plan for 15 minutes", async () => {
    const d = board("Ops");
    const kept = await plan(keys.write, {
      dashboardId: d.id,
      changes: [{ op: "rename", name: "Kept" }],
    });
    const lapsed = await plan(keys.write, {
      dashboardId: d.id,
      changes: [{ op: "rename", name: "Lapsed" }],
    });
    vi.setSystemTime(T + PLAN_MS);
    expect((await apply(keys.write, kept.body.handle)).status).toBe(200);
    vi.setSystemTime(T + PLAN_MS + 1);
    expect(await apply(keys.write, lapsed.body.handle)).toMatchObject({
      status: 404,
      body: {
        error: {
          code: "not_found",
          message: "No such plan for this key, or it expired; plan again.",
        },
      },
    });
    expect(
      db.select().from(dashboard).where(eq(dashboard.id, d.id)).get()?.name,
    ).toBe("Kept");
  });

  it("keeps a plan to the key that made it", async () => {
    const d = board("Ops");
    const planned = await plan(keys.write, {
      dashboardId: d.id,
      changes: [{ op: "rename", name: "Mine" }],
    });
    for (const secret of [keys.write2, keys.shop, keys.other])
      expect((await apply(secret, planned.body.handle)).status).toBe(404);
    expect((await apply(keys.write, planned.body.handle)).status).toBe(200);
  });

  it("says why a change does not read, with a 400", async () => {
    const d = board("Ops");
    const w = widget(d);
    const many = Array.from({ length: 51 }, () => ({
      op: "rename",
      name: "X",
    }));
    for (const body of [
      { dashboardId: d.id },
      { dashboardId: d.id, changes: [] },
      { dashboardId: d.id, changes: many },
      { dashboardId: d.id, changes: ["rename"] },
      { dashboardId: d.id, changes: [{ op: "explode" }] },
      { dashboardId: d.id, changes: [{ op: "rename", name: " " }] },
      { dashboardId: d.id, changes: [{ op: "rename", name: "x".repeat(81) }] },
      { dashboardId: d.id, changes: [{ op: "create_dashboard", name: "X" }] },
      { changes: [{ op: "rename", name: "X" }] },
      {
        changes: [
          { op: "create_dashboard", name: "X" },
          { op: "create_dashboard", name: "Y" },
        ],
      },
      {
        changes: [
          { op: "create_dashboard", name: "X" },
          { op: "remove_dashboard" },
        ],
      },
      {
        dashboardId: d.id,
        changes: [{ op: "remove_dashboard" }, { op: "rename", name: "X" }],
      },
      { dashboardId: d.id, changes: [{ op: "add_widget", kind: "pie" }] },
      {
        dashboardId: d.id,
        changes: [{ op: "add_widget", kind: "bar", width: "wide" }],
      },
      {
        dashboardId: d.id,
        changes: [{ op: "add_widget", kind: "bar", query: { measure: "x" } }],
      },
      { dashboardId: d.id, changes: [{ op: "add_widget", kind: "text" }] },
      {
        dashboardId: d.id,
        changes: [{ op: "add_widget", kind: "bar", query: { apps: ["nope"] } }],
      },
      {
        dashboardId: d.id,
        changes: [{ op: "change_widget", widgetId: "nope", title: "X" }],
      },
      {
        dashboardId: d.id,
        changes: [{ op: "move_widget", widgetId: w, position: 1 }],
      },
      {
        dashboardId: d.id,
        changes: [{ op: "move_widget", widgetId: w, position: 0.5 }],
      },
      { dashboardId: d.id, changes: [{ op: "move_widget", widgetId: w }] },
      {
        dashboardId: d.id,
        changes: [
          { op: "remove_widget", widgetId: w },
          { op: "remove_widget", widgetId: w },
        ],
      },
    ]) {
      const res = await plan(keys.write, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error?.code).toBe("bad_request");
    }
    expect(
      (
        await plan(keys.write, {
          dashboardId: "nope",
          changes: [{ op: "rename", name: "X" }],
        })
      ).status,
    ).toBe(404);
    for (const handle of [undefined, "", 5])
      expect((await apply(keys.write, handle)).status).toBe(400);
    expect((await apply(keys.write, "never-made")).status).toBe(404);
  });

  it("holds a dashboard to 30 widgets", async () => {
    const d = board("Full");
    for (let i = 0; i < 29; i++) widget(d, { kind: "number" });
    const add = { op: "add_widget", kind: "number" };
    const one = await plan(keys.write, { dashboardId: d.id, changes: [add] });
    expect(one.status).toBe(200);
    const two = await plan(keys.write, {
      dashboardId: d.id,
      changes: [add, add],
    });
    expect(two).toMatchObject({
      status: 400,
      body: { error: { message: "changes[1]: a dashboard holds 30 widgets." } },
    });
  });
});

describe("who may", () => {
  it("lets a read key read and nothing more", async () => {
    const d = board("Ops");
    widget(d);
    expect((await call(listRoute as Route, keys.read)).status).toBe(200);
    expect((await get(keys.read, d.id)).status).toBe(200);
    const planned = await plan(keys.write, {
      dashboardId: d.id,
      changes: [{ op: "rename", name: "X" }],
    });
    for (const res of [
      await plan(keys.read, {
        dashboardId: d.id,
        changes: [{ op: "rename", name: "X" }],
      }),
      await apply(keys.read, planned.body.handle),
    ])
      expect(res).toMatchObject({
        status: 403,
        body: { error: { code: "read_only" } },
      });
    expect(
      db.select().from(dashboard).where(eq(dashboard.id, d.id)).get()?.name,
    ).toBe("Ops");
  });

  it("shows a key held to a page only its apps, and lets it change only dashboards of those", async () => {
    const ch = fakeClickHouse();
    const both = board("Both");
    widget(both, { query: { apps: [web.id, shop.id], groupBy: "level" } });
    widget(both, { kind: "number", query: {} });
    const shopOnly = board("Shop");
    widget(shopOnly, { query: { apps: [shop.id] } });

    const res = await get(keys.shop, both.id, "?data=1");
    expect(res.status).toBe(200);
    expect(widgetsOf(res.body).map((w) => w.query?.apps)).toEqual([
      [shop.id],
      [],
    ]);
    // Every query it set off read the shop app alone.
    expect(ch.asked.length).toBeGreaterThan(0);
    for (const p of ch.asked) expect(p.apps).toEqual([shop.num]);

    const refused = await plan(keys.shop, {
      dashboardId: both.id,
      changes: [{ op: "rename", name: "Mine" }],
    });
    expect(refused).toMatchObject({
      status: 403,
      body: { error: { code: "out_of_reach" } },
    });
    for (const changes of [
      [{ op: "add_widget", kind: "number", query: { apps: [web.id] } }],
      [
        {
          op: "change_widget",
          widgetId: dashboardWidgets(db, shopOnly.id)[0].id,
          query: { apps: [web.id, shop.id] },
        },
      ],
    ])
      expect(
        (await plan(keys.shop, { dashboardId: shopOnly.id, changes })).body
          .error?.message,
      ).toMatch(/pick apps this key reaches\.$/);
    const ok = await plan(keys.shop, {
      dashboardId: shopOnly.id,
      changes: [
        { op: "add_widget", kind: "number", query: { apps: [shop.id] } },
      ],
    });
    expect(ok.status).toBe(200);
    expect((await apply(keys.shop, ok.body.handle)).status).toBe(200);
    expect(dashboardWidgets(db, shopOnly.id)).toHaveLength(2);

    // A widget naming no apps shows every app, so it is past the key's
    // reach too: the key neither adds one nor changes a dashboard with one.
    const everyApp = board("Every app");
    widget(everyApp, { kind: "number", query: {} });
    expect(
      await plan(keys.shop, {
        dashboardId: everyApp.id,
        changes: [{ op: "remove_dashboard" }],
      }),
    ).toMatchObject({ status: 403, body: { error: { code: "out_of_reach" } } });
    expect(
      (
        await plan(keys.shop, {
          dashboardId: shopOnly.id,
          changes: [{ op: "add_widget", kind: "number", query: {} }],
        })
      ).body.error?.message,
    ).toMatch(/pick apps this key reaches\.$/);
  });

  it("refuses another team's dashboards and widgets", async () => {
    const mine = board("Mine");
    const theirBoard = board("Theirs", "u2");
    const theirWidget = widget(
      theirBoard,
      { query: { apps: [theirs.id] } },
      "u2",
    );
    expect((await get(keys.write, theirBoard.id)).status).toBe(404);
    expect(
      (await call(listRoute as Route, keys.write)).body.dashboards,
    ).toMatchObject([{ id: mine.id }]);
    expect(
      (
        await plan(keys.write, {
          dashboardId: theirBoard.id,
          changes: [{ op: "remove_dashboard" }],
        })
      ).status,
    ).toBe(404);
    for (const change of [
      { op: "change_widget", widgetId: theirWidget, title: "X" },
      { op: "move_widget", widgetId: theirWidget, position: 0 },
      { op: "remove_widget", widgetId: theirWidget },
      { op: "add_widget", kind: "number", query: { apps: [theirs.id] } },
    ])
      expect(
        (await plan(keys.write, { dashboardId: mine.id, changes: [change] }))
          .status,
        JSON.stringify(change),
      ).toBe(400);
    const theirPlan = await plan(keys.other, {
      dashboardId: theirBoard.id,
      changes: [{ op: "remove_dashboard" }],
    });
    expect((await apply(keys.write, theirPlan.body.handle)).status).toBe(404);
    expect(dashboardWidgets(db, theirBoard.id)).toHaveLength(1);
  });
});

describe("the keyed MCP endpoint", () => {
  async function mcp(secret: string, method: string, params?: unknown) {
    const res = await mcpRoute(
      new Request("https://statoss.test/api/v1/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${secret}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
    );
    return (await res.json()) as {
      result: {
        tools?: Array<{ name: string; annotations: Record<string, unknown> }>;
        content?: Array<{ text: string }>;
        isError?: boolean;
      };
      error?: { message: string };
    };
  }

  async function tool(secret: string, name: string, args: unknown) {
    const answer = await mcp(secret, "tools/call", { name, arguments: args });
    if (answer.error)
      return {
        error: true,
        text: answer.error.message,
        json: (): Record<string, unknown> => ({}),
      };
    const text = answer.result.content?.[0].text ?? "";
    return {
      error: answer.result.isError === true,
      text,
      json: () => JSON.parse(text) as Record<string, unknown>,
    };
  }

  const READERS = ["list_dashboards", "get_dashboard"];
  const WRITERS = ["plan_dashboard_change", "apply_dashboard_change"];

  it("offers the tools, the reading ones to a read key", async () => {
    const tools = async (secret: string) =>
      (await mcp(secret, "tools/list")).result.tools ?? [];
    const all = await tools(keys.write);
    const hints = Object.fromEntries(all.map((t) => [t.name, t.annotations]));
    for (const name of READERS)
      expect(hints[name]).toEqual({ readOnlyHint: true, openWorldHint: false });
    expect(hints.plan_dashboard_change).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    });
    expect(hints.apply_dashboard_change).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    });
    const read = (await tools(keys.read)).map((t) => t.name);
    expect(read).toEqual(expect.arrayContaining(READERS));
    for (const name of WRITERS) expect(read).not.toContain(name);
  });

  it("answers as the API does: list, read with data, plan and apply", async () => {
    fakeClickHouse();
    const d = board("Ops");
    widget(d, { kind: "number", query: { apps: [web.id] } });
    expect((await tool(keys.write, "list_dashboards", {})).json()).toEqual(
      (await call(listRoute as Route, keys.write)).body,
    );
    const got = await tool(keys.write, "get_dashboard", {
      dashboardId: d.id,
      data: true,
      range: "7d",
    });
    expect(got.error, got.text).toBe(false);
    expect(got.json()).toEqual(
      (await get(keys.write, d.id, "?data=1&range=7d")).body,
    );
    expect(widgetsOf(got.json() as Body)[0].data?.total).toBe(7);

    const planned = await tool(keys.write, "plan_dashboard_change", {
      dashboardId: d.id,
      changes: [
        { op: "add_widget", kind: "text", body: "On call: see the page" },
        { op: "rename", name: "Operations" },
      ],
    });
    expect(planned.error, planned.text).toBe(false);
    const handle = planned.json().handle as string;
    expect(planned.json()).toMatchObject({ dashboardId: d.id, confirm: false });
    const applied = await tool(keys.write, "apply_dashboard_change", {
      handle,
    });
    expect(applied.error, applied.text).toBe(false);
    expect(applied.json().dashboard).toMatchObject({ name: "Operations" });
    expect(dashboardWidgets(db, d.id).map((w) => w.kind)).toEqual([
      "number",
      "text",
    ]);
  });

  it("refuses a read key's plan, a stale plan, another team's dashboard and a used handle", async () => {
    const d = board("Ops");
    const theirBoard = board("Theirs", "u2");
    const refused = await tool(keys.read, "plan_dashboard_change", {
      dashboardId: d.id,
      changes: [{ op: "rename", name: "X" }],
    });
    expect(refused.error).toBe(true);
    const planned = await tool(keys.write, "plan_dashboard_change", {
      dashboardId: d.id,
      changes: [{ op: "remove_dashboard" }],
    });
    expect(planned.json().confirm).toBe(true);
    widget(d);
    const stale = await tool(keys.write, "apply_dashboard_change", {
      handle: planned.json().handle,
    });
    expect(stale).toMatchObject({ error: true });
    expect(stale.text).toMatch(/changed since the plan/);
    for (const [name, args] of [
      ["get_dashboard", { dashboardId: theirBoard.id }],
      [
        "plan_dashboard_change",
        { dashboardId: theirBoard.id, changes: [{ op: "remove_dashboard" }] },
      ],
      ["apply_dashboard_change", { handle: planned.json().handle }],
    ] as const) {
      const res = await tool(keys.write, name, args);
      expect(res.error, `${name} ${res.text}`).toBe(true);
    }
    expect(db.select().from(dashboard).all()).toHaveLength(2);
  });
});
