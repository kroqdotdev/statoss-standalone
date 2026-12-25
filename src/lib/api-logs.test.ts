import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DELETE as removeLogAlertRoute,
  GET as logAlertRoute,
  PATCH as changeLogAlertRoute,
} from "@/app/api/v1/apps/[app]/log-alerts/[ruleId]/route";
import {
  GET as logAlertsRoute,
  POST as addLogAlertRoute,
} from "@/app/api/v1/apps/[app]/log-alerts/route";
import { GET as facetsRoute } from "@/app/api/v1/logs/facets/route";
import { GET as lineRoute } from "@/app/api/v1/logs/[logId]/route";
import { GET as patternsRoute } from "@/app/api/v1/logs/patterns/route";
import { GET as logsRoute } from "@/app/api/v1/logs/route";
import { GET as tailRoute } from "@/app/api/v1/logs/tail/route";
import { GET as volumeRoute } from "@/app/api/v1/logs/volume/route";
import { POST as appMcpRoute } from "@/app/api/v1/mcp/apps/[app]/route";
import { POST as mcpRoute } from "@/app/api/v1/mcp/route";
import {
  DELETE as deleteViewRoute,
  PATCH as patchViewRoute,
} from "@/app/api/v1/views/[viewId]/route";
import {
  GET as viewsRoute,
  POST as createViewRoute,
} from "@/app/api/v1/views/route";
import { openDb } from "@/db";
import {
  auditEvent,
  issue,
  issueHash,
  oauthClient,
  oauthGrant,
  oauthToken,
  savedView,
  statusPage,
  user,
  type App,
} from "@/db/schema";
import { createApiKey } from "./api-keys";
import { createApp } from "./apps";
import type { ChClient, ChParams } from "./clickhouse";
import { ClickHouseError, setClickHouseForTests } from "./clickhouse";
import { ACCESS_PREFIX, hashSecret } from "./oauth";
import { snapshotDb, testDb } from "./test-db";
import { ensureOwnTeam } from "./teams";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

// On-call can be turned off for a test, to see the log alerts' paths go.
const state = vi.hoisted(() => ({ onCall: true }));
vi.mock("./on-call", async (importOriginal) => {
  const real = await importOriginal<typeof import("./on-call")>();
  return {
    ...real,
    onCallOn: () => state.onCall && real.onCallOn(),
  };
});

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };

const T = Date.now();
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NS = BigInt(1_000_000);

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

let tokens = 0;
/** An OAuth access token for the owner of team u1, held to an app or not. */
function token(appId: string | null): string {
  if (tokens === 0)
    db.insert(oauthClient)
      .values({
        id: "oc",
        kind: "registered",
        name: "Agent",
        uri: null,
        redirectUris: JSON.stringify(["http://127.0.0.1/cb"]),
        applicationType: "native",
        createdAt: T,
        fetchedAt: null,
        expiresAt: null,
      })
      .run();
  const n = ++tokens;
  db.insert(oauthGrant)
    .values({
      id: `og${n}`,
      clientId: "oc",
      userId: "u1",
      teamId: "u1",
      scope: "read write",
      appId,
      resource: "https://statoss.test/api/v1",
      createdAt: T,
      expiresAt: T + DAY,
    })
    .run();
  const secret = `${ACCESS_PREFIX}logs-${n}`;
  db.insert(oauthToken)
    .values({
      id: `ot${n}`,
      grantId: `og${n}`,
      kind: "access",
      tokenHash: hashSecret(secret),
      scope: "read write",
      createdAt: T,
      expiresAt: T + HOUR,
    })
    .run();
  return secret;
}

// ClickHouse, as the logs queries ask it.

interface Line {
  app: number;
  lid: string;
  at: number;
  sev: number;
  body: string;
  service: string;
  environment: string;
  trace: string;
}

let lines: Line[] = [];
let asked: Array<{ sql: string; params: ChParams }> = [];

const tsn = (l: Line) => (BigInt(l.at) * NS + BigInt(l.lid)).toString();
const lineId = (l: Line) =>
  `${tsn(l)}-${BigInt(l.lid).toString(16).padStart(16, "0")}`;

function rowOf(l: Line) {
  return {
    app_num: l.app,
    lid: l.lid,
    tsn: tsn(l),
    sev: l.sev,
    stext: "",
    body: l.body,
    service: l.service,
    environment: l.environment,
    release: "",
    source: "json",
    trace_id: l.trace,
    span_id: "",
    attributes: { route: "/pay" },
    ph: "77",
    // Written when it happened, here.
    om: String(l.at),
  };
}

const newer = (a: Line, b: Line) =>
  BigInt(tsn(b)) > BigInt(tsn(a))
    ? 1
    : BigInt(tsn(b)) < BigInt(tsn(a))
      ? -1
      : 0;

