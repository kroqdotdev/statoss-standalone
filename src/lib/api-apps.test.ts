import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as createRoute } from "@/app/api/v1/apps/route";
import {
  DELETE as removeRoute,
  GET as appRoute,
  PATCH as changeRoute,
} from "@/app/api/v1/apps/[app]/route";
import {
  GET as keysRoute,
  POST as addKeyRoute,
} from "@/app/api/v1/apps/[app]/keys/route";
import {
  DELETE as revokeRoute,
  PATCH as changeKeyRoute,
} from "@/app/api/v1/apps/[app]/keys/[key]/route";
import {
  GET as rulesRoute,
  POST as addRuleRoute,
} from "@/app/api/v1/apps/[app]/alert-rules/route";
import {
  DELETE as removeRuleRoute,
  GET as ruleRoute,
  PATCH as changeRuleRoute,
} from "@/app/api/v1/apps/[app]/alert-rules/[ruleId]/route";
import { POST as mcpRoute } from "@/app/api/v1/mcp/route";
import { openDb } from "@/db";
import {
  alertDestination,
  app,
  appKey,
  auditEvent,
  member,
  statusPage,
  user,
  type App,
} from "@/db/schema";
import type { Caller } from "./api";
import { createApiKey } from "./api-keys";
import { createApp } from "./apps";
import { ensureOwnTeam } from "./teams";
import { testDb } from "./test-db";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

// On-call can be turned off for a test, to see the rules' paths go.
const state = vi.hoisted(() => ({ onCall: true }));
vi.mock("./on-call", async (importOriginal) => {
  const real = await importOriginal<typeof import("./on-call")>();
  return {
    ...real,
    onCallOn: () => state.onCall && real.onCallOn(),
  };
});

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
const T = Date.UTC(2026, 9, 8, 12);

let db: ReturnType<typeof testDb>["db"];
let web: App;
let shop: App;
let theirs: App;
const keys = { write: "", read: "", shop: "", other: "" };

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

function made(result: ReturnType<typeof createApp>): App {
  if ("error" in result) throw new Error(result.error);
  return result.app;
}

