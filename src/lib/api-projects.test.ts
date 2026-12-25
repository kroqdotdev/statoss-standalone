import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GET as appsRoute,
  POST as createAppRoute,
} from "@/app/api/v1/apps/route";
import { PATCH as changeAppRoute } from "@/app/api/v1/apps/[app]/route";
import { POST as createPageRoute } from "@/app/api/v1/pages/route";
import { PATCH as changePageRoute } from "@/app/api/v1/pages/[pageId]/route";
import {
  DELETE as removeRoute,
  GET as projectRoute,
  PATCH as changeRoute,
} from "@/app/api/v1/projects/[project]/route";
import {
  GET as listRoute,
  POST as createRoute,
} from "@/app/api/v1/projects/route";
import { openDb } from "@/db";
import { app, project, statusPage, user, type App } from "@/db/schema";
import { createApiKey } from "./api-keys";
import { createApp } from "./apps";
import { ensureProjects, teamProjects } from "./projects";
import { ensureOwnTeam } from "./teams";
import { testDb } from "./test-db";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
const T = Date.UTC(2026, 10, 1, 12);

let db: ReturnType<typeof testDb>["db"];
let web: App;
let shop: App;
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

function madeApp(result: ReturnType<typeof createApp>): App {
  if ("error" in result) throw new Error(result.error);
  return result.app;
}

const projectOf = (id: string | null) =>
  db
    .select()
    .from(project)
    .where(eq(project.id, id ?? ""))
    .get();

