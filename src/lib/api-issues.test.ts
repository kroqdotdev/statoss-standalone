import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StoredEvent } from "../../intake/event";
import { GET as getEventRoute } from "@/app/api/v1/events/[eventId]/route";
import { GET as eventsRoute } from "@/app/api/v1/events/route";
import { POST as commentRoute } from "@/app/api/v1/issues/[issueId]/comments/route";
import { GET as issueEventsRoute } from "@/app/api/v1/issues/[issueId]/events/route";
import {
  GET as issueRoute,
  PATCH as patchRoute,
} from "@/app/api/v1/issues/[issueId]/route";
import { POST as mergeRoute } from "@/app/api/v1/issues/merge/route";
import {
  GET as issuesRoute,
  PATCH as patchManyRoute,
} from "@/app/api/v1/issues/route";
import { GET as releaseRoute } from "@/app/api/v1/releases/[releaseId]/route";
import { GET as releasesRoute } from "@/app/api/v1/releases/route";
import { GET as sourcemapsRoute } from "@/app/api/v1/apps/[app]/sourcemaps/route";
import { POST as mcpRoute } from "@/app/api/v1/mcp/route";
import {
  alert,
  alertSource,
  appRelease,
  artifactBundle,
  auditEvent,
  deploy,
  issue,
  issueActivity,
  issueHash,
  member,
  statusPage,
  user,
  type App,
  type Issue,
} from "@/db/schema";
import { openDb } from "@/db";
import { createApiKey } from "./api-keys";
import { createApp } from "./apps";
import type { ChClient, ChParams } from "./clickhouse";
import { setClickHouseForTests } from "./clickhouse";
import { applyGroups, type GroupRow } from "./errors-sync";
import { dashedId } from "./issue-events";
import { snapshotDb, testDb } from "./test-db";
import { ensureOwnTeam } from "./teams";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };

const T = Date.now();
const MIN = 60_000;
const HOUR = 60 * MIN;

let handle: ReturnType<typeof testDb>;
let db: ReturnType<typeof testDb>["db"];
let web: App;
let shop: App;
let theirs: App;
const keys = { write: "", read: "", shop: "", theirs: "" };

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

function group(a: App, hash: string, over: Partial<GroupRow> = {}): GroupRow {
  return {
    app_num: a.num,
    hash,
    first: T - 2 * HOUR,
    last: T - Number(hash) * MIN,
    received: T - Number(hash) * MIN,
    count: 3,
    title: `Error ${hash}`,
    culprit: `fn${hash} (file.ts)`,
    level: "error",
    type: "error",
    platform: "node",
    environments: ["production"],
    release: "web@1.1.0",
    firstRelease: "web@1.1.0",
    ...over,
  };
}

/** The issue of an app with a number. */
function issueOf(a: App, num: number): Issue {
  const row = db
    .select()
    .from(issue)
    .all()
    .find((i) => i.appId === a.id && i.num === num);
  if (!row) throw new Error(`no issue ${num}`);
  return row;
}

const hex = (c: string) => c.repeat(32);

/** A stored event as intake writes it, with 25 breadcrumbs and a chained cause. */
function stored(id: string, over: Partial<StoredEvent> = {}): StoredEvent {
  const at = new Date(T - MIN).toISOString();
  return {
    v: 1,
    eventId: id,
    timestamp: at,
    received: at,
    level: "error",
    platform: "node",
    environment: "production",
    release: "web@1.1.0",
    dist: "",
    serverName: "",
    transaction: "POST /pay",
    logger: "",
    type: "error",
    title: "TypeError: boom",
    culprit: "pay (src/pay.ts)",
    message: "boom",
    exceptions: [
      {
        type: "Error",
        value: "the cause",
        module: "",
        mechanism: null,
        frames: [],
      },
      {
        type: "TypeError",
        value: "boom",
        module: "",
        mechanism: { type: "generic", handled: false, synthetic: false },
        frames: [
          {
            file: "node:internal/run",
            path: "node:internal/run",
            module: "",
            function: "run",
            line: 1,
            column: 1,
            inApp: false,
          },
          {
            file: "src/pay.ts",
            path: "/app/src/pay.ts",
            module: "",
            function: "pay",
            line: 12,
            column: 5,
            inApp: true,
            preContext: ["function pay() {", "  const cart = load();"],
            contextLine: "  return cart.total;",
            postContext: ["}"],
            vars: { password: "[Filtered]" },
          },
        ],
      },
    ],
    stacktrace: [],
    breadcrumbs: Array.from({ length: 25 }, (_, i) => ({
      timestamp: at,
      type: "default",
      category: "console",
      level: "info",
      message: `step ${i}`,
    })),
    contexts: {},
    request: {
      url: "https://web.example/pay",
      method: "POST",
      query: "",
      headers: {},
    },
    user: null,
    tags: { environment: "production", route: "/pay" },
    extra: {},
    fingerprint: [],
    grouping: { rule: "in_app_frames", parts: [], hash: "1" },
    sdk: null,
    modules: {},
    handled: false,
    ...over,
  };
}

interface FakeEvent {
  app: number;
  id: string;
  hash: string;
  at: number;
  level: string;
  category: string;
  environment: string;
  title: string;
  body: StoredEvent;
}

let events: FakeEvent[] = [];
let asked: Array<{ sql: string; params: ChParams }> = [];

/**
 * ClickHouse as the calls here ask it: each query told apart by what it
 * selects, and its rows filtered by app, hashes, environment, words and
 * cursor as the SQL would.
 */