const fakeCh: ChClient = {
  async query<R>(sql: string, params: ChParams = {}) {
    asked.push({ sql, params });
    const apps =
      params.app !== undefined
        ? [Number(params.app)]
        : ((params.apps as number[] | undefined) ?? []).map(Number);
    let mine = lines
      .filter((l) => apps.includes(l.app))
      .filter((l) => !params.env || l.environment === params.env);
    const answer = (rows: unknown[]) => rows as R[];
    if (sql.includes("AS now")) return answer([{ now: String(T) }]);
    if (sql.includes("FROM errors.events"))
      return answer(
        params.trace === "abc123" && apps.includes(web.num)
          ? [{ app_num: web.num, hash: "1", last: String(T) }]
          : [],
      );
    // Facets: the newest minutes hold every line; then the columns, the
    // commonest keys and their values.
    if (sql.includes("AS acc")) return answer([]);
    const n = String(mine.length);
    const top = (item: string, count: string) => [{ item, count, error: "0" }];
    if (sql.includes("AS services"))
      return answer([
        {
          lines: n,
          l1: "0",
          l2: "0",
          l3: "0",
          l4: "0",
          l5: n,
          l6: "0",
          services: mine.length ? top("api", n) : [],
          environments: mine.length ? top("production", n) : [],
        },
      ]);
    if (sql.includes("toString(k)) AS top"))
      return answer([{ top: mine.length ? top("route", "1") : [] }]);
    if (sql.includes("GROUP BY k"))
      return answer([{ k: "route", n: "1", top: top("/pay", "1") }]);
    if (sql.includes("AS b,"))
      return answer(
        mine.length === 0
          ? []
          : [
              {
                b: String(Number(params.from) / Number(params.step)),
                r: 5,
                n: String(mine.length),
              },
            ],
      );
    if (sql.includes("GROUP BY pattern_hash")) {
      const newest = mine.sort(newer)[0];
      return answer(
        newest
          ? [
              {
                ph: "77",
                n: String(mine.length),
                first_ms: String(T - HOUR),
                last_ns: tsn(newest),
                last_app: newest.app,
                last_id: newest.lid,
                l1: "0",
                l2: "0",
                l3: "0",
                l4: "0",
                l5: String(mine.length),
                l6: "0",
              },
            ]
          : [],
      );
    }
    if (sql.includes("{a0:UInt32}"))
      return answer(
        lines
          .filter(
            (l) => l.app === Number(params.a0) && l.lid === String(params.i0),
          )
          .map((l) => ({ ...rowOf(l), pattern: "line <*>" })),
      );
    if (!sql.includes("AS lid")) return answer([]);
    if (sql.includes("AND id = {id:UInt64}") && params.svc === undefined)
      return answer(
        mine
          .filter((l) => tsn(l) === params.tsn && l.lid === params.id)
          .map(rowOf),
      );
    if (params.svc !== undefined) {
      const at = BigInt(String(params.tsn));
      const before = sql.includes("ORDER BY ts DESC");
      mine = mine
        .filter((l) => l.service === params.svc)
        .filter((l) => (before ? BigInt(tsn(l)) < at : BigInt(tsn(l)) > at))
        .sort(newer);
      return answer((before ? mine : mine.reverse()).map(rowOf));
    }
    if (sql.includes("observed")) {
      if (params.o !== undefined)
        return answer(
          mine
            .filter((l) => l.at > Number(params.o))
            .sort(newer)
            .reverse()
            .slice(0, Number(params.lim))
            .map(rowOf),
        );
      return answer(mine.sort(newer).slice(0, Number(params.lim)).map(rowOf));
    }
    return answer(
      mine
        .filter((l) => l.at >= Number(params.from) && l.at < Number(params.to))
        .filter(
          (l) =>
            params.cts === undefined ||
            BigInt(tsn(l)) < BigInt(String(params.cts)),
        )
        .sort(newer)
        .slice(0, Number(params.lim))
        .map(rowOf),
    );
  },
  async insert() {},
};