beforeEach(() => {
  state.onCall = true;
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
  web = made(createApp(db, "u1", { name: "Web", pageId: "p1" }, T));
  shop = made(createApp(db, "u1", { name: "Shop", pageId: "p9" }, T + 1));
  theirs = made(createApp(db, "u2", { name: "Theirs", pageId: "p2" }, T));
  keys.write = key("u1", "CI", "write");
  keys.read = key("u1", "Read", "read");
  keys.shop = key("u1", "Shop CI", "write", "p9");
  keys.other = key("u2", "Theirs", "write");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

type Body = Record<string, unknown> & {
  error?: { code: string; message: string };
};

type Route = (request: Request, ctx: never) => Promise<Response>;

/** Calls a route with a key, as a request from outside would. */
async function call(
  route: Route,
  secret: string,
  opts: {
    method?: string;
    params?: Record<string, string>;
    body?: unknown;
    query?: string;
  } = {},
): Promise<{ status: number; body: Body }> {
  const method = opts.method ?? (opts.body === undefined ? "GET" : "POST");
  const res = await route(
    new Request(`https://statoss.test/api/v1/apps/x${opts.query ?? ""}`, {
      method,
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

const audits = (action: string) =>
  db.select().from(auditEvent).where(eq(auditEvent.action, action)).all();

describe("apps", () => {
  it("reads one by id or slug, with its DSN", async () => {
    const bySlug = await call(appRoute, keys.write, { params: { app: "web" } });
    expect(bySlug.status).toBe(200);
    expect(bySlug.body.app).toMatchObject({
      id: web.id,
      name: "Web",
      slug: "web",
      pageId: "p1",
      dsn: expect.stringMatching(
        new RegExp(`^http://[0-9a-f]{32}@localhost:3000/${web.num}$`),
      ),
      firstEventAt: null,
      lastEventAt: null,
    });
    const byId = await call(appRoute, keys.write, { params: { app: web.id } });
    expect(byId.body).toEqual(bySlug.body);
    // An intake with an address of its own is the one the DSN names.
    vi.stubEnv("INTAKE_URL", "https://ingest.example.test/");
    const moved = await call(appRoute, keys.write, { params: { app: "web" } });
    expect(moved.body.app).toMatchObject({
      dsn: expect.stringMatching(
        new RegExp(`^https://[0-9a-f]{32}@ingest\\.example\\.test/${web.num}$`),
      ),
    });
    expect(
      (await call(appRoute, keys.write, { params: { app: "nope" } })).status,
    ).toBe(404);
  });

  it("makes the default rule with the app when the team has on-call, and none without", async () => {
    const rulesOf = async (slug: string) =>
      (
        (await call(rulesRoute, keys.write, { params: { app: slug } })).body
          .alertRules as { name: string; pageId: string }[] | undefined
      )?.map((r) => [r.name, r.pageId]);
    const made = await call(createRoute, keys.write, {
      body: { name: "Mailer", pageId: "p1" },
    });
    expect(made.status).toBe(201);
    expect(await rulesOf("mailer")).toEqual([
      ["New and regressed issues", "p1"],
    ]);
    state.onCall = false;
    const quiet = await call(createRoute, keys.write, {
      body: { name: "Cron", pageId: "p1" },
    });
    expect(quiet.status).toBe(201);
    state.onCall = true;
    // Made later, with its first new issue once on-call is on.
    expect(await rulesOf("cron")).toEqual([]);
  });

  it("makes one with its first key, changes it, and removes it only when confirmed", async () => {
    const created = await call(createRoute, keys.write, {
      body: { name: "Checkout", platform: "node", pageId: "p1" },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const app1 = created.body.app as { id: string; dsn: string };
    expect(created.body).toMatchObject({
      app: { name: "Checkout", slug: "checkout", platform: "node" },
      key: { label: "Default", revokedAt: null },
    });
    expect((created.body.key as { dsn: string }).dsn).toBe(app1.dsn);

    const changed = await call(changeRoute, keys.write, {
      method: "PATCH",
      params: { app: "checkout" },
      body: { name: "Checkout API", slug: "checkout-api", platform: null },
    });
    expect(changed.status).toBe(200);
    expect(changed.body.app).toMatchObject({
      id: app1.id,
      name: "Checkout API",
      slug: "checkout-api",
      platform: null,
      pageId: "p1",
    });

    const asked = await call(removeRoute, keys.write, {
      method: "DELETE",
      params: { app: "checkout-api" },
    });
    expect(asked).toMatchObject({
      status: 200,
      body: {
        done: false,
        confirm: true,
        keys: 1,
        // Its default rule, made with it.
        alertRules: 1,
        issues: 0,
        app: { id: app1.id },
      },
    });
    expect(String(asked.body.summary)).toMatch(/^Removing Checkout API/);
    expect(db.select().from(app).where(eq(app.id, app1.id)).get()).toBeTruthy();

    const gone = await call(removeRoute, keys.write, {
      method: "DELETE",
      params: { app: "checkout-api" },
      query: "?confirm=true",
    });
    expect(gone.status).toBe(204);
    expect(db.select().from(app).where(eq(app.id, app1.id)).get()).toBe(
      undefined,
    );
    expect(audits("app.created")).toMatchObject([{ targetId: app1.id }]);
    expect(audits("app.changed")).toMatchObject([
      { targetLabel: "Checkout API" },
    ]);
    expect(audits("app.removed")).toMatchObject([{ targetId: app1.id }]);
  });

  it("takes confirm in the body of a DELETE too", async () => {
    const res = await call(removeRoute, keys.write, {
      method: "DELETE",
      params: { app: "shop" },
      body: { confirm: true },
    });
    expect(res.status).toBe(204);
    expect(db.select().from(app).where(eq(app.id, shop.id)).get()).toBe(
      undefined,
    );
  });

  it("says why a body does not read, with a 400", async () => {
    for (const [route, opts] of [
      [createRoute, { body: { name: 5 } }],
      [createRoute, { body: { name: "" } }],
      [createRoute, { body: { name: "X", platform: "cobol" } }],
      [createRoute, { body: { name: "X", pageId: "p2" } }],
      [
        changeRoute,
        { method: "PATCH", params: { app: "web" }, body: { slug: "Not ok" } },
      ],
      [
        changeRoute,
        { method: "PATCH", params: { app: "web" }, body: { slug: "shop" } },
      ],
      [
        changeRoute,
        { method: "PATCH", params: { app: "web" }, body: { pageId: 7 } },
      ],
      [
        removeRoute,
        { method: "DELETE", params: { app: "web" }, query: "?confirm=maybe" },
      ],
    ] as const) {
      const res = await call(route as Route, keys.write, opts);
      expect(res.status, JSON.stringify(opts)).toBe(400);
      expect(res.body.error?.code).toBe("bad_request");
    }
  });
});

describe("an app's page and project", () => {
  /** Web on p1 and Shop on p9, each page a project of its own, as after the upgrade. */
  async function placed() {
    const { ensureProjects } = await import("./projects");
    const { findApiKey } = await import("./api-keys");
    const lib = await import("./api-apps");
    ensureProjects(db, T);
    const full: Caller = {
      key: findApiKey(keys.write)!,
      userId: "u1",
      write: true,
    };
    const row = (id: string) =>
      db.select().from(app).where(eq(app.id, id)).get()!;
    const projectOf = (pageId: string) =>
      db.select().from(statusPage).where(eq(statusPage.id, pageId)).get()!
        .projectId!;
    return { lib, full, row, projectOf };
  }

  it("moves the app to a page's project when a call names a page elsewhere, as before projects", async () => {
    const { lib, full, row, projectOf } = await placed();
    expect(row(web.id).projectId).not.toBe(projectOf("p9"));
    lib.updateAppFor(db, full, null, "web", { pageId: "p9" });
    expect(row(web.id)).toMatchObject({
      pageId: "p9",
      projectId: projectOf("p9"),
    });
  });

  it("takes a project and one of its pages in one call, and a project alone leaves the app on no page", async () => {
    const { lib, full, row, projectOf } = await placed();
    lib.updateAppFor(db, full, null, "web", {
      projectId: projectOf("p9"),
      pageId: "p9",
    });
    expect(row(web.id)).toMatchObject({
      pageId: "p9",
      projectId: projectOf("p9"),
    });
    lib.updateAppFor(db, full, null, "web", { projectId: projectOf("p1") });
    expect(row(web.id)).toMatchObject({
      pageId: null,
      projectId: projectOf("p1"),
    });
  });

  it("refuses a project with a page that is not in it, and changes nothing", async () => {
    const { lib, full, row, projectOf } = await placed();
    const before = row(web.id);
    expect(() =>
      lib.updateAppFor(db, full, null, "web", {
        name: "Renamed",
        projectId: projectOf("p9"),
        pageId: "p1",
      }),
    ).toThrow(/another project/);
    expect(() =>
      lib.updateAppFor(db, full, null, "web", {
        projectId: before.projectId,
        pageId: "p9",
      }),
    ).toThrow(/another project/);
    expect(row(web.id)).toEqual(before);
  });
});

describe("keys", () => {
  it("lists newest first a page at a time, adds, and revokes only when confirmed", async () => {
    const added = await call(addKeyRoute, keys.write, {
      params: { app: "web" },
      body: { label: "Deploys" },
    });
    expect(added.status).toBe(201);
    const fresh = added.body.key as { key: string; label: string };
    expect(fresh.label).toBe("Deploys");
    db.update(appKey)
      .set({ createdAt: T + 10 })
      .where(eq(appKey.key, fresh.key))
      .run();

    const first = await call(keysRoute, keys.write, {
      params: { app: "web" },
      query: "?limit=1",
    });
    expect(first.status).toBe(200);
    expect(
      (first.body.keys as Array<{ key: string }>).map((k) => k.key),
    ).toEqual([fresh.key]);
    expect(first.body.cursor).toEqual(expect.any(String));
    const second = await call(keysRoute, keys.write, {
      params: { app: "web" },
      query: `?limit=1&cursor=${String(first.body.cursor)}`,
    });
    expect((second.body.keys as Array<{ label: string }>)[0].label).toBe(
      "Default",
    );
    expect(second.body.cursor).toBeNull();
    for (const query of ["?limit=0", "?limit=101", "?limit=x", "?cursor=zz"])
      expect(
        (await call(keysRoute, keys.write, { params: { app: "web" }, query }))
          .status,
        query,
      ).toBe(400);

    const asked = await call(revokeRoute, keys.write, {
      method: "DELETE",
      params: { app: "web", key: fresh.key },
    });
    expect(asked.body).toMatchObject({
      done: false,
      confirm: true,
      key: { key: fresh.key, revokedAt: null },
    });
    const done = await call(revokeRoute, keys.write, {
      method: "DELETE",
      params: { app: "web", key: fresh.key },
      query: "?confirm=true",
    });
    expect(done.status).toBe(204);
    const row = db.select().from(appKey).where(eq(appKey.key, fresh.key)).get();
    expect(row?.revokedAt).not.toBeNull();
    expect(audits("app.key")).toHaveLength(1);
    expect(audits("app.key-revoked")).toHaveLength(1);

    // Revoked already, the last live key, and a key that is not the app's.
    const again = await call(revokeRoute, keys.write, {
      method: "DELETE",
      params: { app: "web", key: fresh.key },
      query: "?confirm=true",
    });
    expect(again).toMatchObject({
      status: 409,
      body: { error: { code: "conflict" } },
    });
    const live = (
      (await call(keysRoute, keys.write, { params: { app: "web" } })).body
        .keys as Array<{ key: string; revokedAt: string | null }>
    ).find((k) => k.revokedAt === null)!;
    expect(
      (
        await call(revokeRoute, keys.write, {
          method: "DELETE",
          params: { app: "web", key: live.key },
          query: "?confirm=true",
        })
      ).body.error?.message,
    ).toBe("Add another key before revoking the last.");
    const shopKey = db
      .select()
      .from(appKey)
      .where(eq(appKey.appId, shop.id))
      .get()!;
    expect(
      (
        await call(revokeRoute, keys.write, {
          method: "DELETE",
          params: { app: "web", key: shopKey.key },
          query: "?confirm=true",
        })
      ).status,
    ).toBe(404);
  });
});

describe("protecting a browser key", () => {
  const liveKeyOf = (ref: string) =>
    db
      .select()
      .from(appKey)
      .where(eq(appKey.appId, ref === "web" ? web.id : shop.id))
      .get()!;

  it("gives a new app and a new key any website, 1,200 a minute, and half of the team's errors", async () => {
    const created = await call(createRoute, keys.write, {
      body: { name: "Checkout", pageId: "p1" },
    });
    expect(created.body).toMatchObject({
      app: { errorsShare: 50 },
      key: { allowedWebsites: [], ratePerMinute: 1200 },
    });
    const added = await call(addKeyRoute, keys.write, {
      params: { app: "web" },
      body: { label: "Plain" },
    });
    expect(added.body.key).toMatchObject({
      allowedWebsites: [],
      ratePerMinute: 1200,
    });
    expect(audits("app.key").map((e) => e.detail)).toContain(
      "Plain: any website, 1200 a minute",
    );
    const web1 = await call(appRoute, keys.write, { params: { app: "web" } });
    expect(web1.body.app).toMatchObject({ errorsShare: 50 });
  });

  it("adds a key with its allowed websites and rate, cleaned", async () => {
    const added = await call(addKeyRoute, keys.write, {
      params: { app: "web" },
      body: {
        label: "Site",
        allowedWebsites: [
          "Widgets.EXAMPLE",
          "https://app.widgets.example/x",
          "*.example.com",
        ],
        ratePerMinute: 300,
      },
    });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    expect(added.body.key).toMatchObject({
      allowedWebsites: [
        "widgets.example",
        "app.widgets.example",
        "*.example.com",
      ],
      ratePerMinute: 300,
    });
    const row = db
      .select()
      .from(appKey)
      .where(eq(appKey.key, (added.body.key as { key: string }).key))
      .get();
    expect(row).toMatchObject({
      allowedOrigins: [
        "widgets.example",
        "app.widgets.example",
        "*.example.com",
      ],
      ratePerMinute: 300,
    });
    // The audit entry says what the key was given, as a change to it does.
    expect(audits("app.key").map((e) => e.detail)).toContain(
      "Site: widgets.example, app.widgets.example, *.example.com, 300 a minute",
    );
  });

  it("changes a key's websites and rate, what the body leaves out staying, and asks for a key push", async () => {
    const { takeKeyPush } = await import("./key-push");
    takeKeyPush();
    const k = liveKeyOf("web");
    const first = await call(changeKeyRoute, keys.write, {
      method: "PATCH",
      params: { app: "web", key: k.key },
      body: { allowedWebsites: ["widgets.example", "*.widgets.example"] },
    });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.key).toMatchObject({
      key: k.key,
      allowedWebsites: ["widgets.example", "*.widgets.example"],
      ratePerMinute: 1200,
    });
    expect(takeKeyPush()).toBe(true);
    const second = await call(changeKeyRoute, keys.write, {
      method: "PATCH",
      params: { app: "web", key: k.key.toUpperCase() },
      body: { ratePerMinute: 60 },
    });
    expect(second.body.key).toMatchObject({
      allowedWebsites: ["widgets.example", "*.widgets.example"],
      ratePerMinute: 60,
    });
    // An empty list is any website again.
    const cleared = await call(changeKeyRoute, keys.write, {
      method: "PATCH",
      params: { app: "web", key: k.key },
      body: { allowedWebsites: [] },
    });
    expect(cleared.body.key).toMatchObject({
      allowedWebsites: [],
      ratePerMinute: 60,
    });
    expect(audits("app.key-protection")).toHaveLength(3);
  });

  it("says why a key's settings do not read, with a 400", async () => {
    const k = liveKeyOf("web");
    for (const body of [
      { ratePerMinute: 9 },
      { ratePerMinute: 1201 },
      { ratePerMinute: 0 },
      { ratePerMinute: 1.5 },
      { ratePerMinute: "300" },
      { allowedWebsites: "widgets.example" },
      { allowedWebsites: [5] },
      { allowedWebsites: ["not a site!"] },
      { allowedWebsites: ["*"] },
      { allowedWebsites: ["a@b.cc"] },
      { allowedWebsites: Array.from({ length: 51 }, (_, i) => `s${i}.test`) },
    ]) {
      const res = await call(changeKeyRoute, keys.write, {
        method: "PATCH",
        params: { app: "web", key: k.key },
        body,
      });
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error?.code).toBe("bad_request");
    }
    // Nothing was kept.
    expect(liveKeyOf("web")).toMatchObject({
      allowedOrigins: [],
      ratePerMinute: 1200,
    });
    const added = await call(addKeyRoute, keys.write, {
      params: { app: "web" },
      body: { ratePerMinute: 5 },
    });
    expect(added.status).toBe(400);
  });

  it("refuses a revoked key, another app's key and a read key", async () => {
    const extra = await call(addKeyRoute, keys.write, {
      params: { app: "web" },
      body: { label: "Old" },
    });
    const old = (extra.body.key as { key: string }).key;
    await call(revokeRoute, keys.write, {
      method: "DELETE",
      params: { app: "web", key: old },
      query: "?confirm=true",
    });
    expect(
      (
        await call(changeKeyRoute, keys.write, {
          method: "PATCH",
          params: { app: "web", key: old },
          body: { ratePerMinute: 60 },
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await call(changeKeyRoute, keys.write, {
          method: "PATCH",
          params: { app: "web", key: liveKeyOf("shop").key },
          body: { ratePerMinute: 60 },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call(changeKeyRoute, keys.read, {
          method: "PATCH",
          params: { app: "web", key: liveKeyOf("web").key },
          body: { ratePerMinute: 60 },
        })
      ).status,
    ).toBe(403);
  });

  it("changes an app's share of the team's monthly errors, from 1 to 100", async () => {
    const set = async (errorsShare: unknown) =>
      call(changeRoute, keys.write, {
        method: "PATCH",
        params: { app: "web" },
        body: { errorsShare },
      });
    for (const errorsShare of [1, 25, 100]) {
      const res = await set(errorsShare);
      expect(res.status, String(errorsShare)).toBe(200);
      expect(res.body.app).toMatchObject({ errorsShare });
    }
    expect(db.select().from(app).where(eq(app.id, web.id)).get()).toMatchObject(
      { errorsShare: 100 },
    );
    for (const bad of [0, 101, -5, 2.5, "50", null]) {
      const res = await set(bad);
      expect(res.status, String(bad)).toBe(400);
    }
    // Other fields left out: the share stays.
    const renamed = await call(changeRoute, keys.write, {
      method: "PATCH",
      params: { app: "web" },
      body: { name: "Website" },
    });
    expect(renamed.body.app).toMatchObject({
      name: "Website",
      errorsShare: 100,
    });
    const listed = await call(keysRoute, keys.write, {
      params: { app: "web" },
    });
    expect(listed.status).toBe(200);
  });

  it("sets and clears an app's GitHub repository", async () => {
    const set = async (repository: unknown) =>
      call(changeRoute, keys.write, {
        method: "PATCH",
        params: { app: "web" },
        body: { repository },
      });
    const res = await set("https://github.com/acme/web.git");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.app).toMatchObject({ repository: "acme/web" });
    for (const bad of ["acme", "https://gitlab.com/acme/web", 5]) {
      const refused = await set(bad);
      expect(refused.status, String(bad)).toBe(400);
    }
    // Other fields left out: the repository stays.
    const renamed = await call(changeRoute, keys.write, {
      method: "PATCH",
      params: { app: "web" },
      body: { name: "Website" },
    });
    expect(renamed.body.app).toMatchObject({ repository: "acme/web" });
    const read = await call(appRoute, keys.read, { params: { app: "web" } });
    expect(read.body.app).toMatchObject({ repository: "acme/web" });
    const cleared = await set(null);
    expect(cleared.body.app).toMatchObject({ repository: null });
    const created = await call(createRoute, keys.write, {
      body: { name: "Shop", repository: "acme/shop" },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.app).toMatchObject({ repository: "acme/shop" });
  });

  it("shows a read key the websites and rate, which are no secret, and not the key", async () => {
    const k = liveKeyOf("web");
    await call(changeKeyRoute, keys.write, {
      method: "PATCH",
      params: { app: "web", key: k.key },
      body: { allowedWebsites: ["widgets.example"], ratePerMinute: 100 },
    });
    const listed = await call(keysRoute, keys.read, { params: { app: "web" } });
    expect(listed.body.keys).toMatchObject([
      {
        key: null,
        dsn: null,
        allowedWebsites: ["widgets.example"],
        ratePerMinute: 100,
      },
    ]);
  });
});

describe("alert rules", () => {
  async function addRule(body: unknown = {}, secret = keys.write, ref = "web") {
    return call(addRuleRoute, secret, { params: { app: ref }, body });
  }

  it("makes the default rule on the app's page, changes and removes it", async () => {
    const created = await addRule();
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const rule = created.body.alertRule as Record<string, unknown>;
    expect(rule).toMatchObject({
      appId: web.id,
      name: "New and regressed issues",
      pageId: "p1",
      enabled: true,
      onNew: true,
      onRegressed: true,
      onEscalating: false,
      minPriority: "high",
      throttle: "release",
      ownRouting: false,
      paging: "none",
      tags: [],
      lastFiredAt: null,
    });
    expect(rule.summary).toBe(
      "New issues, regressions; high priority; once per release",
    );
    const id = String(rule.id);

    const listed = await call(rulesRoute, keys.write, {
      params: { app: "web" },
    });
    expect(listed.body).toEqual({ alertRules: [rule], cursor: null });
    expect(
      (
        await call(ruleRoute, keys.write, {
          params: { app: "web", ruleId: id },
        })
      ).body,
    ).toEqual({ alertRule: rule });

    const destination = "d1";
    db.insert(alertDestination)
      .values({
        id: destination,
        userId: "u1",
        kind: "webhook",
        target: "https://hooks.example/in",
        createdAt: new Date(T),
      })
      .run();
    const changed = await call(changeRuleRoute, keys.write, {
      method: "PATCH",
      params: { app: "web", ruleId: id },
      body: {
        name: "Prod errors",
        minLevel: "error",
        environments: ["production"],
        tags: { region: "eu" },
        eventCount: 100,
        eventMinutes: 5,
        ownRouting: true,
        destinationIds: [destination],
        memberIds: ["u1"],
      },
    });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(changed.body.alertRule).toMatchObject({
      id,
      name: "Prod errors",
      onNew: true,
      minLevel: "error",
      environments: ["production"],
      tags: [{ key: "region", value: "eu" }],
      eventCount: 100,
      eventMinutes: 5,
      ownRouting: true,
      destinationIds: [destination],
      memberIds: ["u1"],
    });
    // A list of {key, value} reads the same as an object.
    const listTags = await call(changeRuleRoute, keys.write, {
      method: "PATCH",
      params: { app: "web", ruleId: id },
      body: { tags: [{ key: "region", value: "us" }] },
    });
    expect((listTags.body.alertRule as { tags: unknown }).tags).toEqual([
      { key: "region", value: "us" },
    ]);

    const asked = await call(removeRuleRoute, keys.write, {
      method: "DELETE",
      params: { app: "web", ruleId: id },
    });
    expect(asked.body).toMatchObject({
      done: false,
      confirm: true,
      openAlerts: 0,
      alertRule: { id },
    });
    expect(
      (
        await call(ruleRoute, keys.write, {
          params: { app: "web", ruleId: id },
        })
      ).status,
    ).toBe(200);
    const gone = await call(removeRuleRoute, keys.write, {
      method: "DELETE",
      params: { app: "web", ruleId: id },
      query: "?confirm=true",
    });
    expect(gone.status).toBe(204);
    expect(
      (
        await call(ruleRoute, keys.write, {
          params: { app: "web", ruleId: id },
        })
      ).status,
    ).toBe(404);
    expect(audits("rule.created")).toMatchObject([{ targetId: id }]);
    expect(audits("rule.changed")).toHaveLength(2);
    expect(audits("rule.removed")).toMatchObject([{ targetId: id }]);
  });

  it("says why a rule does not read, with a 400", async () => {
    const id = String(((await addRule()).body.alertRule as { id: string }).id);
    for (const body of [
      { onNew: "yes" },
      { eventMinutes: 7 },
      { eventCount: 1.5 },
      { minPriority: "urgent" },
      { minLevel: "loud" },
      { environments: "production" },
      { tags: [{ key: "a" }] },
      { onNew: false, onRegressed: false },
      { pageId: "p2" },
      { ownRouting: true, destinationIds: ["nope"] },
      { memberIds: ["u2"] },
      { paging: "nope" },
    ]) {
      const res = await call(changeRuleRoute, keys.write, {
        method: "PATCH",
        params: { app: "web", ruleId: id },
        body,
      });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  it("are not there for a team without on-call", async () => {
    const id = String(((await addRule()).body.alertRule as { id: string }).id);
    state.onCall = false;
    for (const res of [
      await call(rulesRoute, keys.write, { params: { app: "web" } }),
      await addRule(),
      await call(ruleRoute, keys.write, { params: { app: "web", ruleId: id } }),
      await call(changeRuleRoute, keys.write, {
        method: "PATCH",
        params: { app: "web", ruleId: id },
        body: { name: "X" },
      }),
      await call(removeRuleRoute, keys.write, {
        method: "DELETE",
        params: { app: "web", ruleId: id },
        query: "?confirm=true",
      }),
    ])
      expect(res).toMatchObject({
        status: 404,
        body: { error: { message: "On-call is not on for this account." } },
      });
  });
});

describe("who may", () => {
  it("lets a read key read and nothing more", async () => {
    const rule = String(
      (
        (
          await call(addRuleRoute, keys.write, {
            params: { app: "web" },
            body: {},
          })
        ).body.alertRule as { id: string }
      ).id,
    );
    const web1 = { app: "web" };
    for (const [route, params] of [
      [appRoute, web1],
      [keysRoute, web1],
      [rulesRoute, web1],
      [ruleRoute, { app: "web", ruleId: rule }],
    ] as const)
      expect((await call(route as Route, keys.read, { params })).status).toBe(
        200,
      );
    const liveKey = db
      .select()
      .from(appKey)
      .where(eq(appKey.appId, web.id))
      .get()!.key;
    for (const res of [
      await call(createRoute, keys.read, { body: { name: "X" } }),
      await call(changeRoute, keys.read, {
        method: "PATCH",
        params: web1,
        body: { name: "X" },
      }),
      await call(removeRoute, keys.read, { method: "DELETE", params: web1 }),
      await call(addKeyRoute, keys.read, { params: web1, body: {} }),
      await call(revokeRoute, keys.read, {
        method: "DELETE",
        params: { app: "web", key: liveKey },
      }),
      await call(addRuleRoute, keys.read, { params: web1, body: {} }),
      await call(changeRuleRoute, keys.read, {
        method: "PATCH",
        params: { app: "web", ruleId: rule },
        body: { name: "X" },
      }),
      await call(removeRuleRoute, keys.read, {
        method: "DELETE",
        params: { app: "web", ruleId: rule },
      }),
    ])
      expect(res).toMatchObject({
        status: 403,
        body: { error: { code: "read_only" } },
      });
  });

  it("gives a read key no DSN and no key, in a call or in a cursor", async () => {
    const liveKey = db
      .select()
      .from(appKey)
      .where(eq(appKey.appId, web.id))
      .get()!.key;
    // A second key, so a page of one has a cursor.
    await call(addKeyRoute, keys.write, {
      params: { app: "web" },
      body: { label: "Deploys" },
    });
    const one = await call(appRoute, keys.read, { params: { app: "web" } });
    expect(one.status).toBe(200);
    expect(one.body.app).toMatchObject({ id: web.id, dsn: null });
    const listed = await call(keysRoute, keys.read, {
      params: { app: "web" },
      query: "?limit=1",
    });
    expect(listed.status).toBe(200);
    const readKeys = listed.body.keys as Array<Record<string, unknown>>;
    expect(readKeys).toHaveLength(1);
    expect(readKeys[0]).toMatchObject({ key: null, dsn: null });
    expect(typeof readKeys[0].label).toBe("string");
    // The cursor names the last key; it must not be the key itself.
    const cursor = String(listed.body.cursor);
    expect(Buffer.from(cursor, "base64url").toString("utf8")).not.toContain(
      liveKey,
    );
    const next = await call(keysRoute, keys.read, {
      params: { app: "web" },
      query: `?limit=1&cursor=${cursor}`,
    });
    expect(next.status).toBe(200);
    expect(next.body.keys).toHaveLength(1);
    expect(JSON.stringify([one.body, listed.body, next.body])).not.toMatch(
      /[0-9a-f]{32}/,
    );
    // A write key still gets both.
    const written = await call(appRoute, keys.write, {
      params: { app: "web" },
    });
    expect(written.body.app).toMatchObject({ dsn: expect.any(String) });
    const writtenKeys = await call(keysRoute, keys.write, {
      params: { app: "web" },
    });
    for (const k of writtenKeys.body.keys as Array<{
      key: string;
      dsn: string;
    }>)
      expect(k).toMatchObject({
        key: expect.stringMatching(/^[0-9a-f]{32}$/),
        dsn: expect.stringContaining(k.key),
      });
  });

  it("keeps a key held to a page to that page's apps and rules", async () => {
    const webRule = String(
      (
        (
          await call(addRuleRoute, keys.write, {
            params: { app: "web" },
            body: {},
          })
        ).body.alertRule as { id: string }
      ).id,
    );
    for (const res of [
      await call(appRoute, keys.shop, { params: { app: "web" } }),
      await call(keysRoute, keys.shop, { params: { app: web.id } }),
      await call(rulesRoute, keys.shop, { params: { app: "web" } }),
      await call(ruleRoute, keys.shop, {
        params: { app: "web", ruleId: webRule },
      }),
      await call(removeRoute, keys.shop, {
        method: "DELETE",
        params: { app: "web" },
        query: "?confirm=true",
      }),
    ])
      expect(res.status).toBe(404);
    expect(
      (await call(appRoute, keys.shop, { params: { app: "shop" } })).status,
    ).toBe(200);

    // A new app goes on the key's page; another page, or none, is refused.
    const created = await call(createRoute, keys.shop, {
      body: { name: "Shop admin" },
    });
    expect(created.status).toBe(201);
    expect((created.body.app as { pageId: string }).pageId).toBe("p9");
    for (const res of [
      await call(createRoute, keys.shop, {
        body: { name: "X", pageId: "p1" },
      }),
      await call(createRoute, keys.shop, { body: { name: "X", pageId: null } }),
      await call(changeRoute, keys.shop, {
        method: "PATCH",
        params: { app: "shop" },
        body: { pageId: "p1" },
      }),
      await call(addRuleRoute, keys.shop, {
        params: { app: "shop" },
        body: { pageId: "p1" },
      }),
    ])
      expect(res.status).toBe(400);

    // Its rules go on its page, and it lists only those.
    const rule = await call(addRuleRoute, keys.shop, {
      params: { app: "shop" },
      body: {},
    });
    expect(rule.status).toBe(201);
    expect((rule.body.alertRule as { pageId: string }).pageId).toBe("p9");
    // A rule of the shop app on the web app's page is out of its reach.
    await call(addRuleRoute, keys.write, {
      params: { app: "shop" },
      body: { name: "On web", pageId: "p1" },
    });
    const listed = await call(rulesRoute, keys.shop, {
      params: { app: "shop" },
    });
    expect(
      (listed.body.alertRules as Array<{ pageId: string }>).map(
        (r) => r.pageId,
      ),
    ).toEqual(["p9"]);
  });

  it("keeps a token held to one app to that app and its page", async () => {
    const { findApiKey } = await import("./api-keys");
    const lib = await import("./api-apps");
    const { listDashboards } = await import("./api-dashboards");
    const { accountTools } = await import("./mcp-tools");
    const row = findApiKey(keys.write)!;
    const full: Caller = { key: row, userId: "u1", write: true };
    const held: Caller = {
      key: { ...row, id: "oauth_g1", pageId: null },
      userId: "u1",
      write: true,
      oauth: {
        grantId: "g1",
        clientId: "c1",
        clientName: "Agent",
        personId: "u1",
        personEmail: "owner@example.com",
        scope: "read write",
        appId: shop.id,
        path: "/api/v1",
      },
    };
    expect(() =>
      lib.createAppFor(db, held, null, { name: "Rogue" }, T),
    ).toThrow(/held to one app/);
    expect(() =>
      lib.updateAppFor(db, held, null, "shop", { pageId: "p1" }),
    ).toThrow(/reaches no page/);
    // Rules on its app's page only, and it sees only those.
    const rule = lib.createAlertRule(db, held, null, "shop", {}, T);
    expect(rule.alertRule.pageId).toBe("p9");
    expect(() =>
      lib.createAlertRule(db, held, null, "shop", { pageId: "p1" }, T),
    ).toThrow(/Pick a page this key reaches/);
    lib.createAlertRule(db, full, null, "shop", { pageId: "p1" }, T);
    expect(
      lib.listAlertRules(db, held, "shop", {}).alertRules.map((r) => r.pageId),
    ).toEqual(["p9"]);
    // Dashboards are the team's.
    expect(() => listDashboards(db, held, {})).toThrow(/Not found/);
    // Its tools are the app's, and list_apps to find it.
    const names = accountTools(held, null).map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["list_apps", "get_app"]));
    for (const name of [
      "create_app",
      "list_pages",
      "list_dashboards",
      "plan_dashboard_change",
      "get_on_call",
    ])
      expect(names, name).not.toContain(name);
  });

  it("refuses another team's apps, keys and rules by id or slug", async () => {
    const theirRule = String(
      (
        (
          await call(addRuleRoute, keys.other, {
            params: { app: "theirs" },
            body: {},
          })
        ).body.alertRule as { id: string }
      ).id,
    );
    const theirKey = db
      .select()
      .from(appKey)
      .where(eq(appKey.appId, theirs.id))
      .get()!.key;
    for (const ref of ["theirs", theirs.id]) {
      for (const res of [
        await call(appRoute, keys.write, { params: { app: ref } }),
        await call(changeRoute, keys.write, {
          method: "PATCH",
          params: { app: ref },
          body: { name: "Mine" },
        }),
        await call(removeRoute, keys.write, {
          method: "DELETE",
          params: { app: ref },
          query: "?confirm=true",
        }),
        await call(keysRoute, keys.write, { params: { app: ref } }),
        await call(addKeyRoute, keys.write, { params: { app: ref }, body: {} }),
        await call(revokeRoute, keys.write, {
          method: "DELETE",
          params: { app: ref, key: theirKey },
          query: "?confirm=true",
        }),
        await call(rulesRoute, keys.write, { params: { app: ref } }),
        await call(ruleRoute, keys.write, {
          params: { app: ref, ruleId: theirRule },
        }),
      ])
        expect(res.status).toBe(404);
    }
    // Their rule by its id under our app is not ours either.
    expect(
      (
        await call(ruleRoute, keys.write, {
          params: { app: "web", ruleId: theirRule },
        })
      ).status,
    ).toBe(404);
    expect(db.select().from(app).where(eq(app.id, theirs.id)).get()?.name).toBe(
      "Theirs",
    );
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
    // A tool the team does not have is unknown: a JSON-RPC error.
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

  const READERS = ["get_app", "list_alert_rules", "get_alert_rule"];
  const WRITERS = [
    "create_app",
    "list_app_keys",
    "update_app",
    "remove_app",
    "add_app_key",
    "update_app_key",
    "revoke_app_key",
    "create_alert_rule",
    "update_alert_rule",
    "remove_alert_rule",
  ];

  it("offers the tools, the reading ones to a read key, and the rules' only with on-call", async () => {
    const names = async (secret: string) =>
      ((await mcp(secret, "tools/list")).result.tools ?? []).map((t) => t.name);
    expect(await names(keys.write)).toEqual(
      expect.arrayContaining([...READERS, ...WRITERS]),
    );
    const read = await names(keys.read);
    expect(read).toEqual(expect.arrayContaining(READERS));
    for (const name of WRITERS) expect(read).not.toContain(name);
    state.onCall = false;
    const noOnCall = await names(keys.write);
    expect(noOnCall).toContain("get_app");
    expect(noOnCall.filter((n) => n.includes("alert_rule"))).toEqual([]);
  });

  it("marks the readers read-only and changes in place destructive", async () => {
    const tools = (await mcp(keys.write, "tools/list")).result.tools ?? [];
    const hints = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
    for (const name of READERS)
      expect(hints[name]).toEqual({ readOnlyHint: true, openWorldHint: false });
    for (const name of [
      "create_app",
      "list_app_keys",
      "add_app_key",
      "create_alert_rule",
    ])
      expect(hints[name]).toEqual({
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      });
    for (const name of [
      "update_app",
      "remove_app",
      "revoke_app_key",
      "update_alert_rule",
      "remove_alert_rule",
    ])
      expect(hints[name]).toEqual({
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false,
      });
  });

  it("names the app argument of every tool within one app", async () => {
    const { accountTools } = await import("./mcp-tools");
    const { findApiKey } = await import("./api-keys");
    const row = findApiKey(keys.write)!;
    const tools = accountTools({ key: row, userId: "u1", write: true });
    const appArgs = Object.fromEntries(tools.map((t) => [t.name, t.appArg]));
    const schema = [
      "get_app_schema",
      "list_schema_changes",
      "plan_schema_change",
      "apply_schema_change",
      "undo_schema_change",
    ];
    for (const name of [...READERS, ...WRITERS, ...schema].filter(
      (n) => n !== "create_app",
    ))
      expect(appArgs[name], name).toBe("appId");
    // Tools over the account, or that make an app, take none.
    for (const name of [
      "create_app",
      "list_apps",
      "list_pages",
      "list_dashboards",
      "get_dashboard",
      "plan_dashboard_change",
      "apply_dashboard_change",
      "get_on_call",
    ]) {
      expect(name in appArgs, name).toBe(true);
      expect(appArgs[name], name).toBeUndefined();
    }
    // Required when the tool works within one app; optional when it can
    // be held to one (list_issues), but always in the schema.
    for (const t of tools.filter((t) => t.appArg))
      expect(
        Object.keys(
          (t.inputSchema as { properties: Record<string, unknown> }).properties,
        ),
        t.name,
      ).toContain(t.appArg);
  });

  it("answers as the API does, and removes only when confirmed", async () => {
    const rest = await call(appRoute, keys.write, { params: { app: "web" } });
    const got = await tool(keys.write, "get_app", { appId: "web" });
    expect(got.json()).toEqual(rest.body);

    const created = await tool(keys.write, "create_app", {
      name: "Jobs",
      pageId: "p1",
    });
    expect(created.error, created.text).toBe(false);
    const jobs = created.json().app as { id: string };
    const changed = await tool(keys.write, "update_app", {
      appId: jobs.id,
      slug: "jobs-api",
      pageId: "",
    });
    expect(changed.json().app).toMatchObject({
      slug: "jobs-api",
      pageId: null,
    });

    const key = await tool(keys.write, "add_app_key", {
      appId: "jobs-api",
      label: "Cron",
    });
    const fresh = (key.json().key as { key: string }).key;
    const listed = await tool(keys.write, "list_app_keys", {
      appId: "jobs-api",
    });
    expect(
      (listed.json().keys as Array<{ label: string }>).map((k) => k.label),
    ).toEqual(["Cron", "Default"]);
    const asked = await tool(keys.write, "revoke_app_key", {
      appId: "jobs-api",
      key: fresh,
    });
    expect(asked.json()).toMatchObject({ done: false, confirm: true });
    const revoked = await tool(keys.write, "revoke_app_key", {
      appId: "jobs-api",
      key: fresh,
      confirm: true,
    });
    expect(revoked.json()).toMatchObject({ done: true });

    const rule = await tool(keys.write, "create_alert_rule", {
      appId: "web",
      name: "Fatal only",
      minLevel: "fatal",
    });
    expect(rule.error, rule.text).toBe(false);
    const ruleId = (rule.json().alertRule as { id: string }).id;
    const updated = await tool(keys.write, "update_alert_rule", {
      appId: "web",
      ruleId,
      enabled: false,
    });
    expect(updated.json().alertRule).toMatchObject({
      name: "Fatal only",
      minLevel: "fatal",
      enabled: false,
    });
    expect(
      (
        await tool(keys.write, "get_alert_rule", { appId: "web", ruleId })
      ).json(),
    ).toEqual(
      (await call(ruleRoute, keys.write, { params: { app: "web", ruleId } }))
        .body,
    );
    expect(
      (
        await tool(keys.write, "remove_alert_rule", { appId: "web", ruleId })
      ).json(),
    ).toMatchObject({ done: false, confirm: true });
    expect(
      (
        await tool(keys.write, "remove_alert_rule", {
          appId: "web",
          ruleId,
          confirm: true,
        })
      ).json(),
    ).toMatchObject({ done: true, removed: { id: ruleId } });

    expect(
      (await tool(keys.write, "remove_app", { appId: "jobs-api" })).json(),
    ).toMatchObject({ done: false, confirm: true, keys: 1 });
    expect(
      (
        await tool(keys.write, "remove_app", {
          appId: "jobs-api",
          confirm: true,
        })
      ).json(),
    ).toMatchObject({ done: true, removed: { id: jobs.id } });
    expect(db.select().from(app).where(eq(app.id, jobs.id)).get()).toBe(
      undefined,
    );
  });

  it("protects a key and sets an app's share as the API does", async () => {
    const added = await tool(keys.write, "add_app_key", {
      appId: "web",
      label: "Site",
      allowedWebsites: ["widgets.example"],
      ratePerMinute: 200,
    });
    expect(added.error, added.text).toBe(false);
    const fresh = (added.json().key as { key: string }).key;
    expect(added.json().key).toMatchObject({
      allowedWebsites: ["widgets.example"],
      ratePerMinute: 200,
    });
    const changed = await tool(keys.write, "update_app_key", {
      appId: "web",
      key: fresh,
      allowedWebsites: ["widgets.example", "*.widgets.example"],
    });
    expect(changed.json().key).toMatchObject({
      allowedWebsites: ["widgets.example", "*.widgets.example"],
      ratePerMinute: 200,
    });
    const bad = await tool(keys.write, "update_app_key", {
      appId: "web",
      key: fresh,
      ratePerMinute: 5,
    });
    expect(bad.error).toBe(true);
    const share = await tool(keys.write, "update_app", {
      appId: "web",
      errorsShare: 20,
    });
    expect(share.json().app).toMatchObject({ errorsShare: 20 });
    expect(
      (await tool(keys.write, "get_app", { appId: "web" })).json().app,
    ).toMatchObject({ errorsShare: 20 });
    // Another team's key by this app's name is not found.
    const theirKey = db
      .select()
      .from(appKey)
      .where(eq(appKey.appId, theirs.id))
      .get()!;
    const other = await tool(keys.write, "update_app_key", {
      appId: "web",
      key: theirKey.key,
      ratePerMinute: 100,
    });
    expect(other.error).toBe(true);
    expect(
      db.select().from(appKey).where(eq(appKey.key, theirKey.key)).get(),
    ).toMatchObject({ ratePerMinute: 1200 });
  });

  it("refuses a read key's writes, another team's app and a bad confirm", async () => {
    const refused = await tool(keys.read, "remove_app", {
      appId: "web",
      confirm: true,
    });
    // Left out of a read key's list, a write tool still answers a call with why.
    expect(refused).toMatchObject({
      error: true,
      text: "This key can only read.",
    });
    expect(
      await tool(keys.read, "list_app_keys", { appId: "web" }),
    ).toMatchObject({ error: true, text: "This key can only read." });
    const read = await tool(keys.read, "get_app", { appId: "web" });
    expect(read.error).toBe(false);
    expect(read.json().app).toMatchObject({ dsn: null });
    for (const [name, args] of [
      ["get_app", { appId: "theirs" }],
      ["update_app", { appId: theirs.id, name: "Mine" }],
      ["remove_app", { appId: theirs.id, confirm: true }],
      ["list_alert_rules", { appId: "theirs" }],
      ["remove_app", { appId: "web", confirm: "sure" }],
    ] as const) {
      const res = await tool(keys.write, name, args);
      expect(res.error, `${name} ${res.text}`).toBe(true);
    }
    expect(db.select().from(app).where(eq(app.id, web.id)).get()).toBeTruthy();
    expect(db.select().from(app).where(eq(app.id, theirs.id)).get()?.name).toBe(
      "Theirs",
    );
    // The team's people, for the record: u2 is not in u1's team.
    expect(
      db.select().from(member).where(eq(member.organizationId, "u1")).all(),
    ).toHaveLength(1);
  });
});