const fakeCh: ChClient = {
  async query<R>(sql: string, params: ChParams = {}) {
    asked.push({ sql, params });
    const apps =
      params.app !== undefined
        ? [Number(params.app)]
        : ((params.apps as number[] | undefined) ?? []).map(Number);
    const hashes = (params.hashes as bigint[] | undefined)?.map(String);
    let rows = events.filter(
      (e) =>
        apps.includes(e.app) &&
        (!hashes || hashes.includes(e.hash)) &&
        (!params.env || e.environment === params.env) &&
        (!params.text || e.title.includes(String(params.text))) &&
        (params.from === undefined || e.at >= Number(params.from)) &&
        (params.id === undefined ||
          e.id === String(params.id).replace(/-/g, "")),
    );
    rows.sort((x, y) => y.at - x.at || (y.id > x.id ? 1 : -1));
    if (params.bts !== undefined)
      rows = rows.filter(
        (e) =>
          e.at < Number(params.bts) ||
          (e.at === Number(params.bts) && dashedId(e.id) < String(params.bid)),
      );
    if (sql.includes("uniqExactIf"))
      return [...new Set(rows.map((e) => `${e.app}:${e.hash}`))].map((k) => {
        const [app_num, hash] = k.split(":");
        const n = rows.filter((e) => `${e.app}:${e.hash}` === k).length;
        return { app_num: Number(app_num), hash, n: String(n), u: "1" };
      }) as R[];
    if (sql.includes("intDiv(")) return [] as R[];
    if (sql.includes("ARRAY JOIN"))
      return rows.length === 0
        ? ([] as R[])
        : ([
            {
              key: "route",
              value: "/pay",
              n: String(rows.length),
              total: String(rows.length),
            },
          ] as R[]);
    if (sql.includes("AS hash, body"))
      return rows.slice(0, 1).map((e) => ({
        app_num: e.app,
        hash: e.hash,
        body: JSON.stringify(e.body),
      })) as R[];
    if (sql.includes("AS at, body"))
      return rows.slice(0, 1).map((e) => ({
        id: dashedId(e.id),
        at: String(e.at),
        body: JSON.stringify(e.body),
      })) as R[];
    if (sql.includes("AS lvl"))
      return rows.slice(0, Number(params.limit ?? 100)).map((e) => ({
        id: dashedId(e.id),
        at: String(e.at),
        lvl: e.level,
        cat: e.category,
        title: e.title,
        culprit: "",
        environment: e.environment,
        release: "web@1.1.0",
        app_num: e.app,
        hash: e.hash,
      })) as R[];
    return [] as R[];
  },
  async insert() {},
};

beforeEach(() => {
  handle = testDb();
  globals.__statossDb = handle;
  db = handle.db;
  ensureOwnTeam(db, { id: "u1", name: "Owner" });
  // A second person in the team, to assign to.
  db.insert(user)
    .values({ id: "u3", name: "Ana", email: "ana@example.com" })
    .run();
  db.insert(member)
    .values({
      id: "m-u3",
      organizationId: "u1",
      userId: "u3",
      role: "member",
      createdAt: new Date(T),
    })
    .run();
  db.insert(statusPage)
    .values({ id: "p9", userId: "u1", name: "Shop", slug: "shop" })
    .run();
  // Another team, with its own app.
  db.insert(user)
    .values({ id: "u2", name: "Other", email: "other@example.com" })
    .run();
  ensureOwnTeam(db, { id: "u2", name: "Other" });
  db.insert(statusPage)
    .values({ id: "p2", userId: "u2", name: "Theirs", slug: "theirs" })
    .run();
  const made = (teamId: string, name: string, pageId: string) => {
    const m = createApp(db, teamId, { name, pageId }, T);
    if ("error" in m) throw new Error(m.error);
    return m.app;
  };
  web = made("u1", "Web", "p1");
  shop = made("u1", "Shop", "p9");
  theirs = made("u2", "Theirs", "p2");
  applyGroups(
    db,
    [
      group(web, "1"),
      group(web, "2", { level: "warning", title: "Slow query" }),
      group(web, "3", { firstRelease: "web@1.0.0" }),
      group(shop, "4"),
      group(theirs, "5"),
    ],
    T,
  );
  keys.write = key("u1", "CI", "write");
  keys.read = key("u1", "Read", "read");
  keys.shop = key("u1", "Shop CI", "write", "p9");
  keys.theirs = key("u2", "Theirs", "write");
  events = [
    ...[0, 1, 2].map((i) => ({
      app: web.num,
      id: hex(String(i + 1)),
      hash: "1",
      at: T - (i + 1) * MIN,
      level: "error",
      category: "",
      environment: i === 2 ? "staging" : "production",
      title: "TypeError: boom",
      body: stored(hex(String(i + 1))),
    })),
    {
      app: web.num,
      id: hex("a"),
      hash: "2",
      at: T - 5 * MIN,
      level: "warning",
      category: "",
      environment: "production",
      title: "Slow query",
      body: stored(hex("a"), { title: "Slow query" }),
    },
    {
      app: theirs.num,
      id: hex("f"),
      hash: "5",
      at: T - MIN,
      level: "error",
      category: "",
      environment: "production",
      title: "Theirs",
      body: stored(hex("f")),
    },
  ];
  asked = [];
  setClickHouseForTests(fakeCh);
});

afterEach(() => {
  vi.unstubAllEnvs();
  setClickHouseForTests(undefined);
});

type Body = Record<string, unknown> & {
  error?: { code: string; message: string };
};