beforeEach(() => {
  state.onCall = true;
  handle = testDb();
  globals.__statossDb = handle;
  db = handle.db;
  ensureOwnTeam(db, { id: "u1", name: "Owner" });
  db.insert(statusPage)
    .values({ id: "p9", userId: "u1", name: "Shop", slug: "shop" })
    .run();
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
  keys.write = key("u1", "CI", "write");
  keys.read = key("u1", "Read", "read");
  keys.shop = key("u1", "Shop CI", "write", "p9");
  keys.theirs = key("u2", "Theirs", "write");
  tokens = 0;
  const line = (
    app: App,
    lid: number,
    ago: number,
    over: Partial<Line> = {},
  ): Line => ({
    app: app.num,
    lid: String(lid),
    at: T - ago,
    sev: 9,
    body: `line ${lid}`,
    service: "api",
    environment: "production",
    trace: "",
    ...over,
  });
  lines = [
    line(web, 1, MIN, { sev: 17, trace: "abc123", body: "GET /pay 500" }),
    line(web, 2, 2 * MIN),
    line(web, 3, 3 * MIN, { environment: "staging" }),
    line(shop, 4, 4 * MIN),
    line(theirs, 5, MIN, { body: "theirs" }),
  ];
  // web's issue, whose events carry the trace "abc123".
  db.insert(issue)
    .values({
      id: "is1",
      appId: web.id,
      num: 1,
      title: "TypeError: boom",
      level: "error",
      firstSeen: T - HOUR,
      lastSeen: T,
      createdAt: T,
    })
    .run();
  db.insert(issueHash)
    .values({ appId: web.id, groupHash: "1", issueId: "is1" })
    .run();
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

/** Calls a route with a credential, as a request from outside would. */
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
  const text = await res.text();
  return {
    status: res.status,
    body: (text === "" ? {} : JSON.parse(text)) as Body,
  };
}

const snapshot = () =>
  snapshotDb(handle.sqlite, {
    api_key: ["last_used_at"],
    oauth_grant: ["last_used_at"],
  });

const bodies = (res: { body: Body }) =>
  ((res.body.logs ?? []) as Array<{ body: string }>).map((l) => l.body);

const range = `from=${T - DAY}&to=${T + 1}`;

const make = (secret: string, body: unknown) =>
  call(createViewRoute, secret, { body });

describe("searching and tailing", () => {
  it("answers the key's apps' lines newest first, a page at a time", async () => {
    const first = await call(logsRoute, keys.write, {
      query: `?${range}&limit=2`,
    });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(bodies(first)).toEqual(["GET /pay 500", "line 2"]);
    expect((first.body.logs as Array<Record<string, unknown>>)[0]).toEqual({
      id: lineId(lines[0]),
      appId: web.id,
      appSlug: "web",
      time: expect.stringMatching(/\.\d{9}Z$/),
      severity: 17,
      level: "error",
      levelLabel: "Error",
      body: "GET /pay 500",
      service: "api",
      environment: "production",
      release: "",
      source: "json",
      traceId: "abc123",
      spanId: "",
      attributes: { route: "/pay" },
      pattern: "77",
    });
    expect(asked[0].params.apps).toEqual(
      expect.arrayContaining([web.num, shop.num]),
    );
    const next = await call(logsRoute, keys.write, {
      query: `?${range}&limit=2&cursor=${String(first.body.cursor)}`,
    });
    expect(bodies(next)).toEqual(["line 3", "line 4"]);
    expect(next.body.cursor).toBeNull();
  });

  it("holds the search to the apps, environment and search asked, and refuses what does not read", async () => {
    expect(
      bodies(
        await call(logsRoute, keys.write, {
          query: `?${range}&apps=shop&environment=production`,
        }),
      ),
    ).toEqual(["line 4"]);
    expect(
      bodies(
        await call(logsRoute, keys.write, {
          query: `?${range}&app=web&environment=staging`,
        }),
      ),
    ).toEqual(["line 3"]);
    await call(logsRoute, keys.write, {
      query: "?q=level:error%20timeout&range=1h",
    });
    expect(asked.at(-1)?.params).toMatchObject({ lq0: 17, lq1: 20 });
    for (const [query, status] of [
      ["?range=90d", 400],
      ["?range=1h&limit=0", 400],
      ["?limit=101", 400],
      ["?limit=ten", 400],
      ["?cursor=nope", 400],
      ["?q=/(/", 400],
      ["?from=yesterday", 400],
      [`?from=${T - 40 * DAY}&to=${T}`, 400],
      ["?environment=" + "e".repeat(65), 400],
      ["?apps=nope", 404],
      [`?apps=${theirs.id}`, 404],
    ] as const)
      expect((await call(logsRoute, keys.write, { query })).status, query).toBe(
        status,
      );
  });

  it("tails from a token, oldest first, and keeps the token when nothing is new", async () => {
    const first = await call(tailRoute, keys.write, { query: "?apps=web" });
    expect(first.status).toBe(200);
    expect(bodies(first)).toEqual(["line 3", "line 2", "GET /pay 500"]);
    const after = String(first.body.after);
    const again = await call(tailRoute, keys.write, {
      query: `?apps=web&after=${after}`,
    });
    expect(again.body).toEqual({ logs: [], after });
    lines.push({
      app: web.num,
      lid: "9",
      at: T + 1_000,
      sev: 9,
      body: "new",
      service: "api",
      environment: "production",
      trace: "",
    });
    const more = await call(tailRoute, keys.write, {
      query: `?apps=web&after=${after}`,
    });
    expect(bodies(more)).toEqual(["new"]);
    expect(more.body.after).not.toBe(after);
    for (const query of ["?after=garbage", "?limit=501"])
      expect((await call(tailRoute, keys.write, { query })).status).toBe(400);
  });
});

describe("one line", () => {
  it("reads it with the lines around it and its trace's issues", async () => {
    const id = lineId(lines[1]);
    const res = await call(lineRoute, keys.write, {
      params: { logId: id },
      query: "?app=web",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ id, body: "line 2", issues: [] });
    const context = res.body.context as Record<string, Array<{ body: string }>>;
    expect(context.before.map((l) => l.body)).toEqual(["line 3"]);
    expect(context.after.map((l) => l.body)).toEqual(["GET /pay 500"]);

    const traced = await call(lineRoute, keys.write, {
      params: { logId: lineId(lines[0]) },
      query: `?app=${web.id}`,
    });
    expect(traced.body.issues).toEqual([
      expect.objectContaining({
        id: "is1",
        shortId: "WEB-1",
        app: { id: web.id, name: "Web", slug: "web" },
        level: { key: "error", label: "Error", color: "red" },
        counts: null,
      }),
    ]);
    for (const [query, logId, status] of [
      ["", id, 400],
      ["?app=shop", id, 404],
      [`?app=${theirs.id}`, lineId(lines[4]), 404],
      ["?app=web", "nonsense", 404],
      ["?app=web", lineId(lines[3]), 404],
    ] as const)
      expect(
        (await call(lineRoute, keys.write, { params: { logId }, query }))
          .status,
        `${query} ${logId}`,
      ).toBe(status);
  });
});

describe("volume, facets and patterns", () => {
  it("answer over the key's apps and the range", async () => {
    const volume = await call(volumeRoute, keys.write, {
      query: `?${range}&apps=web`,
    });
    expect(volume.status).toBe(200);
    expect(volume.body).toMatchObject({
      interval: 900,
      source: "volume",
      total: 3,
      levels: { error: 3 },
    });
    const facets = await call(facetsRoute, keys.write, {
      query: `?${range}&apps=web`,
    });
    expect(facets.body).toMatchObject({
      lines: 3,
      sampled: false,
      services: [{ value: "api", count: 3 }],
      attributes: [{ key: "route", values: [{ value: "/pay", count: 1 }] }],
    });
    const patterns = await call(patternsRoute, keys.write, {
      query: `?${range}&apps=web&limit=5`,
    });
    expect(patterns.body.patterns).toEqual([
      expect.objectContaining({
        hash: "77",
        text: "line <*>",
        sample: "GET /pay 500",
        sampleAppId: web.id,
        count: 3,
      }),
    ]);
    for (const route of [volumeRoute, facetsRoute, patternsRoute])
      expect(
        (await call(route, keys.write, { query: `?apps=${theirs.id}` })).status,
      ).toBe(404);
    expect(
      (await call(patternsRoute, keys.write, { query: "?limit=51" })).status,
    ).toBe(400);
  });

  it("says logs are not available when ClickHouse is not there, and too broad when it stops", async () => {
    setClickHouseForTests(null);
    const missing = await call(logsRoute, keys.write);
    expect([missing.status, missing.body.error?.code]).toEqual([
      503,
      "unavailable",
    ]);
    setClickHouseForTests({
      query: async () => {
        throw new Error("ClickHouse answered 408: Code: 159. Timeout exceeded");
      },
      insert: async () => {},
    });
    const broad = await call(facetsRoute, keys.write);
    expect([broad.status, broad.body.error?.code]).toEqual([422, "too_broad"]);
  });
});

describe("saved views", () => {
  it("saves, lists, changes and removes the team's views, removal confirmed", async () => {
    const made = await make(keys.write, {
      area: "logs",
      name: "Checkout errors",
      query: "level:>=error",
      filters: { apps: ["web", shop.id], range: "7d" },
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body).toMatchObject({
      area: "logs",
      name: "Checkout errors",
      query: "level:>=error",
      filters: { apps: [web.id, shop.id], range: "7d" },
      createdBy: "u1",
      url: expect.stringMatching(/\/app\/logs\?view=/),
    });
    const id = String(made.body.id);
    await make(keys.write, { area: "issues", name: "Mine" });
    const logsViews = await call(viewsRoute, keys.write, {
      query: "?area=logs",
    });
    expect(
      (logsViews.body.views as Array<{ name: string }>).map((v) => v.name),
    ).toEqual(["Checkout errors"]);
    expect(
      ((await call(viewsRoute, keys.write)).body.views as unknown[]).length,
    ).toBe(2);
    const changed = await call(patchViewRoute, keys.write, {
      params: { viewId: id },
      method: "PATCH",
      body: { name: "Checkout", filters: { range: "1h" } },
    });
    expect(changed.body).toMatchObject({
      name: "Checkout",
      filters: { range: "1h" },
    });
    const before = snapshot();
    const preview = await call(deleteViewRoute, keys.write, {
      params: { viewId: id },
      method: "DELETE",
    });
    expect(preview.body).toMatchObject({
      done: false,
      confirm: true,
      view: { id },
      summary: expect.stringContaining('"confirm": true'),
    });
    expect(snapshot()).toBe(before);
    const gone = await call(deleteViewRoute, keys.write, {
      params: { viewId: id },
      method: "DELETE",
      query: "?confirm=true",
    });
    expect(gone.status).toBe(204);
    expect(
      (
        await call(deleteViewRoute, keys.write, {
          params: { viewId: id },
          method: "DELETE",
          query: "?confirm=true",
        })
      ).status,
    ).toBe(404);
  });

  it("refuses what does not read, another team's views and apps, and writes to a read key", async () => {
    for (const [body, status] of [
      [{ area: "boards", name: "A" }, 400],
      [{ area: "logs", name: "" }, 400],
      [{ area: "logs", name: "A", query: "/(/" }, 400],
      [{ area: "logs", name: "A", filters: { tab: "resolved" } }, 400],
      [{ area: "logs", name: "A", filters: { apps: [theirs.id] } }, 404],
      [{ area: "logs", name: "A", filters: { apps: ["nope"] } }, 404],
    ] as const)
      expect((await make(keys.write, body)).status, JSON.stringify(body)).toBe(
        status,
      );
    expect(
      (await call(viewsRoute, keys.write, { query: "?area=boards" })).status,
    ).toBe(400);
    db.insert(savedView)
      .values({
        id: "vw-theirs",
        teamId: "u2",
        area: "logs",
        name: "Theirs",
        createdAt: T,
        updatedAt: T,
      })
      .run();
    const before = snapshot();
    expect(
      (
        await call(patchViewRoute, keys.write, {
          params: { viewId: "vw-theirs" },
          method: "PATCH",
          body: { name: "Mine now" },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call(deleteViewRoute, keys.write, {
          params: { viewId: "vw-theirs" },
          method: "DELETE",
          query: "?confirm=true",
        })
      ).status,
    ).toBe(404);
    expect(
      JSON.stringify((await call(viewsRoute, keys.write)).body),
    ).not.toContain("vw-theirs");
    const read = await make(keys.read, { area: "logs", name: "A" });
    expect([read.status, read.body.error?.code]).toEqual([403, "read_only"]);
    // A read key is refused before any view is looked up.
    expect(
      (
        await call(deleteViewRoute, keys.read, {
          params: { viewId: "vw-theirs" },
          method: "DELETE",
        })
      ).status,
    ).toBe(403);
    expect((await call(viewsRoute, keys.read)).status).toBe(200);
    expect(snapshot()).toBe(before);
  });
});

describe("who may", () => {
  it("shows a key held to a page its page's apps only, in lines and views", async () => {
    await call(logsRoute, keys.shop, { query: "?range=1h" });
    expect(asked.at(-1)?.params.apps).toEqual([shop.num]);
    expect(
      (await call(logsRoute, keys.shop, { query: "?apps=web" })).status,
    ).toBe(404);
    expect(
      (
        await call(lineRoute, keys.shop, {
          params: { logId: lineId(lines[0]) },
          query: "?app=web",
        })
      ).status,
    ).toBe(404);
    const wide = await make(keys.write, {
      area: "logs",
      name: "Both",
      filters: { apps: ["web", "shop"] },
    });
    // Its apps are cut to the key's; it cannot change or remove the view.
    const seen = (await call(viewsRoute, keys.shop)).body.views as Array<{
      filters: { apps: string[] };
    }>;
    expect(seen.map((v) => v.filters.apps)).toEqual([[shop.id]]);
    const before = snapshot();
    expect(
      (
        await call(patchViewRoute, keys.shop, {
          params: { viewId: String(wide.body.id) },
          method: "PATCH",
          body: { name: "Mine" },
        })
      ).status,
    ).toBe(404);
    expect((await make(keys.shop, { area: "logs", name: "All" })).status).toBe(
      400,
    );
    expect(
      (
        await make(keys.shop, {
          area: "logs",
          name: "Web",
          filters: { apps: ["web"] },
        })
      ).status,
    ).toBe(404);
    expect(snapshot()).toBe(before);
    expect(
      (
        await make(keys.shop, {
          area: "logs",
          name: "Shop",
          filters: { apps: ["shop"] },
        })
      ).status,
    ).toBe(201);
  });

  it("holds a token held to one app to that app, and keeps it from the team's views", async () => {
    const held = token(web.id);
    await call(logsRoute, held, { query: "?range=1h" });
    expect(asked.at(-1)?.params.apps).toEqual([web.num]);
    expect((await call(logsRoute, held, { query: "?apps=shop" })).status).toBe(
      404,
    );
    expect(
      (
        await call(lineRoute, held, {
          params: { logId: lineId(lines[0]) },
          query: "?app=web",
        })
      ).status,
    ).toBe(200);
    for (const res of [
      await call(viewsRoute, held),
      await make(held, { area: "logs", name: "A" }),
      await call(patchViewRoute, held, {
        params: { viewId: "x" },
        method: "PATCH",
        body: { name: "B" },
      }),
      await call(deleteViewRoute, held, {
        params: { viewId: "x" },
        method: "DELETE",
      }),
    ])
      expect(res.status).toBe(404);
    // A token for the whole team reaches the views.
    expect((await call(viewsRoute, token(null))).status).toBe(200);
  });
});

describe("the MCP tools", () => {
  async function mcp(
    secret: string,
    method: string,
    params?: unknown,
    route: (request: Request, ctx: never) => Promise<Response> = mcpRoute,
    app?: string,
  ) {
    const res = await route(
      new Request("https://statoss.test/api/v1/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${secret}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
      { params: Promise.resolve({ app }) } as never,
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
    const text = answer.error?.message ?? answer.result.content?.[0].text ?? "";
    return {
      error: answer.error !== undefined || answer.result.isError === true,
      text,
      json: () => JSON.parse(text) as Record<string, unknown>,
    };
  }

  const READERS = [
    "search_logs",
    "tail_logs",
    "get_log",
    "log_volume",
    "log_facets",
    "log_patterns",
  ];
  const listed = async (secret: string) =>
    (await mcp(secret, "tools/list")).result.tools ?? [];

  it("offers them, the readers to a read key, with hints", async () => {
    const all = await listed(keys.write);
    expect(all.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        ...READERS,
        "list_views",
        "save_view",
        "remove_view",
      ]),
    );
    const hints = Object.fromEntries(all.map((t) => [t.name, t.annotations]));
    for (const name of [...READERS, "list_views"])
      expect(hints[name], name).toEqual({
        readOnlyHint: true,
        openWorldHint: false,
      });
    expect(hints.save_view).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    });
    expect(hints.remove_view).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    });
    // The readers name their app argument; views are the team's.
    const { logTools } = await import("./mcp-tools-logs");
    for (const t of logTools(
      {
        key: { id: "k", userId: "u1", pageId: null } as never,
        userId: "u1",
        write: true,
      },
      null,
    )) {
      expect(t.appArg, t.name).toBe(
        t.name.endsWith("_view") || t.name === "list_views"
          ? undefined
          : "appId",
      );
      if (t.appArg)
        expect(t.inputSchema.properties as object, t.name).toHaveProperty(
          "appId",
        );
    }
    const read = (await listed(keys.read)).map((t) => t.name);
    expect(read).toEqual(expect.arrayContaining([...READERS, "list_views"]));
    expect(read).not.toContain("save_view");
    expect(read).not.toContain("remove_view");
    // An app's own address and a token held to an app: the readers only.
    const atApp = (
      (await mcp(keys.write, "tools/list", undefined, appMcpRoute, "web"))
        .result.tools ?? []
    ).map((t) => t.name);
    expect(atApp).toEqual(expect.arrayContaining(READERS));
    expect(atApp).not.toContain("list_views");
    const held = (await listed(token(web.id))).map((t) => t.name);
    expect(held).toEqual(expect.arrayContaining(READERS));
    expect(held).not.toContain("save_view");
  });

  it("answer as the REST calls do", async () => {
    const after = (
      await call(tailRoute, keys.write, { query: "?apps=web&limit=1" })
    ).body.after as string;
    await call(createViewRoute, keys.write, {
      body: { area: "logs", name: "Errors", query: "level:error" },
    });
    const pairs: Array<[string, unknown, () => Promise<{ body: Body }>]> = [
      [
        "search_logs",
        { apps: ["web"], from: String(T - DAY), to: String(T + 1), limit: 2 },
        () =>
          call(logsRoute, keys.write, { query: `?apps=web&${range}&limit=2` }),
      ],
      [
        "tail_logs",
        { appId: "web", after },
        () => call(tailRoute, keys.write, { query: `?app=web&after=${after}` }),
      ],
      [
        "get_log",
        { logId: lineId(lines[0]), appId: "web" },
        () =>
          call(lineRoute, keys.write, {
            params: { logId: lineId(lines[0]) },
            query: "?app=web",
          }),
      ],
      [
        "log_volume",
        {
          from: new Date(T - DAY).toISOString(),
          to: new Date(T).toISOString(),
        },
        () =>
          call(volumeRoute, keys.write, {
            query: `?from=${new Date(T - DAY).toISOString()}&to=${new Date(T).toISOString()}`,
          }),
      ],
      [
        "log_facets",
        { appId: "web", from: String(T - DAY), to: String(T + 1) },
        () => call(facetsRoute, keys.write, { query: `?app=web&${range}` }),
      ],
      [
        "log_patterns",
        { apps: ["web", "shop"], from: String(T - DAY), to: String(T + 1) },
        () =>
          call(patternsRoute, keys.write, {
            query: `?apps=web,shop&${range}`,
          }),
      ],
      [
        "list_views",
        { area: "logs" },
        () => call(viewsRoute, keys.write, { query: "?area=logs" }),
      ],
    ];
    for (const [name, args, rest] of pairs) {
      const got = await tool(keys.write, name, args);
      expect(got.error, `${name}: ${got.text}`).toBe(false);
      expect(got.json(), name).toEqual((await rest()).body);
    }
  });

  it("save and remove views with confirm only, held to what the key reaches", async () => {
    const saved = await tool(keys.write, "save_view", {
      area: "logs",
      name: "Pay",
      query: "route:/pay",
      filters: { apps: ["web"] },
    });
    expect(saved.json()).toMatchObject({
      name: "Pay",
      filters: { apps: [web.id] },
    });
    const id = String(saved.json().id);
    const renamed = await tool(keys.write, "save_view", {
      viewId: id,
      name: "Payments",
    });
    expect(renamed.json()).toMatchObject({ id, name: "Payments" });
    const before = snapshot();
    const preview = await tool(keys.write, "remove_view", { viewId: id });
    expect(preview.json()).toMatchObject({ done: false, confirm: true });
    expect(snapshot()).toBe(before);
    for (const [name, args] of [
      [
        "save_view",
        { area: "logs", name: "X", filters: { apps: [theirs.id] } },
      ],
      ["save_view", { viewId: "nope", name: "X" }],
      ["remove_view", { viewId: "nope", confirm: true }],
      ["get_log", { logId: lineId(lines[4]), appId: theirs.id }],
      ["search_logs", { appId: theirs.id }],
    ] as const) {
      const refused = await tool(keys.write, name, args);
      expect(refused.error, name).toBe(true);
    }
    expect(snapshot()).toBe(before);
    const removed = await tool(keys.write, "remove_view", {
      viewId: id,
      confirm: true,
    });
    expect(removed.json()).toMatchObject({ done: true, removed: { id } });
    // A read key is not offered it.
    expect(
      (await tool(keys.read, "save_view", { area: "logs", name: "R" })).error,
    ).toBe(true);
  });
});