beforeEach(() => {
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
  db.update(statusPage)
    .set({ name: "Web", slug: "web" })
    .where(eq(statusPage.id, "p1"))
    .run();
  ensureProjects(db, T);
  web = madeApp(createApp(db, "u1", { name: "Web", pageId: "p1" }, T));
  shop = madeApp(createApp(db, "u1", { name: "Shop", pageId: "p9" }, T + 1));
  madeApp(createApp(db, "u2", { name: "Theirs", pageId: "p2" }, T));
  keys.write = key("u1", "CI", "write");
  keys.read = key("u1", "Read", "read");
  keys.shop = key("u1", "Shop CI", "write", "p9");
  keys.other = key("u2", "Theirs", "write");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

type Body = Record<string, any> & { error?: { code: string; message: string } }; // eslint-disable-line @typescript-eslint/no-explicit-any

type Route = (request: Request, ctx: never) => Promise<Response>;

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
    new Request(`https://statoss.test/api/v1/projects${opts.query ?? ""}`, {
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

describe("projects", () => {
  it("lists the team's by name, each with its pages and apps", async () => {
    const res = await call(listRoute, keys.write);
    expect(res.status).toBe(200);
    expect(res.body.projects).toEqual([
      expect.objectContaining({
        name: "Shop",
        pages: [{ id: "p9", name: "Shop", slug: "shop" }],
        apps: [{ id: shop.id, name: "Shop", slug: "shop" }],
      }),
      expect.objectContaining({
        name: "Web",
        pages: [{ id: "p1", name: "Web", slug: "web" }],
        apps: [{ id: web.id, name: "Web", slug: "web" }],
      }),
    ]);
    const first = res.body.projects[0];
    expect(Object.keys(first).sort()).toEqual(
      ["apps", "createdAt", "hue", "id", "name", "pages", "slug"].sort(),
    );
    expect(new Date(first.createdAt).toISOString()).toBe(first.createdAt);
  });

  it("makes one, finds it by id and by slug, changes it, and removes it when empty", async () => {
    const created = await call(createRoute, keys.write, {
      body: { name: "Northwind" },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.project).toMatchObject({
      name: "Northwind",
      slug: "northwind",
      pages: [],
      apps: [],
    });
    const id = created.body.project.id as string;

    const byId = await call(projectRoute, keys.write, {
      params: { project: id },
    });
    const bySlug = await call(projectRoute, keys.write, {
      params: { project: "northwind" },
    });
    expect(byId.status).toBe(200);
    expect(bySlug.body).toEqual(byId.body);

    const changed = await call(changeRoute, keys.write, {
      method: "PATCH",
      params: { project: "northwind" },
      body: { name: "Northwind Trading", slug: "trading", hue: "teal" },
    });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(changed.body.project).toMatchObject({
      id,
      name: "Northwind Trading",
      slug: "trading",
      hue: "teal",
    });
    expect(
      (
        await call(projectRoute, keys.write, {
          params: { project: "northwind" },
        })
      ).status,
    ).toBe(404);

    const gone = await call(removeRoute, keys.write, {
      method: "DELETE",
      params: { project: "trading" },
    });
    expect(gone.status).toBe(204);
    expect(projectOf(id)).toBeUndefined();
  });

  it("refuses to remove one that holds a page or an app, with a 409", async () => {
    const held = projectOf(web.projectId)!;
    const res = await call(removeRoute, keys.write, {
      method: "DELETE",
      params: { project: held.id },
    });
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: "conflict",
      message: "Move or remove its status pages and apps first.",
    });
    expect(projectOf(held.id)).toBeTruthy();
  });

  it("says why a body does not read, with a 400", async () => {
    for (const [route, opts] of [
      [createRoute, { body: { name: 5 } }],
      [createRoute, { body: { name: "" } }],
      [createRoute, { body: {} }],
      [createRoute, { body: { name: "X", colour: "red" } }],
      [changeRoute, { method: "PATCH", params: { project: "web" }, body: {} }],
      [
        changeRoute,
        { method: "PATCH", params: { project: "web" }, body: { nope: 1 } },
      ],
      [
        changeRoute,
        {
          method: "PATCH",
          params: { project: "web" },
          body: { slug: "Not ok" },
        },
      ],
      [
        changeRoute,
        { method: "PATCH", params: { project: "web" }, body: { slug: "shop" } },
      ],
      [
        changeRoute,
        { method: "PATCH", params: { project: "web" }, body: { hue: "none" } },
      ],
    ] as const) {
      const res = await call(route as Route, keys.write, opts);
      expect(res.status, JSON.stringify(opts)).toBe(400);
      expect(res.body.error?.code).toBe("bad_request");
    }
    expect(teamProjects(db, "u1").map((p) => p.name)).toEqual(["Shop", "Web"]);
  });

  it("does not show another team's project, by id or slug, and leaves it alone", async () => {
    const theirs = teamProjects(db, "u2")[0];
    for (const ref of [theirs.id, theirs.slug]) {
      for (const [route, method, body] of [
        [projectRoute, "GET", undefined],
        [changeRoute, "PATCH", { name: "Mine now" }],
        [removeRoute, "DELETE", undefined],
      ] as const) {
        const res = await call(route as Route, keys.write, {
          method,
          params: { project: ref },
          body,
        });
        expect(res.status, `${method} ${ref}`).toBe(404);
      }
    }
    expect(projectOf(theirs.id)?.name).toBe("Theirs");
    const list = await call(listRoute, keys.write);
    expect(list.body.projects.map((p: { id: string }) => p.id)).not.toContain(
      theirs.id,
    );
  });

  it("shows a key held to one page that page's project only, and lets it change nothing", async () => {
    const list = await call(listRoute, keys.shop);
    expect(list.body.projects).toHaveLength(1);
    expect(list.body.projects[0]).toMatchObject({
      id: shop.projectId,
      pages: [{ id: "p9" }],
      apps: [{ id: shop.id }],
    });
    const mine = projectOf(shop.projectId)!;
    expect(
      (await call(projectRoute, keys.shop, { params: { project: mine.slug } }))
        .status,
    ).toBe(200);
    expect(
      (await call(projectRoute, keys.shop, { params: { project: "web" } }))
        .status,
    ).toBe(404);
    const refused = [
      await call(createRoute, keys.shop, { body: { name: "X" } }),
      await call(changeRoute, keys.shop, {
        method: "PATCH",
        params: { project: mine.slug },
        body: { name: "X" },
      }),
      await call(removeRoute, keys.shop, {
        method: "DELETE",
        params: { project: mine.slug },
      }),
    ];
    for (const res of refused) {
      expect(res.status).toBe(403);
      expect(res.body.error?.code).toBe("out_of_reach");
    }
    expect(projectOf(shop.projectId)?.name).toBe("Shop");
    expect(teamProjects(db, "u1")).toHaveLength(2);
  });

  it("lets a read key read and refuses its writes", async () => {
    expect((await call(listRoute, keys.read)).status).toBe(200);
    expect(
      (await call(projectRoute, keys.read, { params: { project: "web" } }))
        .status,
    ).toBe(200);
    const refused = [
      await call(createRoute, keys.read, { body: { name: "X" } }),
      await call(changeRoute, keys.read, {
        method: "PATCH",
        params: { project: "web" },
        body: { name: "X" },
      }),
      await call(removeRoute, keys.read, {
        method: "DELETE",
        params: { project: "web" },
      }),
    ];
    for (const res of refused) {
      expect(res.status).toBe(403);
      expect(res.body.error?.code).toBe("read_only");
    }
    expect(teamProjects(db, "u1")).toHaveLength(2);
  });

  it("answers 401 without a key", async () => {
    const res = await listRoute(
      new Request("https://statoss.test/api/v1/projects"),
    );
    expect(res.status).toBe(401);
  });
});

describe("projectId on apps and pages", () => {
  async function newProject(name: string): Promise<string> {
    const made = await call(createRoute, keys.write, { body: { name } });
    return made.body.project.id as string;
  }

  const appCall = (route: Route, secret: string, body: unknown, app?: string) =>
    call(route, secret, {
      method: app ? "PATCH" : "POST",
      params: app ? { app } : {},
      body,
    });

  it("is on an app and a page as they are read", async () => {
    const list = await call(appsRoute, keys.write);
    expect(
      list.body.apps.map((a: { projectId: string }) => a.projectId),
    ).toEqual(expect.arrayContaining([web.projectId, shop.projectId]));
    const page = await call(
      (await import("@/app/api/v1/pages/[pageId]/route")).GET as Route,
      keys.write,
      { params: { pageId: "p1" } },
    );
    expect(page.body.page.projectId).toBe(web.projectId);
  });

  it("puts a new app in the project asked for, and a new project when none is", async () => {
    const id = await newProject("Northwind");
    const made = await appCall(createAppRoute as Route, keys.write, {
      name: "Checkout",
      projectId: id,
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.app.projectId).toBe(id);
    const plain = await appCall(createAppRoute as Route, keys.write, {
      name: "Batch",
    });
    expect(plain.body.app.projectId).not.toBe(id);
    expect(projectOf(plain.body.app.projectId)?.name).toBe("Batch");
  });

  it("refuses an app in another team's project, or on a page of another, and makes nothing", async () => {
    const theirs = teamProjects(db, "u2")[0];
    const before = db.select().from(app).all().length;
    const projects = db.select().from(project).all().length;
    for (const body of [
      { name: "X", projectId: theirs.id },
      { name: "X", projectId: "nope" },
      { name: "X", pageId: "p1", projectId: shop.projectId },
    ]) {
      const res = await appCall(createAppRoute as Route, keys.write, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error?.code).toBe("bad_request");
    }
    expect(db.select().from(app).all()).toHaveLength(before);
    expect(db.select().from(project).all()).toHaveLength(projects);
  });

  it("lists one project's apps with ?project, by id or slug", async () => {
    const mine = projectOf(web.projectId)!;
    for (const ref of [mine.id, mine.slug]) {
      const res = await call(appsRoute, keys.write, {
        query: `?project=${ref}`,
      });
      expect(res.status).toBe(200);
      expect(res.body.apps.map((a: { id: string }) => a.id)).toEqual([web.id]);
    }
    const empty = await call(appsRoute, keys.write, {
      query: `?project=${await newProject("Empty")}`,
    });
    expect(empty.body.apps).toEqual([]);
    const theirs = teamProjects(db, "u2")[0];
    expect(
      (await call(appsRoute, keys.write, { query: `?project=${theirs.id}` }))
        .status,
    ).toBe(404);
  });

  it("moves an app to another project, and refuses another team's", async () => {
    const id = await newProject("Northwind");
    const moved = await appCall(
      changeAppRoute as Route,
      keys.write,
      { projectId: id },
      "web",
    );
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(moved.body.app.projectId).toBe(id);
    // The page it showed on is in the old project: the new one has none.
    expect(moved.body.app.pageId).toBeNull();
    const theirs = teamProjects(db, "u2")[0];
    const refused = await appCall(
      changeAppRoute as Route,
      keys.write,
      { projectId: theirs.id },
      "web",
    );
    expect(refused.status).toBe(400);
    expect(
      db.select().from(app).where(eq(app.id, web.id)).get()?.projectId,
    ).toBe(id);
  });

  it("keeps a key held to one page from moving its app to another project", async () => {
    const id = await newProject("Northwind");
    const res = await appCall(
      changeAppRoute as Route,
      keys.shop,
      { projectId: id },
      "shop",
    );
    expect(res.status).toBe(400);
    expect(
      db.select().from(app).where(eq(app.id, shop.id)).get()?.projectId,
    ).toBe(shop.projectId);
    // Naming its own project is no move.
    const same = await appCall(
      changeAppRoute as Route,
      keys.shop,
      { projectId: shop.projectId, name: "Shop 2" },
      "shop",
    );
    expect(same.status).toBe(200);
  });

  it("puts a new page in the project asked for, and refuses another team's", async () => {
    const id = await newProject("Northwind");
    const made = await call(createPageRoute as Route, keys.write, {
      body: { name: "North Status", projectId: id },
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.page.projectId).toBe(id);
    const pages = db.select().from(statusPage).all().length;
    const theirs = teamProjects(db, "u2")[0];
    const refused = await call(createPageRoute as Route, keys.write, {
      body: { name: "Other", projectId: theirs.id },
    });
    expect(refused.status).toBe(400);
    expect(db.select().from(statusPage).all()).toHaveLength(pages);
    const plain = await call(createPageRoute as Route, keys.write, {
      body: { name: "Plain Status" },
    });
    expect(projectOf(plain.body.page.projectId)?.name).toBe("Plain Status");
  });

  it("moves a page, and the apps that show on it, and refuses another team's project", async () => {
    const id = await newProject("Northwind");
    const moved = await call(changePageRoute as Route, keys.write, {
      method: "PATCH",
      params: { pageId: "p1" },
      body: { projectId: id },
    });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(moved.body.page.projectId).toBe(id);
    const after = db.select().from(app).where(eq(app.id, web.id)).get();
    expect(after).toMatchObject({ projectId: id, pageId: "p1" });
    const list = await call(listRoute, keys.write);
    expect(
      list.body.projects.find((p: { id: string }) => p.id === id).pages,
    ).toEqual([{ id: "p1", name: "Web", slug: "web" }]);

    const theirs = teamProjects(db, "u2")[0];
    const refused = await call(changePageRoute as Route, keys.write, {
      method: "PATCH",
      params: { pageId: "p1" },
      body: { projectId: theirs.id },
    });
    expect(refused.status).toBe(400);
    expect(
      db.select().from(statusPage).where(eq(statusPage.id, "p1")).get()
        ?.projectId,
    ).toBe(id);
  });

  it("keeps a key held to one page from moving it", async () => {
    const id = await newProject("Northwind");
    const res = await call(changePageRoute as Route, keys.shop, {
      method: "PATCH",
      params: { pageId: "p9" },
      body: { projectId: id },
    });
    expect(res.status).toBe(403);
    expect(res.body.error?.code).toBe("out_of_reach");
    expect(
      db.select().from(statusPage).where(eq(statusPage.id, "p9")).get()
        ?.projectId,
    ).toBe(shop.projectId);
  });
});