/** Calls a route with a key, as a request from outside would. */
async function call(
  route: (request: Request, ctx: never) => Promise<Response>,
  secret: string,
  opts: {
    params?: Record<string, string>;
    query?: string;
    body?: unknown;
    method?: string;
  } = {},
): Promise<{ status: number; body: Body }> {
  const res = await route(
    new Request(`https://statoss.test/api/v1/x${opts.query ?? ""}`, {
      method: opts.method ?? (opts.body === undefined ? "GET" : "POST"),
      headers: {
        authorization: `Bearer ${secret}`,
        "content-type": "application/json",
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    }),
    { params: Promise.resolve(opts.params ?? {}) } as never,
  );
  return { status: res.status, body: (await res.json()) as Body };
}

const patch = (secret: string, issueId: string, body: unknown) =>
  call(patchRoute, secret, { params: { issueId }, body, method: "PATCH" });

const patchMany = (secret: string, body: unknown) =>
  call(patchManyRoute, secret, { body, method: "PATCH" });

const snapshot = () => snapshotDb(handle.sqlite, { api_key: ["last_used_at"] });

describe("listing issues", () => {
  it("lists the key's issues with their schema's level, counts and a cursor", async () => {
    const first = await call(issuesRoute, keys.write, { query: "?limit=2" });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const issues = first.body.issues as Array<Record<string, unknown>>;
    expect(issues.map((i) => i.shortId)).toEqual(["WEB-1", "WEB-2"]);
    expect(issues[0]).toMatchObject({
      app: { id: web.id, name: "Web", slug: "web" },
      title: "Error 1",
      level: { key: "error", label: "Error" },
      category: null,
      status: "unresolved",
      substatus: "new",
      priority: "high",
      assignee: null,
      firstRelease: "web@1.1.0",
      counts: { events: 3, users: 1 },
      url: expect.stringMatching(/\/app\/issues\/.+$/),
    });
    expect(issues[1]).toMatchObject({
      level: { key: "warning", label: "Warning" },
      counts: { events: 1, users: 1 },
    });
    expect(first.body).toMatchObject({ total: 4, countsError: null });
    const second = await call(issuesRoute, keys.write, {
      query: `?limit=2&cursor=${String(first.body.cursor)}`,
    });
    expect(
      (second.body.issues as Array<{ shortId: string }>).map((i) => i.shortId),
    ).toEqual(["WEB-3", "SHOP-1"]);
    expect(second.body.cursor).toBeNull();
  });

  it("filters by app, search and tab, and refuses what does not read", async () => {
    const ids = async (query: string) =>
      (
        (await call(issuesRoute, keys.write, { query })).body.issues as Array<{
          shortId: string;
        }>
      ).map((i) => i.shortId);
    expect(await ids("?apps=shop")).toEqual(["SHOP-1"]);
    expect(await ids(`?apps=${web.id},shop`)).toHaveLength(4);
    expect(await ids("?apps=web&q=level:warning")).toEqual(["WEB-2"]);
    expect(await ids("?apps=web&q=slow")).toEqual(["WEB-2"]);
    expect(await ids("?tab=resolved")).toEqual([]);
    expect(await ids("?tab=all")).toHaveLength(4);
    expect(await ids("?apps=web&environment=staging")).toEqual(["WEB-1"]);
    for (const [query, status] of [
      ["?tab=open", 400],
      ["?sort=size", 400],
      ["?range=2d", 400],
      ["?limit=0", 400],
      ["?limit=101", 400],
      ["?limit=ten", 400],
      ["?cursor=nope", 400],
      ["?apps=nope", 404],
      [`?apps=${theirs.id}`, 404],
    ] as const)
      expect(
        (await call(issuesRoute, keys.write, { query })).status,
        query,
      ).toBe(status);
  });

  it("says counts are missing rather than failing when the events cannot be read", async () => {
    setClickHouseForTests(null);
    const res = await call(issuesRoute, keys.write, { query: "?apps=web" });
    expect(res.status).toBe(200);
    expect(res.body.countsError).toMatch(/not available/);
    expect(
      (res.body.issues as Array<{ counts: unknown }>).map((i) => i.counts),
    ).toEqual([null, null, null]);
  });
});

describe("one issue", () => {
  it("reads by id or short id, with its latest event in short, tags and activity", async () => {
    const it1 = issueOf(web, 1);
    const res = await call(issueRoute, keys.write, {
      params: { issueId: it1.id },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      id: it1.id,
      shortId: "WEB-1",
      counts: { events: 3, users: 1 },
      tags: [{ key: "route", label: "route", total: 3 }],
      eventsError: null,
      activity: [{ kind: "first-seen" }],
    });
    const latest = res.body.latestEvent as Record<string, unknown>;
    expect(latest).toMatchObject({
      id: hex("1"),
      environment: "production",
      release: "web@1.1.0",
      transaction: "POST /pay",
      handled: false,
      exception: { type: "TypeError", value: "boom", mechanism: "generic" },
      chained: [{ type: "Error", value: "the cause" }],
      tags: { route: "/pay" },
    });
    expect(latest.frames).toEqual([
      expect.objectContaining({ function: "run", inApp: false }),
      {
        file: "src/pay.ts",
        path: "/app/src/pay.ts",
        function: "pay",
        module: null,
        line: 12,
        column: 5,
        inApp: true,
        preContext: ["function pay() {", "  const cart = load();"],
        contextLine: "  return cart.total;",
        postContext: ["}"],
      },
    ]);
    const crumbs = latest.breadcrumbs as Array<{ message: string }>;
    expect(crumbs).toHaveLength(20);
    expect(crumbs[0].message).toBe("step 5");
    expect(crumbs[19].message).toBe("step 24");
    // A short id reads the same, in either case.
    for (const ref of ["WEB-1", "web-1"]) {
      const again = await call(issueRoute, keys.write, {
        params: { issueId: ref },
      });
      expect(again.body.id, ref).toBe(it1.id);
    }
    // Counts follow the environment asked.
    const staging = await call(issueRoute, keys.write, {
      params: { issueId: it1.id },
      query: "?environment=staging",
    });
    expect(staging.body.counts).toEqual({ events: 1, users: 1 });
  });

  it("still reads without the events, saying so", async () => {
    setClickHouseForTests(null);
    const res = await call(issueRoute, keys.write, {
      params: { issueId: "WEB-1" },
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      shortId: "WEB-1",
      latestEvent: null,
      counts: null,
      tags: [],
      eventsError: expect.stringMatching(/not available/),
    });
  });

  it("lists its events newest first, by environment, with a cursor", async () => {
    const first = await call(issueEventsRoute, keys.write, {
      params: { issueId: "WEB-1" },
      query: "?limit=2",
    });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const page = first.body.events as Array<Record<string, unknown>>;
    expect(page.map((e) => e.id)).toEqual([hex("1"), hex("2")]);
    expect(page[0]).toMatchObject({
      app: { slug: "web" },
      issue: { id: issueOf(web, 1).id, shortId: "WEB-1" },
      level: { key: "error", label: "Error" },
      environment: "production",
    });
    const second = await call(issueEventsRoute, keys.write, {
      params: { issueId: "WEB-1" },
      query: `?limit=2&cursor=${String(first.body.cursor)}`,
    });
    expect(
      (second.body.events as Array<{ id: string }>).map((e) => e.id),
    ).toEqual([hex("3")]);
    expect(second.body.cursor).toBeNull();
    const staging = await call(issueEventsRoute, keys.write, {
      params: { issueId: "WEB-1" },
      query: "?environment=staging",
    });
    expect(
      (staging.body.events as Array<{ id: string }>).map((e) => e.id),
    ).toEqual([hex("3")]);
    setClickHouseForTests(null);
    const down = await call(issueEventsRoute, keys.write, {
      params: { issueId: "WEB-1" },
    });
    expect(down).toMatchObject({
      status: 503,
      body: { error: { code: "unavailable" } },
    });
  });
});

describe("changing issues", () => {
  it("resolves with the issue's alerts, reopens, archives for a while and sets a priority and assignee", async () => {
    const it1 = issueOf(web, 1);
    db.insert(alertSource)
      .values({
        id: "rs1",
        pageId: "p1",
        name: "New issues",
        kind: "issues",
        keyHash: "issues:rs1",
        key: "",
        createdAt: T,
      })
      .run();
    db.insert(alert)
      .values({
        id: "al1",
        pageId: "p1",
        sourceId: "rs1",
        number: 1,
        dedupKey: it1.id,
        scope: "rs1",
        status: "triggered",
        severity: "critical",
        summary: "New issue",
        via: "issue",
        createdAt: T - MIN,
        lastTriggeredAt: T - MIN,
      })
      .run();
    const resolved = await patch(keys.write, it1.id, { status: "resolved" });
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
    expect(resolved.body).toMatchObject({
      status: "resolved",
      substatus: null,
      resolvedAt: expect.any(String),
    });
    expect(
      db.select().from(alert).where(eq(alert.id, "al1")).get()?.resolvedAt,
    ).not.toBeNull();
    expect(
      (await patch(keys.write, it1.id, { status: "unresolved" })).body.status,
    ).toBe("unresolved");
    const until = new Date(T + 24 * HOUR).toISOString();
    const archived = await patch(keys.write, "WEB-1", {
      status: "archived",
      until,
      priority: "low",
      assignee: "ANA@example.com",
    });
    expect(archived.body).toMatchObject({
      status: "archived",
      archivedUntil: until,
      priority: "low",
      assignee: { id: "u3", name: "Ana", email: "ana@example.com" },
    });
    const unassigned = await patch(keys.write, it1.id, {
      assignee: null,
      reviewed: true,
    });
    expect(unassigned.body).toMatchObject({ assignee: null, reviewed: true });
    const kinds = db
      .select({ kind: issueActivity.kind, userId: issueActivity.userId })
      .from(issueActivity)
      .where(eq(issueActivity.issueId, it1.id))
      .all()
      .filter((a) => a.kind !== "first-seen");
    expect(kinds.map((k) => k.kind).sort()).toEqual(
      [
        "resolved",
        "unresolved",
        "archived",
        "priority",
        "assigned",
        "assigned",
      ].sort(),
    );
    // In the name of the key's maker.
    expect(new Set(kinds.map((k) => k.userId))).toEqual(new Set(["u1"]));
  });

  it("resolves in the next release, after the app's newest", async () => {
    db.insert(appRelease)
      .values({
        id: "r-new",
        appId: web.id,
        version: "web@1.1.0",
        firstSeen: T - HOUR,
        createdAt: T - HOUR,
      })
      .run();
    const res = await patch(keys.write, "WEB-2", {
      resolveInNextRelease: true,
    });
    expect(res.body).toMatchObject({
      status: "unresolved",
      resolveInNextRelease: { after: "web@1.1.0", since: expect.any(String) },
    });
  });

  it("refuses changes that do not read, and changes nothing", async () => {
    const before = snapshot();
    for (const body of [
      {},
      { status: "closed" },
      { status: ["resolved"], priority: "low" },
      { status: "resolved", resolveInNextRelease: true },
      { resolveInNextRelease: false },
      { until: new Date(T + HOUR).toISOString() },
      { status: "archived", until: new Date(T - HOUR).toISOString() },
      { status: "archived", until: "soon" },
      { priority: "urgent" },
      { assignee: "nobody@example.com" },
      { assignee: "other@example.com" },
      { assignee: 3 },
      { reviewed: false },
    ]) {
      const res = await patch(keys.write, "WEB-1", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error?.code).toBe("bad_request");
    }
    expect(snapshot()).toBe(before);
  });

  it("changes many issues at once, across apps, each after its own newest release", async () => {
    db.insert(appRelease)
      .values([
        {
          id: "r-web",
          appId: web.id,
          version: "web@1.1.0",
          firstSeen: T - HOUR,
          createdAt: T - HOUR,
        },
        {
          id: "r-shop",
          appId: shop.id,
          version: "shop@3.0.0",
          firstSeen: T - HOUR,
          createdAt: T - HOUR,
        },
      ])
      .run();
    const waiting = await patchMany(keys.write, {
      issueIds: ["WEB-2", issueOf(shop, 1).id],
      resolveInNextRelease: true,
      priority: "low",
    });
    expect(waiting.status, JSON.stringify(waiting.body)).toBe(200);
    expect(waiting.body.issues).toEqual([
      expect.objectContaining({
        shortId: "WEB-2",
        priority: "low",
        resolveInNextRelease: { after: "web@1.1.0", since: expect.any(String) },
      }),
      expect.objectContaining({
        shortId: "SHOP-1",
        priority: "low",
        resolveInNextRelease: {
          after: "shop@3.0.0",
          since: expect.any(String),
        },
      }),
    ]);
    const resolved = await patchMany(keys.write, {
      issueIds: ["WEB-1", "WEB-3", "WEB-1"],
      status: "resolved",
      assignee: "ana@example.com",
    });
    expect(
      (resolved.body.issues as Array<Record<string, unknown>>).map((i) => [
        i.shortId,
        i.status,
        (i.assignee as { email: string } | null)?.email,
      ]),
    ).toEqual([
      ["WEB-1", "resolved", "ana@example.com"],
      ["WEB-3", "resolved", "ana@example.com"],
    ]);
    const list = async (query: string) =>
      (
        (await call(issuesRoute, keys.write, { query })).body.issues as Array<{
          shortId: string;
        }>
      ).map((i) => i.shortId);
    expect(await list("?tab=resolved")).toEqual(["WEB-1", "WEB-3"]);
    expect(await list("?apps=web")).toEqual(["WEB-2"]);
    expect(await list("?apps=web&tab=all")).toHaveLength(3);
    // Held to the app appId names.
    expect(
      (
        await patchMany(keys.write, {
          issueIds: ["WEB-2", "SHOP-1"],
          appId: "web",
          reviewed: true,
        })
      ).status,
    ).toBe(404);
  });

  it("refuses a change to many that does not read or misses one, and changes nothing", async () => {
    const before = snapshot();
    for (const [body, status] of [
      [{ status: "resolved" }, 400],
      [{ issueIds: [], status: "resolved" }, 400],
      [{ issueIds: "WEB-1", status: "resolved" }, 400],
      [
        {
          issueIds: Array.from({ length: 101 }, (_, i) => `WEB-${i + 1}`),
          status: "resolved",
        },
        400,
      ],
      [{ issueIds: ["WEB-1"] }, 400],
      [{ issueIds: ["WEB-1"], status: "closed" }, 400],
      [{ issueIds: ["WEB-1", "WEB-99"], status: "resolved" }, 404],
      [{ issueIds: ["WEB-1", issueOf(theirs, 1).id], status: "resolved" }, 404],
    ] as const) {
      const res = await patchMany(keys.write, body);
      expect(res.status, JSON.stringify(body)).toBe(status);
    }
    expect(
      (await patchMany(keys.read, { issueIds: ["WEB-1"], status: "resolved" }))
        .status,
    ).toBe(403);
    expect(snapshot()).toBe(before);
  });

  it("comments in the name of the key's maker", async () => {
    const res = await call(commentRoute, keys.write, {
      params: { issueId: "WEB-1" },
      body: { body: "  Fixed in 1.1.1.  " },
    });
    expect(res).toMatchObject({
      status: 201,
      body: { by: "Owner", body: "Fixed in 1.1.1." },
    });
    const got = await call(issueRoute, keys.write, {
      params: { issueId: "WEB-1" },
    });
    expect(got.body.activity).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "comment",
          by: "Owner",
          body: "Fixed in 1.1.1.",
        }),
      ]),
    );
    for (const body of [{}, { body: "   " }, { body: "x".repeat(5001) }])
      expect(
        (
          await call(commentRoute, keys.write, {
            params: { issueId: "WEB-1" },
            body,
          })
        ).status,
      ).toBe(400);
  });
});