describe("log alert rules", () => {
  const add = (body: unknown = {}, secret = keys.write, ref = "web") =>
    call(addLogAlertRoute, secret, { params: { app: ref }, body });
  const one = (id: string, secret = keys.write, ref = "web") =>
    call(logAlertRoute, secret, { params: { app: ref, ruleId: id } });
  const audits = (action: string) =>
    db.select().from(auditEvent).where(eq(auditEvent.action, action)).all();

  it("makes the default rule on the app's page, changes and removes it, confirmed", async () => {
    const created = await add({ name: "Pay errors", query: "level:error" });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const rule = created.body.logAlert as Record<string, unknown>;
    expect(rule).toMatchObject({
      appId: web.id,
      name: "Pay errors",
      pageId: "p1",
      enabled: true,
      query: "level:error",
      kind: "match",
      threshold: 10,
      windowMinutes: 5,
      confirmMinutes: 0,
      recoverMinutes: 5,
      environments: [],
      ownRouting: false,
      paging: "none",
      summary: "At least 10 lines in 5 minutes; level:error",
      firing: false,
      lastCheckedAt: null,
      lastCount: null,
      lastFiredAt: null,
      searchUrl: expect.stringContaining("/app/logs?q=level%3Aerror"),
    });
    const id = String(rule.id);
    expect(
      (await call(logAlertsRoute, keys.write, { params: { app: "web" } })).body,
    ).toEqual({ logAlerts: [rule], cursor: null });
    expect((await one(id)).body).toEqual({ logAlert: rule });

    const changed = await call(changeLogAlertRoute, keys.write, {
      method: "PATCH",
      params: { app: "web", ruleId: id },
      body: {
        kind: "absent",
        windowMinutes: 60,
        environments: ["production"],
        confirmMinutes: 2,
      },
    });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(changed.body.logAlert).toMatchObject({
      id,
      name: "Pay errors",
      kind: "absent",
      threshold: 1,
      windowMinutes: 60,
      confirmMinutes: 2,
      environments: ["production"],
      summary: expect.stringMatching(/^No lines in/),
    });

    const before = snapshot();
    const asked = await call(removeLogAlertRoute, keys.write, {
      method: "DELETE",
      params: { app: "web", ruleId: id },
    });
    expect(asked.body).toMatchObject({
      done: false,
      confirm: true,
      openAlerts: 0,
      logAlert: { id },
    });
    expect(snapshot()).toBe(before);
    const gone = await call(removeLogAlertRoute, keys.write, {
      method: "DELETE",
      params: { app: "web", ruleId: id },
      query: "?confirm=true",
    });
    expect(gone.status).toBe(204);
    expect((await one(id)).status).toBe(404);
    expect(audits("log-rule.created")).toMatchObject([{ targetId: id }]);
    expect(audits("log-rule.changed")).toHaveLength(1);
    expect(audits("log-rule.removed")).toMatchObject([{ targetId: id }]);
  });

  it("says why a rule does not read, refuses a read key, and is not there without on-call", async () => {
    for (const body of [
      { kind: "loud" },
      { threshold: 0 },
      { threshold: "10" },
      { windowMinutes: 2_000 },
      { confirmMinutes: 61 },
      { query: "/(/" },
      { environments: "production" },
      { name: "" },
      { pageId: "p2" },
      { destinationIds: ["nope"], ownRouting: true },
    ])
      expect((await add(body)).status, JSON.stringify(body)).toBe(400);
    const read = await add({}, keys.read);
    expect([read.status, read.body.error?.code]).toEqual([403, "read_only"]);
    expect((await add({}, keys.write, theirs.id)).status).toBe(404);
    const id = String(
      ((await add({ name: "A" })).body.logAlert as { id: string }).id,
    );
    expect((await one(id, keys.read)).status).toBe(200);
    expect((await one(id, keys.theirs, theirs.id)).status).toBe(404);
    state.onCall = false;
    expect((await one(id)).status).toBe(404);
    expect(
      (await call(logAlertsRoute, keys.write, { params: { app: "web" } }))
        .status,
    ).toBe(404);
    expect((await add({ name: "B" })).status).toBe(404);
  });

  it("keeps a key held to a page, and a token held to an app, to rules on their page", async () => {
    // A rule of the shop app on web's page: the shop key does not reach it.
    const elsewhere = String(
      (
        (await add({ name: "Elsewhere", pageId: "p1" }, keys.write, "shop"))
          .body.logAlert as { id: string }
      ).id,
    );
    const own = String(
      (
        (await add({ name: "Own" }, keys.write, "shop")).body.logAlert as {
          id: string;
        }
      ).id,
    );
    const listed = await call(logAlertsRoute, keys.shop, {
      params: { app: "shop" },
    });
    expect(
      (listed.body.logAlerts as Array<{ id: string }>).map((r) => r.id),
    ).toEqual([own]);
    expect((await one(elsewhere, keys.shop, "shop")).status).toBe(404);
    expect((await one(own, keys.shop, "web")).status).toBe(404);
    expect(
      (await add({ name: "Mine", pageId: "p1" }, keys.shop, "shop")).status,
    ).toBe(400);
    expect((await add({ name: "Mine" }, keys.shop, "shop")).status).toBe(201);

    // Held to the shop app: only its page's rules.
    const held = token(shop.id);
    expect((await one(own, held, "shop")).status).toBe(200);
    expect((await one(elsewhere, held, "shop")).status).toBe(404);
    expect(
      (await call(logAlertsRoute, held, { params: { app: "web" } })).status,
    ).toBe(404);
  });

  it("refuses a search ClickHouse refuses, and saves it when ClickHouse cannot be asked", async () => {
    const refusing: ChClient = {
      async query<R>(sql: string, params: ChParams = {}) {
        if (
          sql.startsWith("SELECT match('',") &&
          Object.values(params).includes("pay\\Z")
        )
          throw new ClickHouseError(
            "ClickHouse answered 400: Code: 427. DB::Exception: OptimizedRegularExpression: cannot compile re2: pay\\Z, error: invalid escape sequence: \\Z. Look at https://github.com/google/re2/wiki/Syntax for reference. (CANNOT_COMPILE_REGEXP)",
            400,
          );
        return fakeCh.query<R>(sql, params);
      },
      async insert() {},
    };
    setClickHouseForTests(refusing);
    const refused = await add({ name: "Look", query: "/pay\\Z/" });
    expect([refused.status, refused.body.error?.message]).toEqual([
      400,
      "Logs cannot run this search: cannot compile re2: pay\\Z, error: invalid escape sequence: \\Z.",
    ]);
    const id = String(
      (
        (await add({ name: "Fine", query: "/pay/" })).body.logAlert as {
          id: string;
        }
      ).id,
    );
    const changed = await call(changeLogAlertRoute, keys.write, {
      method: "PATCH",
      params: { app: "web", ruleId: id },
      body: { query: "/pay\\Z/" },
    });
    expect(changed.status).toBe(400);
    // Out of reach: saved, and set apart later if it is refused then.
    setClickHouseForTests(null);
    expect((await add({ name: "Later", query: "/pay\\Z/" })).status).toBe(201);
  });

  it("are tools on MCP that answer as the REST calls do", async () => {
    const id = String(
      ((await add({ name: "Pay" })).body.logAlert as { id: string }).id,
    );
    const call_ = async (secret: string, name: string, args: unknown) => {
      const res = await mcpRoute(
        new Request("https://statoss.test/api/v1/mcp", {
          method: "POST",
          headers: {
            authorization: `Bearer ${secret}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: name === "tools/list" ? name : "tools/call",
            params: name === "tools/list" ? {} : { name, arguments: args },
          }),
        }),
      );
      return (await res.json()) as {
        error?: { message: string };
        result: {
          tools?: Array<{ name: string; annotations: Record<string, unknown> }>;
          content?: Array<{ text: string }>;
          isError?: boolean;
        };
      };
    };
    const tools = (await call_(keys.write, "tools/list", {})).result.tools!;
    const hints = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
    for (const name of ["list_log_alerts", "get_log_alert"])
      expect(hints[name], name).toEqual({
        readOnlyHint: true,
        openWorldHint: false,
      });
    expect(hints.create_log_alert).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    });
    for (const name of ["update_log_alert", "remove_log_alert"])
      expect(hints[name], name).toEqual({
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false,
      });
    const read = (await call_(keys.read, "tools/list", {})).result.tools!.map(
      (t) => t.name,
    );
    expect(read).toContain("list_log_alerts");
    expect(read).not.toContain("create_log_alert");
    state.onCall = false;
    const off = (await call_(keys.write, "tools/list", {})).result.tools!.map(
      (t) => t.name,
    );
    expect(off).toContain("search_logs");
    expect(off).not.toContain("list_log_alerts");
    state.onCall = true;

    const text = async (name: string, args: unknown) => {
      const a = await call_(keys.write, name, args);
      expect(a.result.isError, a.result.content?.[0].text).not.toBe(true);
      return JSON.parse(a.result.content?.[0].text ?? "null") as Body;
    };
    expect(await text("list_log_alerts", { appId: "web" })).toEqual(
      (await call(logAlertsRoute, keys.write, { params: { app: "web" } })).body,
    );
    expect(await text("get_log_alert", { appId: "web", ruleId: id })).toEqual(
      (await one(id)).body,
    );
    const made = await text("create_log_alert", {
      appId: "web",
      name: "Quiet",
      kind: "fewer",
      threshold: 3,
    });
    expect(made.logAlert).toMatchObject({ kind: "fewer", threshold: 3 });
    const changed = await text("update_log_alert", {
      appId: "web",
      ruleId: id,
      enabled: false,
    });
    expect(changed.logAlert).toMatchObject({ id, enabled: false });
    const before = snapshot();
    expect(
      await text("remove_log_alert", { appId: "web", ruleId: id }),
    ).toMatchObject({ done: false });
    expect(snapshot()).toBe(before);
    expect(
      await text("remove_log_alert", {
        appId: "web",
        ruleId: id,
        confirm: true,
      }),
    ).toMatchObject({ done: true, removed: { id } });
  });
});