describe("merging issues", () => {
  it("answers what it would do without confirm, and merges with it", async () => {
    const [one, two, three] = [1, 2, 3].map((n) => issueOf(web, n));
    const before = snapshot();
    const asked1 = await call(mergeRoute, keys.write, {
      body: { issueIds: ["WEB-3", two.id, "WEB-1"] },
    });
    expect(asked1.status, JSON.stringify(asked1.body)).toBe(200);
    expect(asked1.body).toMatchObject({
      merged: false,
      summary: expect.stringMatching(
        /^Would merge WEB-2, WEB-3 into WEB-1: .*"confirm": true/,
      ),
      into: { id: one.id, shortId: "WEB-1" },
      from: [{ shortId: "WEB-2" }, { shortId: "WEB-3" }],
    });
    expect(snapshot()).toBe(before);
    // "false" asks as leaving it out does; "true" as a string merges, as
    // every other removal takes it.
    const asked2 = await call(mergeRoute, keys.write, {
      body: { issueIds: [one.id, two.id], confirm: "false" },
    });
    expect(asked2.body.merged).toBe(false);
    expect(snapshot()).toBe(before);
    const done = await call(mergeRoute, keys.write, {
      body: { issueIds: [one.id, two.id, three.id], confirm: "true" },
    });
    expect(done.body).toMatchObject({
      merged: true,
      summary: "Merged WEB-2, WEB-3 into WEB-1.",
      into: { id: one.id, timesSeen: 9 },
    });
    expect(
      db
        .select({ id: issue.id })
        .from(issue)
        .all()
        .map((r) => r.id),
    ).not.toContain(two.id);
    expect(
      db
        .select({ hash: issueHash.groupHash })
        .from(issueHash)
        .where(eq(issueHash.issueId, one.id))
        .all()
        .map((r) => r.hash)
        .sort(),
    ).toEqual(["1", "2", "3"]);
    expect(
      db
        .select()
        .from(auditEvent)
        .where(eq(auditEvent.action, "issues.merged"))
        .all(),
    ).toMatchObject([{ teamId: "u1", actorId: "u1", targetId: one.id }]);
  });

  it("refuses one issue, two apps, a bad confirm and another team's", async () => {
    const before = snapshot();
    for (const [body, status] of [
      [{ issueIds: ["WEB-1"], confirm: true }, 400],
      [{ issueIds: ["WEB-1", "web-1"], confirm: true }, 400],
      [{ issueIds: ["WEB-1", "SHOP-1"], confirm: true }, 400],
      [{ issueIds: ["WEB-1", "WEB-2"], confirm: "yes" }, 400],
      [{ issueIds: "WEB-1,WEB-2", confirm: true }, 400],
      [{ issueIds: ["WEB-1", issueOf(theirs, 1).id], confirm: true }, 404],
    ] as const) {
      const res = await call(mergeRoute, keys.write, { body });
      expect(res.status, JSON.stringify(body)).toBe(status);
    }
    expect(snapshot()).toBe(before);
  });
});

describe("events", () => {
  it("searches as Explore does, newest first, with a cursor", async () => {
    const first = await call(eventsRoute, keys.write, {
      query: "?apps=web&limit=3",
    });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const page = first.body.events as Array<Record<string, unknown>>;
    expect(page.map((e) => e.id)).toEqual([hex("1"), hex("2"), hex("3")]);
    expect(page[0]).toMatchObject({
      app: { id: web.id, slug: "web" },
      issue: { id: issueOf(web, 1).id, shortId: "WEB-1" },
      level: { key: "error", label: "Error" },
    });
    const second = await call(eventsRoute, keys.write, {
      query: `?apps=web&limit=3&cursor=${String(first.body.cursor)}`,
    });
    expect(
      (second.body.events as Array<{ id: string; issue: unknown }>).map((e) => [
        e.id,
        e.issue,
      ]),
    ).toEqual([[hex("a"), { id: issueOf(web, 2).id, shortId: "WEB-2" }]]);
    expect(second.body.cursor).toBeNull();
    // Explore's own pages read the same cursor; one it did not write is refused.
    const notOurs = Buffer.from(JSON.stringify({ t: 1, i: "x" })).toString(
      "base64url",
    );
    for (const cursor of ["nope", notOurs]) {
      const res = await call(eventsRoute, keys.write, {
        query: `?apps=web&cursor=${cursor}`,
      });
      expect(res.status, cursor).toBe(400);
    }
  });

  it("reads levels by label, fields and words into Explore's query", async () => {
    const res = await call(eventsRoute, keys.write, {
      query:
        "?apps=web&level=Warning&category=billing&field=route:/pay&q=slow%20browser:Firefox&environment=production&range=24h",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const q = asked.find((a) => a.sql.includes("AS lvl"));
    expect(q?.params).toMatchObject({
      apps: [web.num],
      env: "production",
      text: "",
      // No event named browser yet, so it is no field: words, as in Explore,
      // each found on its own.
      es0: "slow",
      es1: "browser:Firefox",
      elv0: ["warning"],
      ecv0: ["billing"],
    });
    expect(q?.sql).toContain(
      "positionCaseInsensitiveUTF8(title, {es1:String}) > 0",
    );
    expect(Object.values(q?.params ?? {})).toEqual(
      expect.arrayContaining(["/pay", "route"]),
    );
    expect(
      Number(q?.params.to) - Number(q?.params.from),
    ).toBeGreaterThanOrEqual(24 * HOUR);
    for (const query of ["?field=route", "?range=1y", "?apps=nope"])
      expect(
        (await call(eventsRoute, keys.write, { query })).status,
        query,
      ).toBeGreaterThanOrEqual(400);
  });

  it("gets one whole, by id with dashes or not, in an app or any", async () => {
    for (const [eventId, query] of [
      [hex("a"), ""],
      [dashedId(hex("a")), "?app=web"],
    ]) {
      const res = await call(getEventRoute, keys.write, {
        params: { eventId },
        query,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toMatchObject({
        id: hex("a"),
        app: { id: web.id },
        issue: { id: issueOf(web, 2).id, shortId: "WEB-2" },
        event: {
          eventId: hex("a"),
          title: "Slow query",
          exceptions: [
            {},
            { frames: [{}, { vars: { password: "[Filtered]" } }] },
          ],
          request: { url: "https://web.example/pay" },
        },
      });
    }
    for (const [eventId, query] of [
      [hex("a"), "?app=shop"],
      [hex("f"), ""],
      [hex("f"), `?app=${theirs.id}`],
      ["not-an-id", ""],
    ])
      expect(
        (await call(getEventRoute, keys.write, { params: { eventId }, query }))
          .status,
        `${eventId}${query}`,
      ).toBe(404);
    setClickHouseForTests(null);
    expect(
      (
        await call(getEventRoute, keys.write, {
          params: { eventId: hex("a") },
        })
      ).status,
    ).toBe(503);
  });
});

describe("releases and source maps", () => {
  beforeEach(() => {
    db.insert(appRelease)
      .values([
        {
          id: "r1",
          appId: web.id,
          version: "web@1.0.0",
          firstSeen: T - 2 * HOUR,
          lastSeen: T - HOUR,
          events: 4,
          createdAt: T - 2 * HOUR,
        },
        {
          id: "r2",
          appId: web.id,
          version: "web@1.1.0",
          firstSeen: T - HOUR,
          lastSeen: T - MIN,
          events: 9,
          releasedAt: T - HOUR,
          createdAt: T - HOUR,
        },
        {
          id: "r3",
          appId: shop.id,
          version: "shop@2.0.0",
          firstSeen: T - 3 * HOUR,
          createdAt: T - 3 * HOUR,
        },
        {
          id: "r9",
          appId: theirs.id,
          version: "web@1.1.0",
          firstSeen: T,
          createdAt: T,
        },
      ])
      .run();
    db.insert(issueActivity)
      .values({
        id: "act-reg",
        issueId: issueOf(web, 3).id,
        kind: "regressed",
        body: "web@1.1.0",
        createdAt: T - MIN,
      })
      .run();
    db.insert(deploy)
      .values({ id: "dp1", pageId: "p1", version: "v1.1.0", ts: T - HOUR })
      .run();
    db.insert(artifactBundle)
      .values(
        [1, 2, 3].map((n) => ({
          id: `b${n}`,
          appId: web.id,
          checksum: String(n).repeat(40),
          release: n === 3 ? "web@1.1.0" : "web@1.0.0",
          dist: null,
          maps: n,
          debugIds: JSON.stringify([`id-${n}`]),
          size: 1000 * n,
          createdAt: T - (4 - n) * MIN,
        })),
      )
      .run();
  });

  it("lists releases newest first with what each brought, and pages", async () => {
    const first = await call(releasesRoute, keys.write, { query: "?limit=2" });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.releases).toMatchObject([
      {
        id: "r2",
        app: { slug: "web" },
        version: "web@1.1.0",
        events: 9,
        releasedAt: new Date(T - HOUR).toISOString(),
        newIssues: 2,
        regressions: 1,
        resolved: 0,
      },
      { id: "r1", version: "web@1.0.0", newIssues: 1, regressions: 0 },
    ]);
    const second = await call(releasesRoute, keys.write, {
      query: `?limit=2&cursor=${String(first.body.cursor)}`,
    });
    expect(second.body).toMatchObject({
      releases: [{ id: "r3" }],
      cursor: null,
    });
    const shopOnly = await call(releasesRoute, keys.write, {
      query: "?apps=shop",
    });
    expect(shopOnly.body.releases).toMatchObject([{ id: "r3" }]);
  });

  it("gets a release by id or by version in an app, with its issues and deploy", async () => {
    const byId = await call(releaseRoute, keys.write, {
      params: { releaseId: "r2" },
    });
    expect(byId.status, JSON.stringify(byId.body)).toBe(200);
    expect(byId.body).toMatchObject({
      id: "r2",
      newIssues: 2,
      regressions: 1,
      issues: {
        new: [{ shortId: "WEB-1" }, { shortId: "WEB-2" }],
        regressed: [{ shortId: "WEB-3" }],
        resolved: [],
      },
      deploy: { id: "dp1", version: "v1.1.0", pageId: "p1" },
    });
    const byVersion = await call(releaseRoute, keys.write, {
      params: { releaseId: "web@1.1.0" },
      query: "?app=web",
    });
    expect(byVersion.body.id).toBe("r2");
    for (const [releaseId, query] of [
      ["r9", ""],
      ["web@1.1.0", ""],
      ["r2", "?app=shop"],
      ["nope", "?app=web"],
    ])
      expect(
        (await call(releaseRoute, keys.write, { params: { releaseId }, query }))
          .status,
        `${releaseId}${query}`,
      ).toBe(404);
  });

  it("lists an app's bundles newest first, by release, with a cursor", async () => {
    const first = await call(sourcemapsRoute, keys.write, {
      params: { app: "web" },
      query: "?limit=2",
    });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body).toMatchObject({
      app: { id: web.id, slug: "web" },
      bundles: [
        {
          id: "b3",
          checksum: "3".repeat(40),
          release: "web@1.1.0",
          dist: null,
          maps: 3,
          debugIds: ["id-3"],
          size: 3000,
          createdAt: new Date(T - MIN).toISOString(),
        },
        { id: "b2" },
      ],
    });
    const second = await call(sourcemapsRoute, keys.write, {
      params: { app: web.id },
      query: `?limit=2&cursor=${String(first.body.cursor)}`,
    });
    expect(second.body).toMatchObject({
      bundles: [{ id: "b1" }],
      cursor: null,
    });
    const one = await call(sourcemapsRoute, keys.write, {
      params: { app: "web" },
      query: "?release=web@1.1.0",
    });
    expect(one.body.bundles).toMatchObject([{ id: "b3" }]);
    expect(
      (await call(sourcemapsRoute, keys.write, { params: { app: "shop" } }))
        .body.bundles,
    ).toEqual([]);
    expect(
      (
        await call(sourcemapsRoute, keys.write, {
          params: { app: theirs.id },
        })
      ).status,
    ).toBe(404);
  });
});

describe("who may", () => {
  it("lets a read key read and nothing more", async () => {
    expect((await call(issuesRoute, keys.read)).status).toBe(200);
    expect(
      (await call(issueRoute, keys.read, { params: { issueId: "WEB-1" } }))
        .status,
    ).toBe(200);
    const before = snapshot();
    for (const res of [
      await patch(keys.read, "WEB-1", { status: "resolved" }),
      await call(commentRoute, keys.read, {
        params: { issueId: "WEB-1" },
        body: { body: "Hi" },
      }),
      await call(mergeRoute, keys.read, {
        body: { issueIds: ["WEB-1", "WEB-2"] },
      }),
    ])
      expect(res).toMatchObject({
        status: 403,
        body: { error: { code: "read_only" } },
      });
    expect(snapshot()).toBe(before);
  });

  it("keeps a key limited to a page to that page's apps", async () => {
    const listed = await call(issuesRoute, keys.shop);
    expect(
      (listed.body.issues as Array<{ shortId: string }>).map((i) => i.shortId),
    ).toEqual(["SHOP-1"]);
    expect(
      (await call(issueRoute, keys.shop, { params: { issueId: "SHOP-1" } }))
        .status,
    ).toBe(200);
    for (const res of [
      await call(issueRoute, keys.shop, { params: { issueId: "WEB-1" } }),
      await call(issueRoute, keys.shop, {
        params: { issueId: issueOf(web, 1).id },
      }),
      await call(issuesRoute, keys.shop, { query: "?apps=web" }),
      await call(issueEventsRoute, keys.shop, { params: { issueId: "WEB-1" } }),
      await patch(keys.shop, "WEB-1", { status: "resolved" }),
      await call(eventsRoute, keys.shop, { query: "?apps=web" }),
      await call(getEventRoute, keys.shop, { params: { eventId: hex("a") } }),
      await call(sourcemapsRoute, keys.shop, { params: { app: "web" } }),
    ])
      expect(res.status).toBe(404);
  });

  it("refuses another team's ids, and changes nothing of theirs", async () => {
    const theirIssue = issueOf(theirs, 1);
    const before = snapshot();
    for (const res of [
      await call(issueRoute, keys.write, {
        params: { issueId: theirIssue.id },
      }),
      await call(issueRoute, keys.write, { params: { issueId: "THEIRS-1" } }),
      await call(issueEventsRoute, keys.write, {
        params: { issueId: theirIssue.id },
      }),
      await patch(keys.write, theirIssue.id, { status: "resolved" }),
      await call(commentRoute, keys.write, {
        params: { issueId: theirIssue.id },
        body: { body: "Hi" },
      }),
      await call(mergeRoute, keys.write, {
        body: { issueIds: [theirIssue.id, issueOf(theirs, 1).id, "WEB-1"] },
      }),
    ])
      expect(res.status).toBe(404);
    expect(snapshot()).toBe(before);
    // Their own key reaches it.
    expect(
      (
        await call(issueRoute, keys.theirs, {
          params: { issueId: theirIssue.id },
        })
      ).status,
    ).toBe(200);
  });
});

describe("the MCP tools", () => {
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
      error?: { message: string };
      result: {
        tools?: Array<{
          name: string;
          annotations: Record<string, unknown>;
          inputSchema: { properties: Record<string, unknown> };
        }>;
        content?: Array<{ text: string }>;
        isError?: boolean;
      };
    };
  }

  async function tool(secret: string, name: string, args: unknown) {
    const answer = await mcp(secret, "tools/call", { name, arguments: args });
    // A tool the key is not shown is unknown to it: a protocol error.
    const text = answer.error?.message ?? answer.result.content?.[0].text ?? "";
    return {
      error: answer.error !== undefined || answer.result.isError === true,
      text,
      json: () => JSON.parse(text) as Record<string, unknown>,
    };
  }

  const READERS = [
    "list_issues",
    "get_issue",
    "list_issue_events",
    "search_events",
    "get_event",
    "list_releases",
    "get_release",
    "list_sourcemaps",
  ];
  const WRITERS = [
    "update_issue",
    "update_issues",
    "comment_on_issue",
    "merge_issues",
  ];

  it("offers them, the readers to a read key, with hints", async () => {
    const listed = async (secret: string) =>
      (await mcp(secret, "tools/list")).result.tools ?? [];
    const all = await listed(keys.write);
    expect(all.map((t) => t.name)).toEqual(
      expect.arrayContaining([...READERS, ...WRITERS]),
    );
    const hints = Object.fromEntries(all.map((t) => [t.name, t.annotations]));
    for (const name of READERS)
      expect(hints[name], name).toEqual({
        readOnlyHint: true,
        openWorldHint: false,
      });
    expect(hints.comment_on_issue).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    });
    for (const name of ["update_issue", "update_issues", "merge_issues"])
      expect(hints[name], name).toEqual({
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      });
    // Each names its app argument, and takes it.
    const { issueTools } = await import("./mcp-tools-issues");
    for (const t of issueTools(
      {
        key: { id: "k", userId: "u1", pageId: null } as never,
        userId: "u1",
        write: true,
      },
      null,
    )) {
      expect(t.appArg, t.name).toBe("appId");
      expect(
        (t.inputSchema.properties as Record<string, unknown>).appId,
        t.name,
      ).toBeDefined();
    }
    const read = (await listed(keys.read)).map((t) => t.name);
    expect(read).toEqual(expect.arrayContaining(READERS));
    for (const name of WRITERS) expect(read).not.toContain(name);
  });

  it("answer as the REST calls do", async () => {
    const pairs: Array<[string, unknown, () => Promise<{ body: Body }>]> = [
      [
        "list_issues",
        { apps: ["web"], limit: 2 },
        () => call(issuesRoute, keys.write, { query: "?apps=web&limit=2" }),
      ],
      [
        "get_issue",
        { issueId: "WEB-1" },
        () => call(issueRoute, keys.write, { params: { issueId: "WEB-1" } }),
      ],
      [
        "list_issue_events",
        { issueId: "WEB-1", environment: "production" },
        () =>
          call(issueEventsRoute, keys.write, {
            params: { issueId: "WEB-1" },
            query: "?environment=production",
          }),
      ],
      [
        "search_events",
        { appId: "web", q: "boom" },
        () => call(eventsRoute, keys.write, { query: "?app=web&q=boom" }),
      ],
      [
        "get_event",
        { eventId: hex("a") },
        () =>
          call(getEventRoute, keys.write, { params: { eventId: hex("a") } }),
      ],
      ["list_releases", {}, () => call(releasesRoute, keys.write)],
      [
        "list_sourcemaps",
        { appId: "web" },
        () => call(sourcemapsRoute, keys.write, { params: { app: "web" } }),
      ],
    ];
    for (const [name, args, rest] of pairs) {
      const got = await tool(keys.write, name, args);
      expect(got.error, `${name}: ${got.text}`).toBe(false);
      // Times in the activity and the counts are read again; the shapes match.
      expect(got.json(), name).toEqual((await rest()).body);
    }
  });

  it("change, comment and merge with confirm only, held to the app appId names", async () => {
    const updated = await tool(keys.write, "update_issue", {
      issueId: "WEB-1",
      priority: "medium",
      assignee: "ana@example.com",
    });
    expect(updated.json()).toMatchObject({
      priority: "medium",
      assignee: { id: "u3" },
    });
    const commented = await tool(keys.write, "comment_on_issue", {
      issueId: "WEB-1",
      body: "Looking.",
    });
    expect(commented.json()).toMatchObject({ body: "Looking.", by: "Owner" });
    const before = snapshot();
    const preview = await tool(keys.write, "merge_issues", {
      issueIds: ["WEB-1", "WEB-2"],
    });
    expect(preview.json()).toMatchObject({ merged: false });
    expect(snapshot()).toBe(before);
    // appId holds every call to its app.
    for (const [name, args] of [
      ["get_issue", { issueId: "WEB-1", appId: "shop" }],
      ["update_issue", { issueId: "WEB-1", appId: "shop", priority: "low" }],
      ["merge_issues", { issueIds: ["WEB-1", "WEB-2"], appId: "shop" }],
      ["get_event", { eventId: hex("a"), appId: "shop" }],
      ["get_release", { releaseId: "r1", appId: "shop" }],
      ["list_issues", { appId: theirs.id }],
    ] as const) {
      const refused = await tool(keys.write, name, args);
      expect(refused.error, name).toBe(true);
    }
    expect(snapshot()).toBe(before);
    const listed = await tool(keys.write, "list_issues", {
      appId: "shop",
      apps: ["web"],
    });
    expect(
      (listed.json().issues as Array<{ shortId: string }>).map(
        (i) => i.shortId,
      ),
    ).toEqual(["SHOP-1"]);
    const merged = await tool(keys.write, "merge_issues", {
      issueIds: ["WEB-1", "WEB-2"],
      appId: "web",
      confirm: true,
    });
    expect(merged.json()).toMatchObject({ merged: true });
    // A read key is not offered it.
    const refused = await tool(keys.read, "update_issue", {
      issueId: "WEB-1",
      priority: "low",
    });
    expect(refused.error).toBe(true);
  });
});
