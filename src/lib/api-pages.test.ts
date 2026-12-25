import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import {
  apiKey,
  app,
  auditEvent,
  incident,
  member,
  monitor,
  oauthClient,
  oauthGrant,
  oauthToken,
  organization,
  pageViewer,
  statusPage,
  user,
} from "@/db/schema";
import { createApiKey } from "./api-keys";
import { ACCESS_PREFIX, hashSecret } from "./oauth";
import { openApiDocument } from "./openapi";
import { getAsset } from "./page-assets";
import { MAX_VIEWERS } from "./page-viewers";
import { ensureOwnTeam } from "./teams";
import { useTestPlaces } from "./test-places";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const state = vi.hoisted(() => ({
  invited: [] as string[],
  checked: [] as string[],
}));
vi.mock("./viewer-mail", () => ({
  sendViewerInvite: (_page: unknown, _url: string, email: string) => {
    state.invited.push(email);
    return Promise.resolve();
  },
}));
vi.mock("./scheduler", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./scheduler")>()),
  checkMonitorNow: (id: string) => {
    state.checked.push(id);
    return Promise.resolve(null);
  },
}));

const pages = await import("@/app/api/v1/pages/route");
const one = await import("@/app/api/v1/pages/[pageId]/route");
const logo = await import("@/app/api/v1/pages/[pageId]/logo/route");
const favicon = await import("@/app/api/v1/pages/[pageId]/favicon/route");
const domain = await import("@/app/api/v1/pages/[pageId]/domain/route");
const domainCheck =
  await import("@/app/api/v1/pages/[pageId]/domain/check/route");
const access = await import("@/app/api/v1/pages/[pageId]/access/route");
const check =
  await import("@/app/api/v1/pages/[pageId]/monitors/[monitorId]/check/route");
const monitorList = await import("@/app/api/v1/pages/[pageId]/monitors/route");
const oneMonitor =
  await import("@/app/api/v1/pages/[pageId]/monitors/[monitorId]/route");
const monitorOrder =
  await import("@/app/api/v1/pages/[pageId]/monitors/order/route");
const unknownRoute = await import("@/app/api/v1/[[...path]]/route");

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
let handle: ReturnType<typeof openDb>;
const keys: Record<string, string> = {};

/** A key of the team u1: its secret, made by the person named (or none). */
function key(
  name: string,
  access: "read" | "write",
  by: string | null,
  pageId: string | null = null,
  userId = "u1",
) {
  const made = createApiKey(
    handle.db,
    { userId, name, access, pageId, createdBy: by },
    Date.now(),
  );
  if ("error" in made) throw new Error(made.error);
  keys[name] = made.secret;
}

let tokens = 0;
/** An OAuth access token of a person on the team u1, held to an app or not. */
function token(
  person: string,
  scope: "read" | "read write" = "read write",
  appId: string | null = null,
): string {
  const now = Date.now();
  const n = ++tokens;
  handle.db
    .insert(oauthClient)
    .values({
      id: "oc",
      kind: "registered",
      name: "Agent",
      uri: null,
      redirectUris: JSON.stringify(["http://127.0.0.1/cb"]),
      applicationType: "native",
      createdAt: now,
      fetchedAt: null,
      expiresAt: null,
    })
    .onConflictDoNothing()
    .run();
  handle.db
    .insert(oauthGrant)
    .values({
      id: `og${n}`,
      clientId: "oc",
      userId: person,
      teamId: "u1",
      scope,
      appId,
      resource: "https://statoss.test/api/v1",
      createdAt: now,
      expiresAt: now + 86_400_000,
    })
    .run();
  const secret = `${ACCESS_PREFIX}pages-${n}`;
  handle.db
    .insert(oauthToken)
    .values({
      id: `ot${n}`,
      grantId: `og${n}`,
      kind: "access",
      tokenHash: hashSecret(secret),
      scope,
      createdAt: now,
      expiresAt: now + 3_600_000,
    })
    .run();
  return secret;
}

beforeEach(() => {
  state.invited = [];
  state.checked = [];
  vi.stubEnv("ROOT_DOMAIN", "statoss.test");
  handle = openDb(":memory:");
  globals.__statossDb = handle;
  const { db } = handle;
  for (const [id, email] of [
    ["u1", "owner@example.com"],
    ["adm", "admin@example.com"],
    ["mem", "member@example.com"],
    ["u2", "other@example.com"],
  ])
    db.insert(user).values({ id, name: id, email }).run();
  ensureOwnTeam(db, { id: "u1", name: "Owner" });
  ensureOwnTeam(db, { id: "u2", name: "Other" });
  db.insert(member)
    .values([
      {
        id: "m-adm",
        organizationId: "u1",
        userId: "adm",
        role: "admin",
        createdAt: new Date(),
      },
      {
        id: "m-mem",
        organizationId: "u1",
        userId: "mem",
        role: "member",
        createdAt: new Date(),
      },
    ])
    .run();
  db.insert(statusPage)
    .values([
      { id: "p1", userId: "u1", name: "Shop", slug: "shop" },
      { id: "p2", userId: "u1", name: "Docs", slug: "docs-site" },
    ])
    .run();
  db.insert(monitor)
    .values({ id: "m1", pageId: "p1", name: "API", url: "https://a.example" })
    .run();
  key("owner", "write", "u1");
  key("legacy", "write", null);
  key("admin", "write", "adm");
  key("member", "write", "mem");
  key("read", "read", "u1");
  key("onePage", "write", "u1", "p1");
  key("other", "write", "u2", null, "u2");
});

afterEach(() => vi.unstubAllEnvs());

/** A route's handler, whatever params its path names. */
type Handler = (request: Request, ctx: never) => Promise<Response> | Response;
type Called = (
  request: Request,
  ctx: { params: Promise<Record<string, string>> },
) => Promise<Response> | Response;

function call(
  handler: Handler,
  secret: string,
  init: {
    method?: string;
    body?: unknown;
    raw?: { type: string; data: Uint8Array };
    params?: Record<string, string>;
    query?: string;
  } = {},
) {
  const method = init.method ?? "GET";
  const headers: Record<string, string> = {
    authorization: `Bearer ${secret}`,
  };
  let body: BodyInit | undefined;
  if (init.raw) {
    headers["content-type"] = init.raw.type;
    body = init.raw.data as unknown as BodyInit;
  } else if (init.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(init.body);
  }
  return (handler as Called)(
    new Request(`https://statoss.test/api/v1/pages${init.query ?? ""}`, {
      method,
      headers,
      body,
    }),
    { params: Promise.resolve(init.params ?? { pageId: "p1" }) },
  );
}

const events = () =>
  handle.db
    .select()
    .from(auditEvent)
    .all()
    .map((e) => `${e.action}: ${e.detail ?? ""}`.trim());

describe("making a page through the API", () => {
  it("makes a page with its first monitor, and its app, and logs both", async () => {
    const res = await call(pages.POST, keys.owner, {
      method: "POST",
      body: {
        name: "Northwind",
        slug: "northwind",
        url: "https://api.northwind.example",
      },
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.page).toMatchObject({
      name: "Northwind",
      slug: "northwind",
      logoUrl: null,
      range: "24h",
    });
    expect(body.monitor).toMatchObject({
      pageId: body.page.id,
      url: "https://api.northwind.example",
    });
    expect(
      handle.db.select().from(app).where(eq(app.pageId, body.page.id)).get(),
    ).toBeDefined();
    expect(events()).toEqual(
      expect.arrayContaining(["page.created:", "monitor.created: Northwind"]),
    );
  });

  it("takes the name from the address when none is given", async () => {
    const res = await call(pages.POST, keys.owner, {
      method: "POST",
      body: { url: "https://www.acme.example" },
    });
    expect(res.status).toBe(201);
    expect((await res.json()).page.name).toBe("Acme");
  });

  it("refuses a read key, and a key held to one page", async () => {
    const read = await call(pages.POST, keys.read, {
      method: "POST",
      body: { name: "X" },
    });
    expect(read.status).toBe(403);
    expect((await read.json()).error.code).toBe("read_only");
    const held = await call(pages.POST, keys.onePage, {
      method: "POST",
      body: { name: "X" },
    });
    expect(held.status).toBe(403);
    expect((await held.json()).error.code).toBe("out_of_reach");
    expect(handle.db.select().from(statusPage).all()).toHaveLength(2);
  });

  it("stops at the server's page limit, as the dashboard does", async () => {
    vi.stubEnv("MAX_PAGES", "2");
    const res = await call(pages.POST, keys.owner, {
      method: "POST",
      body: { name: "Third" },
    });
    expect(res.status).toBe(422);
    const error = (await res.json()).error;
    expect(error.code).toBe("limit_reached");
    expect(error.message).toBe("This server allows a team 2 status pages.");
  });

  it("makes an address from the name when none is given", async () => {
    const assigned = await call(pages.POST, keys.other, {
      method: "POST",
      body: { name: "Mine" },
    });
    expect(assigned.status).toBe(201);
    expect((await assigned.json()).page.slug).toMatch(/^mine-[a-z0-9]{4}$/);
  });

  it("says when an address is taken or will not do", async () => {
    const taken = await call(pages.POST, keys.owner, {
      method: "POST",
      body: { name: "Again", slug: "shop" },
    });
    expect(taken.status).toBe(409);
    expect((await taken.json()).error.message).toBe(
      "That address is taken. Pick another.",
    );
    for (const slug of ["ab", "admin"]) {
      const res = await call(pages.POST, keys.owner, {
        method: "POST",
        body: { name: "Again", slug },
      });
      expect(res.status, slug).toBe(400);
    }
    const nameless = await call(pages.POST, keys.owner, {
      method: "POST",
      body: {},
    });
    expect(nameless.status).toBe(400);
    expect((await nameless.json()).error.message).toBe("Give the page a name.");
  });

  it("makes the page without a monitor when the server's monitor limit is reached, and says why", async () => {
    // The team has one monitor already, on another page.
    vi.stubEnv("MAX_MONITORS", "1");
    const res = await call(pages.POST, keys.owner, {
      method: "POST",
      body: { name: "Bare", url: "https://bare.example" },
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.monitor).toBeNull();
    expect(body.monitorError).toBe(
      "This server allows a team 1 monitor across its pages.",
    );
  });
});

describe("changing a page through the API", () => {
  it("changes the address and logs old and new", async () => {
    const res = await call(one.PATCH, keys.owner, {
      method: "PATCH",
      body: { slug: "Shop Two" },
    });
    expect(res.status).toBe(200);
    expect((await res.json()).page.slug).toBe("shop-two");
    expect(events()).toContain("page.changed: address shop to shop-two");
  });

  it("refuses an address another page has, or a reserved one", async () => {
    const taken = await call(one.PATCH, keys.owner, {
      method: "PATCH",
      body: { slug: "docs-site" },
    });
    expect(taken.status).toBe(409);
    const reserved = await call(one.PATCH, keys.owner, {
      method: "PATCH",
      body: { slug: "login" },
    });
    expect(reserved.status).toBe(400);
    expect(
      handle.db.select().from(statusPage).where(eq(statusPage.id, "p1")).get()
        ?.slug,
    ).toBe("shop");
  });

  it("lets the address the page has through", async () => {
    const same = await call(one.PATCH, keys.owner, {
      method: "PATCH",
      body: { slug: "shop", name: "Shop again" },
    });
    expect(same.status).toBe(200);
    expect((await same.json()).page).toMatchObject({
      slug: "shop",
      name: "Shop again",
    });
  });

  it("sets the page's own CSS and footer links, and clears them", async () => {
    const patch = (body: Record<string, unknown>) =>
      call(one.PATCH, keys.owner, { method: "PATCH", body });
    const links = [{ label: "Terms", url: "https://example.com/terms" }];
    const res = await patch({
      customCss: "main { max-width: 60rem }",
      footerLinks: links,
    });
    expect(res.status).toBe(200);
    expect((await res.json()).page).toMatchObject({
      customCss: "main { max-width: 60rem }",
      footerLinks: links,
    });
    for (const body of [
      { customCss: "</style><script>" },
      { customCss: 3 },
      { footerLinks: "https://example.com" },
      { footerLinks: [null] },
      { footerLinks: [{ label: "Bad", url: "javascript:alert(1)" }] },
    ])
      expect((await patch(body)).status).toBe(400);
    const cleared = await patch({ customCss: null, footerLinks: [] });
    expect((await cleared.json()).page).toMatchObject({
      customCss: null,
      footerLinks: [],
    });
  });

  it("sets how the page looks", async () => {
    const res = await call(one.PATCH, keys.owner, {
      method: "PATCH",
      body: {
        accent: "#AA3355",
        theme: "dark",
        noindex: true,
        range: "7d",
        poweredBy: false,
        foldGroups: true,
      },
    });
    expect(res.status).toBe(200);
    expect((await res.json()).page).toMatchObject({
      accent: "#aa3355",
      theme: "dark",
      noindex: true,
      range: "7d",
      poweredBy: false,
      foldGroups: true,
    });
    const cleared = await call(one.PATCH, keys.owner, {
      method: "PATCH",
      body: { accent: null },
    });
    expect((await cleared.json()).page.accent).toBeNull();
  });

  it("turns the list under the headline off, and leaves the page's monitors out of it", async () => {
    const off = await call(one.PATCH, keys.owner, {
      method: "PATCH",
      body: { overview: false, overviewHidden: ["m1"] },
    });
    expect(off.status).toBe(200);
    expect((await off.json()).page).toMatchObject({
      overview: false,
      overviewHidden: ["m1"],
    });
    const stranger = await call(one.PATCH, keys.owner, {
      method: "PATCH",
      body: { overviewHidden: ["m1", "elsewhere"] },
    });
    expect(stranger.status).toBe(400);
    expect((await stranger.json()).error.message).toBe(
      "elsewhere is not a monitor on this page.",
    );
    // A monitor deleted since: the page read and sent back is still taken.
    handle.db
      .insert(monitor)
      .values({ id: "m9", pageId: "p1", name: "Old", url: "https://o.example" })
      .run();
    await call(one.PATCH, keys.owner, {
      method: "PATCH",
      body: { overviewHidden: ["m1", "m9"] },
    });
    handle.db.delete(monitor).where(eq(monitor.id, "m9")).run();
    const again = await call(one.PATCH, keys.owner, {
      method: "PATCH",
      body: { overviewHidden: ["m1", "m9"] },
    });
    expect(again.status).toBe(200);
    expect((await again.json()).page.overviewHidden).toEqual(["m1"]);
    const none = await call(one.PATCH, keys.owner, {
      method: "PATCH",
      body: { overview: true, overviewHidden: null },
    });
    expect((await none.json()).page).toMatchObject({
      overview: true,
      overviewHidden: [],
    });
  });

  it("refuses a range past the server's history, and looks it cannot draw", async () => {
    vi.stubEnv("HISTORY_DAYS", "90");
    const range = await call(one.PATCH, keys.owner, {
      method: "PATCH",
      body: { range: "1y" },
    });
    expect(range.status).toBe(422);
    expect((await range.json()).error).toMatchObject({
      code: "limit_reached",
      message: expect.stringContaining("This server keeps 90 days of history"),
    });
    const bad = await call(one.PATCH, keys.owner, {
      method: "PATCH",
      body: { accent: "red" },
    });
    expect(bad.status).toBe(400);
    const theme = await call(one.PATCH, keys.owner, {
      method: "PATCH",
      body: { theme: "blue" },
    });
    expect(theme.status).toBe(400);
  });

  it("logs the API's names for what changed", async () => {
    const res = await call(one.PATCH, keys.owner, {
      method: "PATCH",
      body: { range: "7d", theme: "dark", name: "Shop two" },
    });
    expect(res.status).toBe(200);
    expect(events()).toContain("page.changed: name, theme, range");
    expect(events().join("\n")).not.toContain("defaultRange");
  });

  it("sets where response times and uptime are read from, or leaves it to the defaults", async () => {
    const res = await call(one.PATCH, keys.owner, {
      method: "PATCH",
      body: {
        showLocations: false,
        latencyLocations: null,
        homePlaces: null,
        uptimeRegions: null,
      },
    });
    expect(res.status).toBe(200);
    expect((await res.json()).page.showLocations).toBe(false);
  });

  it("names the place each region's checks run from", async () => {
    useTestPlaces();
    const patch = (body: unknown) =>
      call(one.PATCH, keys.owner, { method: "PATCH", body });
    const saved = () =>
      handle.db.select().from(statusPage).where(eq(statusPage.id, "p1")).get()
        ?.homePlaces;
    expect(
      (await (await call(one.GET, keys.read)).json()).page.homePlaces,
    ).toBeNull();
    const set = await patch({ homePlaces: ["oslo"] });
    expect(set.status).toBe(200);
    expect((await set.json()).page.homePlaces).toEqual(["oslo"]);
    expect(saved()).toEqual(["oslo"]);
    expect(events()).toContain("page.changed: homePlaces");
    // Left out, it stays.
    expect((await patch({ name: "Shop two" })).status).toBe(200);
    expect(saved()).toEqual(["oslo"]);
    const two = await patch({ homePlaces: ["oslo", "berlin"] });
    expect(two.status).toBe(400);
    expect((await two.json()).error.message).toBe("Name one place for Europe.");
    const unknown = await patch({ homePlaces: ["mars"] });
    expect(unknown.status).toBe(400);
    expect((await unknown.json()).error.message).toContain(
      "mars is not a place to check from",
    );
    // A region is the monitor's way to leave a region to its fastest place.
    expect((await patch({ homePlaces: ["europe"] })).status).toBe(400);
    expect((await patch({ homePlaces: "oslo" })).status).toBe(400);
    expect((await patch({ homePlaces: [3] })).status).toBe(400);
    expect(saved()).toEqual(["oslo"]);
    const cleared = await patch({ homePlaces: null });
    expect(cleared.status).toBe(200);
    expect((await cleared.json()).page.homePlaces).toBeNull();
    expect(saved()).toBeNull();
  });

  it("refuses a read key", async () => {
    const res = await call(one.PATCH, keys.read, {
      method: "PATCH",
      body: { slug: "new-name" },
    });
    expect(res.status).toBe(403);
  });
});

describe("a page's logo and favicon through the API", () => {
  const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);

  it("stores the image, shows it on the page, and takes it off", async () => {
    const put = await call(logo.PUT, keys.owner, {
      method: "PUT",
      raw: { type: "image/png", data: png },
    });
    expect(put.status).toBe(200);
    const stored = (await put.json()).asset;
    expect(stored).toMatchObject({
      kind: "logo",
      contentType: "image/png",
      bytes: png.length,
    });
    expect(getAsset("p1", "logo")?.data.length).toBe(png.length);
    const page = await call(one.GET, keys.read);
    expect((await page.json()).page.logoUrl).toBe(stored.url);
    expect(events()).toContain("page.changed: new logo");
    const del = await call(logo.DELETE, keys.owner, { method: "DELETE" });
    expect(del.status).toBe(204);
    expect(getAsset("p1", "logo")).toBeUndefined();
    expect(events()).toContain("page.changed: logo removed");
  });

  it("does the same for the favicon, with the type's parameters", async () => {
    const put = await call(favicon.PUT, keys.owner, {
      method: "PUT",
      raw: { type: "image/svg+xml; charset=utf-8", data: png },
    });
    expect(put.status).toBe(200);
    expect(getAsset("p1", "favicon")?.contentType).toBe("image/svg+xml");
  });

  it("refuses a type it does not know, an empty body and a large one", async () => {
    for (const raw of [
      { type: "application/pdf", data: png },
      { type: "image/png", data: new Uint8Array(0) },
      { type: "image/png", data: new Uint8Array(513 * 1024) },
    ]) {
      const res = await call(logo.PUT, keys.owner, { method: "PUT", raw });
      expect(res.status, raw.type + raw.data.length).toBe(400);
    }
    expect(getAsset("p1", "logo")).toBeUndefined();
  });

  it("refuses a read key, and a key held to another page", async () => {
    const read = await call(logo.PUT, keys.read, {
      method: "PUT",
      raw: { type: "image/png", data: png },
    });
    expect(read.status).toBe(403);
    const other = await call(logo.PUT, keys.onePage, {
      method: "PUT",
      params: { pageId: "p2" },
      raw: { type: "image/png", data: png },
    });
    expect(other.status).toBe(404);
  });
});

describe("a page's own domain through the API", () => {
  it("saves the hostname, and the page is served there at once", async () => {
    const res = await call(domain.PUT, keys.owner, {
      method: "PUT",
      body: { domain: "https://Status.Example.com/" },
    });
    expect(res.status).toBe(200);
    expect((await res.json()).domain).toEqual({
      domain: "status.example.com",
      live: true,
    });
    expect(events()).toContain("page.changed: domain status.example.com");
    const page = await call(one.GET, keys.read);
    expect((await page.json()).page.url).toBe("https://status.example.com");
  });

  it("still answers a check of the domain, which has nothing to look up", async () => {
    const check = async () =>
      (
        await (
          await call(domainCheck.POST, keys.owner, { method: "POST" })
        ).json()
      ).domain;
    expect(await check()).toEqual({ domain: null, live: false });
    await call(domain.PUT, keys.owner, {
      method: "PUT",
      body: { domain: "status.example.com" },
    });
    expect(await check()).toEqual({ domain: "status.example.com", live: true });
  });

  it("refuses a name that is no hostname, and one another page has", async () => {
    const bad = await call(domain.PUT, keys.owner, {
      method: "PUT",
      body: { domain: "not a host" },
    });
    expect(bad.status).toBe(400);
    handle.db
      .update(statusPage)
      .set({ customDomain: "status.example.com" })
      .where(eq(statusPage.id, "p2"))
      .run();
    const taken = await call(domain.PUT, keys.owner, {
      method: "PUT",
      body: { domain: "status.example.com" },
    });
    expect(taken.status).toBe(409);
    expect((await taken.json()).error.message).toBe(
      "That domain is already on another page.",
    );
  });

  it("removes the domain there is, and says nothing of one there is not", async () => {
    const none = await call(domain.DELETE, keys.owner, { method: "DELETE" });
    expect(none.status).toBe(204);
    expect(events()).toEqual([]);
    await call(domain.PUT, keys.owner, {
      method: "PUT",
      body: { domain: "status.example.com" },
    });
    const del = await call(domain.DELETE, keys.owner, { method: "DELETE" });
    expect(del.status).toBe(204);
    expect(
      handle.db.select().from(statusPage).where(eq(statusPage.id, "p1")).get()
        ?.customDomain,
    ).toBeNull();
    expect(events()).toContain(
      "page.changed: domain status.example.com removed",
    );
  });

  it("refuses a read key", async () => {
    for (const [handler, method, body] of [
      [domain.PUT, "PUT", { domain: "status.example.com" }],
      [domain.DELETE, "DELETE", undefined],
    ] as const) {
      const res = await call(handler, keys.read, { method, body });
      expect(res.status, method).toBe(403);
    }
  });
});

describe("deleting a page through the API", () => {
  const del = (secret: string, query = "", params = { pageId: "p1" }) =>
    call(one.DELETE, secret, { method: "DELETE", query, params });
  const exists = (id = "p1") =>
    handle.db.select().from(statusPage).where(eq(statusPage.id, id)).get() !==
    undefined;

  it("says what would go until the address is sent, then deletes", async () => {
    const asked = await del(keys.owner);
    expect(asked.status).toBe(200);
    expect(await asked.json()).toMatchObject({
      done: false,
      confirm: true,
      monitors: 1,
    });
    expect(exists()).toBe(true);
    const wrong = await del(keys.owner, "?confirm=docs-site");
    expect(wrong.status).toBe(400);
    expect(exists()).toBe(true);
    const gone = await del(keys.owner, "?confirm=shop");
    expect(gone.status).toBe(204);
    expect(exists()).toBe(false);
    expect(
      handle.db.select().from(monitor).where(eq(monitor.pageId, "p1")).all(),
    ).toEqual([]);
    expect(events()).toContain("page.deleted:");
  });

  it("takes confirm in the body of the request too", async () => {
    const send = (body: unknown, query = "") =>
      call(one.DELETE, keys.owner, { method: "DELETE", body, query });
    const wrong = await send({ confirm: "docs-site" });
    expect(wrong.status).toBe(400);
    const notText = await send({ confirm: 5 });
    expect(notText.status).toBe(400);
    expect(exists()).toBe(true);
    const asked = await send({});
    expect((await asked.json()).done).toBe(false);
    expect(exists()).toBe(true);
    const gone = await send({ confirm: "shop" });
    expect(gone.status).toBe(204);
    expect(exists()).toBe(false);
  });

  it("takes the query's confirm before the body's", async () => {
    const res = await call(one.DELETE, keys.owner, {
      method: "DELETE",
      body: { confirm: "shop" },
      query: "?confirm=docs-site",
    });
    expect(res.status).toBe(400);
    expect(exists()).toBe(true);
  });

  it("is done by an admin's key and by a key from before keys named their maker", async () => {
    expect((await del(keys.admin, "?confirm=shop")).status).toBe(204);
    expect(
      (await del(keys.legacy, "?confirm=docs-site", { pageId: "p2" })).status,
    ).toBe(204);
  });

  it("is refused to a key made by a member, whatever it can write", async () => {
    const res = await del(keys.member, "?confirm=shop");
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("forbidden");
    expect(exists()).toBe(true);
    // The same key still writes the page.
    const patch = await call(one.PATCH, keys.member, {
      method: "PATCH",
      body: { name: "Shop shop" },
    });
    expect(patch.status).toBe(200);
  });

  it("is refused to a key whose maker was demoted since", async () => {
    handle.db
      .update(member)
      .set({ role: "member" })
      .where(and(eq(member.userId, "adm"), eq(member.organizationId, "u1")))
      .run();
    expect((await del(keys.admin, "?confirm=shop")).status).toBe(403);
    expect(exists()).toBe(true);
  });

  it("is refused to a read key, and does not touch another team's page", async () => {
    expect((await del(keys.read, "?confirm=shop")).status).toBe(403);
    expect((await del(keys.other, "?confirm=shop")).status).toBe(404);
    expect(exists()).toBe(true);
  });
});

describe("a key works while the person who made it can open the team", () => {
  const REFUSED = 403;
  const MESSAGE = "The person who made this key cannot open the team now.";
  const touch = async (secret: string) =>
    (await call(one.GET, secret, { params: { pageId: "p1" } })).status;
  const rename = async (secret: string, name: string) =>
    (await call(one.PATCH, secret, { method: "PATCH", body: { name } })).status;
  const nameOfP1 = () =>
    handle.db.select().from(statusPage).where(eq(statusPage.id, "p1")).get()
      ?.name;
  const requireTwoFactor = (on: boolean) =>
    handle.db
      .update(organization)
      .set({ requireTwoFactor: on })
      .where(eq(organization.id, "u1"))
      .run();

  /** What each keyed MCP address answers to a tools/list. */
  async function mcp(secret: string) {
    const routes = [
      [await import("@/app/api/v1/mcp/route"), "/api/v1/mcp", {}],
      [await import("@/app/api/v1/mcp/read/route"), "/api/v1/mcp/read", {}],
      [
        await import("@/app/api/v1/mcp/apps/[app]/route"),
        "/api/v1/mcp/apps/x",
        { app: "x" },
      ],
    ] as const;
    const answers = [];
    for (const [route, path, params] of routes) {
      const res = await (route.POST as Called)(
        new Request(`https://statoss.test${path}`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${secret}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/list",
          }),
        }),
        { params: Promise.resolve(params) },
      );
      answers.push({ status: res.status, body: await res.json() });
    }
    return answers;
  }

  beforeEach(() => key("adminRead", "read", "adm"));

  it("refuses an admin's key once the team requires two-factor sign-in and the admin has none, and takes it back when they set it up", async () => {
    expect(await touch(keys.admin)).toBe(200);
    requireTwoFactor(true);
    for (const secret of [keys.admin, keys.adminRead, keys.member]) {
      const res = await call(one.GET, secret);
      expect(res.status).toBe(REFUSED);
      expect(await res.json()).toEqual({
        error: { code: "forbidden", message: MESSAGE },
      });
    }
    expect(await rename(keys.admin, "Changed")).toBe(REFUSED);
    expect(nameOfP1()).toBe("Shop");
    // The owner's key, a key from before makers were named, and another team's go on.
    for (const secret of [keys.owner, keys.read, keys.legacy, keys.onePage])
      expect(await touch(secret)).toBe(200);
    expect((await call(pages.GET, keys.other)).status).toBe(200);
    handle.db
      .update(user)
      .set({ twoFactorEnabled: true })
      .where(eq(user.id, "adm"))
      .run();
    expect(await touch(keys.admin)).toBe(200);
    expect(await rename(keys.admin, "Changed")).toBe(200);
    expect(nameOfP1()).toBe("Changed");
  });

  it("does not stamp a refused key as used", async () => {
    const lastUsed = () =>
      handle.db
        .select({ at: apiKey.lastUsedAt })
        .from(apiKey)
        .where(and(eq(apiKey.name, "adminRead"), eq(apiKey.createdBy, "adm")))
        .get()?.at;
    requireTwoFactor(true);
    expect(await touch(keys.adminRead)).toBe(REFUSED);
    expect(lastUsed()).toBe(null);
    requireTwoFactor(false);
    expect(await touch(keys.adminRead)).toBe(200);
    expect(lastUsed()).not.toBe(null);
  });

  it("refuses the key of a person who left the team", async () => {
    handle.db.delete(member).where(eq(member.id, "m-adm")).run();
    expect(await touch(keys.admin)).toBe(REFUSED);
    expect(await touch(keys.owner)).toBe(200);
  });

  it("lets a demoted admin's key change a page but not delete it", async () => {
    handle.db
      .update(member)
      .set({ role: "member" })
      .where(eq(member.id, "m-adm"))
      .run();
    expect(await touch(keys.admin)).toBe(200);
    expect(await rename(keys.admin, "Changed")).toBe(200);
    const del = await call(one.DELETE, keys.admin, {
      method: "DELETE",
      query: "?confirm=shop",
    });
    expect(del.status).toBe(REFUSED);
    expect((await del.json()).error.message).toBe(
      "Only the team's owner and admins delete pages.",
    );
    expect(nameOfP1()).toBe("Changed");
  });

  it("is asked of the keyed MCP addresses too", async () => {
    // The app address has no app "x" to open: a 404 is the key let in.
    const OPEN = [200, 200, 404];
    const statuses = async (secret: string) =>
      (await mcp(secret)).map((a) => a.status);
    expect(await statuses(keys.admin)).toEqual(OPEN);
    requireTwoFactor(true);
    for (const secret of [keys.admin, keys.adminRead])
      for (const answer of await mcp(secret))
        expect(answer).toEqual({
          status: REFUSED,
          body: { error: { code: "forbidden", message: MESSAGE } },
        });
    expect(await statuses(keys.owner)).toEqual(OPEN);
    expect(await statuses(keys.legacy)).toEqual(OPEN);
    requireTwoFactor(false);
    expect(await statuses(keys.admin)).toEqual(OPEN);
  });
});

describe("pages through an access token", () => {
  const exists = (id = "p1") =>
    handle.db.select().from(statusPage).where(eq(statusPage.id, id)).get() !==
    undefined;
  const make = (secret: string) =>
    call(pages.POST, secret, { method: "POST", body: { name: "Made" } });
  const del = (secret: string, body: unknown = {}, id = "p1") =>
    call(one.DELETE, secret, {
      method: "DELETE",
      body,
      params: { pageId: id },
    });

  it("makes a page and deletes it for the team's owner, with the address", async () => {
    const owner = token("u1");
    const made = await make(owner);
    expect(made.status).toBe(201);
    const { page } = await made.json();
    const asked = await del(owner, {}, page.id);
    expect((await asked.json()).done).toBe(false);
    expect(exists(page.id)).toBe(true);
    const gone = await del(owner, { confirm: page.slug }, page.id);
    expect(gone.status).toBe(204);
    expect(exists(page.id)).toBe(false);
  });

  it("does the same for an admin, and neither for a member", async () => {
    expect((await make(token("adm"))).status).toBe(201);
    expect((await del(token("adm"), { confirm: "shop" })).status).toBe(204);
    const member = token("mem");
    for (const res of [
      await make(member),
      await del(member, { confirm: "docs-site" }, "p2"),
    ]) {
      expect(res.status).toBe(403);
      expect((await res.json()).error.code).toBe("read_only");
    }
    expect(exists("p2")).toBe(true);
  });

  it("refuses a token that only reads", async () => {
    const reader = token("u1", "read");
    for (const res of [
      await make(reader),
      await del(reader, { confirm: "shop" }),
    ]) {
      expect(res.status).toBe(403);
      expect((await res.json()).error.code).toBe("read_only");
    }
    expect(exists()).toBe(true);
    expect(handle.db.select().from(statusPage).all()).toHaveLength(2);
  });

  it("refuses a token held to an app: no new page, no page deleted", async () => {
    handle.db
      .insert(app)
      .values({
        id: "ap1",
        teamId: "u1",
        num: 9001,
        name: "Web",
        slug: "web",
        createdAt: Date.now(),
      })
      .run();
    const held = token("u1", "read write", "ap1");
    const made = await make(held);
    expect(made.status).toBe(403);
    expect((await made.json()).error.code).toBe("out_of_reach");
    const gone = await del(held, { confirm: "shop" });
    expect(gone.status).toBe(404);
    expect(exists()).toBe(true);
    expect(handle.db.select().from(statusPage).all()).toHaveLength(2);
  });

  it("keeps another team's page out of reach", async () => {
    handle.db
      .insert(statusPage)
      .values({ id: "o1", userId: "u2", name: "Theirs", slug: "theirs" })
      .run();
    const res = await del(token("u1"), { confirm: "theirs" }, "o1");
    expect(res.status).toBe(404);
    expect(exists("o1")).toBe(true);
  });
});

describe("who can open a page, through the API", () => {
  it("shows a public page and never a password", async () => {
    const res = await call(access.GET, keys.owner);
    expect(res.status).toBe(200);
    expect((await res.json()).access).toMatchObject({
      mode: "public",
      private: false,
      passwordProtected: false,
      viewers: [],
      allowed: { private: true, password: true, networks: true },
    });
  });

  it("gives a read key everything but the list of people", async () => {
    await call(access.PATCH, keys.owner, {
      method: "PATCH",
      body: {
        private: true,
        viewerDomains: ["northwind.example"],
        addViewers: ["ana@partner.example"],
      },
    });
    const read = await call(access.GET, keys.read);
    expect(read.status).toBe(200);
    const seen = (await read.json()).access;
    expect(seen).toMatchObject({
      mode: "private",
      viewerDomains: ["northwind.example"],
      allowed: { private: true },
    });
    expect(seen).not.toHaveProperty("viewers");
    expect(JSON.stringify(seen)).not.toContain("ana@partner.example");
    // A token that only reads is held to the same.
    const reading = await call(access.GET, token("u1", "read"));
    expect((await reading.json()).access).not.toHaveProperty("viewers");
    // A key that writes gets the list.
    const write = await call(access.GET, keys.onePage);
    expect((await write.json()).access.viewers).toMatchObject([
      { email: "ana@partner.example", lastSignedInAt: null },
    ]);
  });

  it("sets a password, keeps it out of every answer, and takes it away", async () => {
    const set = await call(access.PATCH, keys.owner, {
      method: "PATCH",
      body: { password: "a shared secret" },
    });
    expect(set.status).toBe(200);
    const text = await set.text();
    expect(JSON.parse(text).access).toMatchObject({
      mode: "password",
      passwordProtected: true,
    });
    const stored = handle.db
      .select()
      .from(statusPage)
      .where(eq(statusPage.id, "p1"))
      .get()?.passwordHash;
    expect(stored).toBeTruthy();
    expect(text).not.toContain("a shared secret");
    expect(text).not.toContain(stored!);
    const read = await (await call(access.GET, keys.read)).text();
    expect(read).not.toContain(stored!);
    expect(events()).toContain("page.changed: password set");
    const gone = await call(access.PATCH, keys.owner, {
      method: "PATCH",
      body: { password: null },
    });
    expect((await gone.json()).access.mode).toBe("public");
    expect(events()).toContain("page.changed: password removed");
  });

  it("makes the page private with domains and people, who are mailed", async () => {
    const res = await call(access.PATCH, keys.owner, {
      method: "PATCH",
      body: {
        private: true,
        viewerDomains: ["northwind.example"],
        addViewers: ["Ana@Partner.example"],
      },
    });
    expect(res.status).toBe(200);
    expect((await res.json()).access).toMatchObject({
      mode: "private",
      viewerDomains: ["northwind.example"],
      viewers: [{ email: "ana@partner.example" }],
    });
    expect(state.invited).toEqual(["ana@partner.example"]);
    expect(events()).toEqual(
      expect.arrayContaining([
        "page.changed: made private, viewer domains northwind.example",
        "viewer.added: Shop",
      ]),
    );
    const removed = await call(access.PATCH, keys.owner, {
      method: "PATCH",
      body: { removeViewers: ["ana@partner.example"], signOutViewers: true },
    });
    expect((await removed.json()).access.viewers).toEqual([]);
    expect(events()).toEqual(
      expect.arrayContaining(["viewer.removed: Shop", "viewers.signed-out:"]),
    );
  });

  it("refuses a password on a private page, and a bad domain or address", async () => {
    await call(access.PATCH, keys.owner, {
      method: "PATCH",
      body: { private: true },
    });
    for (const body of [
      { password: "a shared secret" },
      { viewerDomains: ["gmail.com"] },
      { addViewers: ["not an address"] },
      { password: "" },
      {},
    ]) {
      const res = await call(access.PATCH, keys.owner, {
        method: "PATCH",
        body,
      });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(
      handle.db
        .select()
        .from(pageViewer)
        .where(eq(pageViewer.pageId, "p1"))
        .all(),
    ).toEqual([]);
  });

  it("holds a private page to the networks named, and refuses what is none", async () => {
    const saved = () =>
      handle.db.select().from(statusPage).where(eq(statusPage.id, "p1")).get();
    const bad = await call(access.PATCH, keys.owner, {
      method: "PATCH",
      body: { private: true, viewerNetworks: ["not a network"] },
    });
    expect(bad.status).toBe(400);
    expect(saved()?.isPrivate).toBe(false);
    const res = await call(access.PATCH, keys.owner, {
      method: "PATCH",
      body: { private: true, viewerNetworks: ["203.0.113.0/24"] },
    });
    expect(res.status).toBe(200);
    expect((await res.json()).access).toMatchObject({
      mode: "private",
      viewerNetworks: ["203.0.113.0/24"],
    });
    expect(saved()?.isPrivate).toBe(true);
  });

  it("refuses a read key to change it", async () => {
    const res = await call(access.PATCH, keys.read, {
      method: "PATCH",
      body: { signOutViewers: true },
    });
    expect(res.status).toBe(403);
  });

  it("removes people and signs viewers out of a private page", async () => {
    await call(access.PATCH, keys.owner, {
      method: "PATCH",
      body: { private: true, addViewers: ["ana@partner.example"] },
    });
    const secret = () =>
      handle.db.select().from(statusPage).where(eq(statusPage.id, "p1")).get()
        ?.viewerSecret;
    const before = secret();
    const out = await call(access.PATCH, keys.owner, {
      method: "PATCH",
      body: { signOutViewers: true },
    });
    expect(out.status).toBe(200);
    expect(secret()).not.toBe(before);
    const gone = await call(access.PATCH, keys.owner, {
      method: "PATCH",
      body: { removeViewers: ["ana@partner.example"] },
    });
    expect(gone.status).toBe(200);
    expect((await gone.json()).access).toMatchObject({
      mode: "private",
      viewers: [],
    });
    const nothing = await call(access.PATCH, keys.owner, {
      method: "PATCH",
      body: { password: null },
    });
    expect(nothing.status).toBe(200);
  });

  describe("when a request is refused", () => {
    const fill = (n: number) =>
      handle.db
        .insert(pageViewer)
        .values(
          Array.from({ length: n }, (_, i) => ({
            id: `v${i}`,
            pageId: "p1",
            email: `person${i}@partner.example`,
            createdAt: new Date(),
          })),
        )
        .run();
    const page = () =>
      handle.db.select().from(statusPage).where(eq(statusPage.id, "p1")).get();
    const listed = () =>
      handle.db
        .select()
        .from(pageViewer)
        .where(eq(pageViewer.pageId, "p1"))
        .all().length;

    it("changes nothing when the list has no room for the people added", async () => {
      fill(MAX_VIEWERS - 1);
      const before = page();
      const res = await call(access.PATCH, keys.owner, {
        method: "PATCH",
        body: {
          private: true,
          viewerDomains: ["northwind.example"],
          addViewers: ["one@partner.example", "two@partner.example"],
        },
      });
      expect(res.status).toBe(422);
      const error = (await res.json()).error;
      expect(error.code).toBe("limit_reached");
      expect(error.message).toBe(`A page lists at most ${MAX_VIEWERS} people.`);
      expect(page()).toEqual(before);
      expect(listed()).toBe(MAX_VIEWERS - 1);
      expect(events()).toEqual([]);
      expect(state.invited).toEqual([]);
    });

    it("counts only people not already listed, and fills the list to its last place", async () => {
      fill(MAX_VIEWERS - 1);
      const res = await call(access.PATCH, keys.owner, {
        method: "PATCH",
        body: {
          private: true,
          addViewers: ["Person0@Partner.example", "last@partner.example"],
        },
      });
      expect(res.status).toBe(200);
      expect(listed()).toBe(MAX_VIEWERS);
      expect(page()?.isPrivate).toBe(true);
    });
  });
});

describe("checking a monitor now through the API", () => {
  const run = (secret: string, params = { pageId: "p1", monitorId: "m1" }) =>
    call(check.POST, secret, { method: "POST", params });

  it("runs the check and answers with the monitor", async () => {
    const res = await run(keys.owner);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      monitor: { id: "m1", name: "API" },
      check: null,
    });
    expect(state.checked).toEqual(["m1"]);
  });

  it("refuses a read key, a monitor that is not on the page, and one the server's limit has paused", async () => {
    expect((await run(keys.read)).status).toBe(403);
    expect(
      (await run(keys.owner, { pageId: "p2", monitorId: "m1" })).status,
    ).toBe(404);
    handle.db
      .insert(monitor)
      .values({
        id: "m2",
        pageId: "p1",
        name: "Web",
        url: "https://b.example",
        createdAt: new Date(Date.now() + 1000),
      })
      .run();
    vi.stubEnv("MAX_MONITORS_PER_PAGE", "1");
    const paused = await run(keys.owner, { pageId: "p1", monitorId: "m2" });
    expect(paused.status).toBe(409);
    expect(state.checked).toEqual([]);
  });

  it("allows twelve a minute for the account, like the dashboard's button", async () => {
    // A team of its own, so no other test has used this minute's budget.
    handle.db
      .insert(statusPage)
      .values({ id: "o1", userId: "u2", name: "Other", slug: "other-page" })
      .run();
    handle.db
      .insert(monitor)
      .values({ id: "om", pageId: "o1", name: "O", url: "https://o.example" })
      .run();
    const params = { pageId: "o1", monitorId: "om" };
    for (let i = 0; i < 12; i++)
      expect((await run(keys.other, params)).status).toBe(200);
    const limited = await run(keys.other, params);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("says twelve a minute in the OpenAPI document", () => {
    const text = JSON.stringify(openApiDocument());
    expect(text).toContain("Twelve a minute for the team");
    expect(text).not.toContain("Ten a minute");
  });
});

describe("incidents through the API after the move", () => {
  it("still ends a maintenance window with status completed", async () => {
    const { POST } =
      await import("@/app/api/v1/pages/[pageId]/incidents/[incidentId]/updates/route");
    const start = Date.now() - 60_000;
    handle.db
      .insert(incident)
      .values({
        id: "w1",
        pageId: "p1",
        kind: "maintenance",
        title: "Upgrade",
        status: "scheduled",
        impact: "none",
        startedAt: start,
        endsAt: start + 3_600_000,
      })
      .run();
    const res = await call(POST, keys.owner, {
      method: "POST",
      body: { status: "completed", notify: false },
      params: { pageId: "p1", incidentId: "w1" },
    });
    expect(res.status).toBe(201);
    expect(events()).toContain("maintenance.ended: Shop");
  });
});

describe("the order of a page's monitors through the API", () => {
  /** p1 gets m2 to m5 after m1: two groups, and m1 and m4 in none. */
  function stock() {
    const at = Date.now();
    handle.db
      .update(monitor)
      .set({ position: 0 })
      .where(eq(monitor.id, "m1"))
      .run();
    handle.db
      .insert(monitor)
      .values(
        (
          [
            ["m2", "Shop", "Website", 1],
            ["m3", "Checkout", "Website", 2],
            ["m4", "Mail", null, 3],
            ["m5", "GitHub", "Third parties", 4],
          ] as const
        ).map(([id, name, groupName, position]) => ({
          id,
          pageId: "p1",
          name,
          url: `https://${id}.example`,
          groupName,
          position,
          createdAt: new Date(at + position),
        })),
      )
      .run();
  }

  const order = async () =>
    (
      (await (await call(monitorList.GET, keys.read)).json()) as {
        monitors: { id: string; position: number }[];
      }
    ).monitors.map((m) => m.id);

  const put = (secret: string, body: unknown, pageId = "p1") =>
    call(monitorOrder.PUT, secret, {
      method: "PUT",
      body,
      params: { pageId },
    });

  it("sets the order from every monitor's id, and answers with it", async () => {
    stock();
    const res = await put(keys.owner, {
      monitorIds: ["m5", "m4", "m3", "m2", "m1"],
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      monitors: { id: string; position: number }[];
      checkpoints?: unknown;
    };
    expect(body.monitors.map((m) => [m.id, m.position])).toEqual([
      ["m5", 0],
      ["m4", 1],
      ["m3", 2],
      ["m2", 3],
      ["m1", 4],
    ]);
    // A new call answers with the new names only.
    expect(body.checkpoints).toBeUndefined();
    expect(await order()).toEqual(["m5", "m4", "m3", "m2", "m1"]);
    expect(events()).toContain("monitors.reordered: by monitor");
  });

  it("moves whole groups, keeping each group's own order, the rest after", async () => {
    stock();
    const res = await put(keys.owner, { groups: ["Third parties", null] });
    expect(res.status).toBe(200);
    expect(await order()).toEqual(["m5", "m1", "m4", "m2", "m3"]);
    // Names are matched as the page shows them, trimmed.
    expect((await put(keys.owner, { groups: [" Website "] })).status).toBe(200);
    expect(await order()).toEqual(["m2", "m3", "m5", "m1", "m4"]);
  });

  it("gathers a group whose monitors are apart, and writes nothing for an order that stands", async () => {
    stock();
    // Website split around the ungrouped Mail.
    expect(
      (await put(keys.owner, { monitorIds: ["m2", "m4", "m3", "m1", "m5"] }))
        .status,
    ).toBe(200);
    expect((await put(keys.owner, { groups: ["Website"] })).status).toBe(200);
    expect(await order()).toEqual(["m2", "m3", "m4", "m1", "m5"]);
    const before = events().filter((e) => e.startsWith("monitors.")).length;
    expect((await put(keys.owner, { groups: ["Website"] })).status).toBe(200);
    expect((await put(keys.owner, { groups: [] })).status).toBe(200);
    expect(events().filter((e) => e.startsWith("monitors.")).length).toBe(
      before,
    );
  });

  it("refuses a list that leaves a monitor out, names one twice, or one from elsewhere", async () => {
    stock();
    const refused = async (body: unknown, says: string) => {
      const res = await put(keys.owner, body);
      expect(res.status).toBe(400);
      expect(
        ((await res.json()) as { error: { message: string } }).error.message,
      ).toContain(says);
    };
    await refused({ monitorIds: ["m1", "m2"] }, "leaves out m3, m4, m5");
    await refused(
      { monitorIds: ["m1", "m1", "m2", "m3", "m4", "m5"] },
      "more than once",
    );
    await refused({ monitorIds: ["m1", "nope"] }, "No monitor nope");
    await refused({ groups: ["Backend"] }, "No group named Backend");
    await refused({ groups: ["Website", "Website"] }, "more than once");
    await refused({}, "monitorIds or groups");
    await refused(
      { monitorIds: ["m1"], groups: ["Website"] },
      "monitorIds or groups",
    );
    await refused({ groups: "Website" }, "list of group names");
    expect(await order()).toEqual(["m1", "m2", "m3", "m4", "m5"]);
  });

  it("refuses a read key and a page the key does not reach", async () => {
    stock();
    const ids = { monitorIds: ["m1", "m2", "m3", "m4", "m5"] };
    expect((await put(keys.read, ids)).status).toBe(403);
    expect((await put(keys.other, ids)).status).toBe(404);
    expect((await put(keys.onePage, ids, "p2")).status).toBe(404);
  });

  it("moves one monitor by position on a change, and places a new one", async () => {
    stock();
    const patched = await call(oneMonitor.PATCH, keys.owner, {
      method: "PATCH",
      body: { position: 0 },
      params: { pageId: "p1", monitorId: "m5" },
    });
    expect(patched.status).toBe(200);
    expect(
      ((await patched.json()) as { monitor: { position: number } }).monitor
        .position,
    ).toBe(0);
    expect(await order()).toEqual(["m5", "m1", "m2", "m3", "m4"]);
    // Past the end is the end.
    await call(oneMonitor.PATCH, keys.owner, {
      method: "PATCH",
      body: { position: 99 },
      params: { pageId: "p1", monitorId: "m5" },
    });
    expect(await order()).toEqual(["m1", "m2", "m3", "m4", "m5"]);
    const made = await call(monitorList.POST, keys.owner, {
      method: "POST",
      body: { url: "https://new.example", position: 1 },
    });
    expect(made.status).toBe(201);
    const id = ((await made.json()) as { monitor: { id: string } }).monitor.id;
    expect(await order()).toEqual(["m1", id, "m2", "m3", "m4", "m5"]);
    for (const position of [-1, 1.5, "2"]) {
      const bad = await call(oneMonitor.PATCH, keys.owner, {
        method: "PATCH",
        body: { position },
        params: { pageId: "p1", monitorId: "m5" },
      });
      expect(bad.status, String(position)).toBe(400);
    }
  });

  it("takes group as well as groupName, the name answers use", async () => {
    const patch = (body: unknown) =>
      call(oneMonitor.PATCH, keys.owner, {
        method: "PATCH",
        body,
        params: { pageId: "p1", monitorId: "m1" },
      });
    const res = await patch({ group: "Backend" });
    expect(res.status).toBe(200);
    expect(
      ((await res.json()) as { monitor: { group: string } }).monitor.group,
    ).toBe("Backend");
    expect((await patch({ group: "API", groupName: "API" })).status).toBe(200);
    const clash = await patch({ group: "A", groupName: "B" });
    expect(clash.status).toBe(400);
    const cleared = await patch({ group: null });
    expect(
      ((await cleared.json()) as { monitor: { group: string | null } }).monitor
        .group,
    ).toBeNull();
    const made = await call(monitorList.POST, keys.owner, {
      method: "POST",
      body: { url: "https://grouped.example", group: "Edge" },
    });
    expect(
      ((await made.json()) as { monitor: { group: string } }).monitor.group,
    ).toBe("Edge");
  });
});

describe("a path under /api/v1 that is no route", () => {
  it("answers a JSON 404 naming the reference, for any method", async () => {
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"] as const) {
      const res = await unknownRoute[method](
        new Request("https://statoss.test/api/v1/monitors", { method }),
      );
      expect(res.status, method).toBe(404);
      expect(res.headers.get("content-type")).toContain("application/json");
      const body = (await res.json()) as {
        error: { code: string; message: string };
      };
      expect(body.error.code).toBe("not_found");
      expect(body.error.message).toContain("/api/v1/monitors");
      expect(body.error.message).toContain("/api/v1/openapi.json");
    }
  });
});

describe("a monitor's own interval through the API", () => {
  it("is set, kept by a later change, and cleared with null", async () => {
    const patch = async (body: unknown) => {
      const res = await call(oneMonitor.PATCH, keys.owner, {
        method: "PATCH",
        body,
        params: { pageId: "p1", monitorId: "m1" },
      });
      const json = (await res.json()) as {
        monitor?: { intervalSeconds: number | null };
      };
      return [res.status, json.monitor?.intervalSeconds];
    };
    expect(await patch({ intervalSeconds: 300 })).toEqual([200, 300]);
    expect(await patch({ name: "Renamed" })).toEqual([200, 300]);
    expect((await patch({ intervalSeconds: 5 }))[0]).toBe(400);
    expect(await patch({ intervalSeconds: null })).toEqual([200, null]);
  });
});

describe("archiving a monitor through the API", () => {
  const patch = (secret: string, body: unknown, monitorId = "m1") =>
    call(oneMonitor.PATCH, secret, {
      method: "PATCH",
      body,
      params: { pageId: "p1", monitorId },
    });
  const listed = async (query = "") =>
    (
      (await (await call(monitorList.GET, keys.read, { query })).json()) as {
        monitors: { id: string; archivedAt: string | null }[];
      }
    ).monitors.map((m) => m.id);

  it("takes it off the list and the server's count, keeps it readable, and brings it back last", async () => {
    handle.db
      .insert(monitor)
      .values({
        id: "m2",
        pageId: "p1",
        name: "Web",
        url: "https://b.example",
        position: 1,
      })
      .run();
    const res = await patch(keys.owner, { archived: true });
    expect(res.status).toBe(200);
    const archived = (
      (await res.json()) as { monitor: { archivedAt: string | null } }
    ).monitor;
    expect(archived.archivedAt).not.toBeNull();
    expect(await listed()).toEqual(["m2"]);
    expect(await listed("?archived=true")).toEqual(["m1"]);
    // Still there by id, and still removable.
    const one = await call(oneMonitor.GET, keys.read, {
      params: { pageId: "p1", monitorId: "m1" },
    });
    expect(one.status).toBe(200);
    // Not checked on request either.
    const checked = await call(check.POST, keys.owner, {
      method: "POST",
      params: { pageId: "p1", monitorId: "m1" },
    });
    expect(checked.status).toBe(409);
    expect(state.checked).toEqual([]);
    // Back, last on the page.
    const back = await patch(keys.owner, { archived: false });
    expect(back.status).toBe(200);
    expect(await listed()).toEqual(["m2", "m1"]);
    expect(events()).toEqual(
      expect.arrayContaining([
        "monitor.archived: Shop",
        "monitor.restored: Shop",
      ]),
    );
    expect(events()).not.toContain("monitor.changed: Shop");
  });

  it("frees a place under the server's limit, and refuses to restore past it", async () => {
    vi.stubEnv("MAX_MONITORS_PER_PAGE", "1");
    expect((await patch(keys.owner, { archived: true })).status).toBe(200);
    const made = await call(monitorList.POST, keys.owner, {
      method: "POST",
      body: { url: "https://new.example" },
    });
    expect(made.status).toBe(201);
    const refused = await patch(keys.owner, { archived: false });
    expect(refused.status).toBe(422);
    expect(await listed("?archived=true")).toEqual(["m1"]);
  });

  it("resolves the automatic incident it leaves open", async () => {
    const { incidentMonitor } = await import("@/db/schema");
    handle.db
      .insert(incident)
      .values({
        id: "auto1",
        pageId: "p1",
        kind: "incident",
        title: "API is down",
        status: "investigating",
        impact: "major",
        auto: true,
        startedAt: Date.now() - 60_000,
      })
      .run();
    handle.db
      .insert(incidentMonitor)
      .values({ incidentId: "auto1", monitorId: "m1" })
      .run();
    await patch(keys.owner, { archived: true });
    expect(
      handle.db.select().from(incident).where(eq(incident.id, "auto1")).get(),
    ).toMatchObject({ status: "resolved" });
  });

  it("refuses an archived that is not true or false, and a read key", async () => {
    expect((await patch(keys.owner, { archived: "yes" })).status).toBe(400);
    expect((await patch(keys.read, { archived: true })).status).toBe(403);
    expect(
      (await call(monitorList.GET, keys.read, { query: "?archived=maybe" }))
        .status,
    ).toBe(400);
  });
});

describe("what archiving leaves behind", () => {
  const patch = (body: unknown, monitorId = "m1") =>
    call(oneMonitor.PATCH, keys.owner, {
      method: "PATCH",
      body,
      params: { pageId: "p1", monitorId },
    });

  it("lets a shared automatic incident end without the archived monitor", async () => {
    const { incidentMonitor } = await import("@/db/schema");
    handle.db
      .insert(monitor)
      .values({ id: "m2", pageId: "p1", name: "Web", url: "https://b.example" })
      .run();
    handle.db
      .insert(incident)
      .values({
        id: "auto2",
        pageId: "p1",
        kind: "incident",
        title: "Down",
        status: "investigating",
        impact: "major",
        auto: true,
        startedAt: Date.now() - 60_000,
      })
      .run();
    handle.db
      .insert(incidentMonitor)
      .values([
        { incidentId: "auto2", monitorId: "m1" },
        { incidentId: "auto2", monitorId: "m2" },
      ])
      .run();
    await patch({ archived: true });
    const links = handle.db
      .select()
      .from(incidentMonitor)
      .where(eq(incidentMonitor.incidentId, "auto2"))
      .all()
      .map((l) => l.monitorId);
    // Still open for m2, no longer waiting on m1.
    expect(links).toEqual(["m2"]);
    expect(
      handle.db.select().from(incident).where(eq(incident.id, "auto2")).get()
        ?.resolvedAt,
    ).toBeNull();
  });

  it("restores from a fresh state, with a heartbeat's clock started again", async () => {
    const { getState, setState } = await import("./checks");
    const sqlite = handle.sqlite;
    setState(sqlite, {
      monitorId: "m1",
      status: "down",
      consecutiveFails: 5,
      consecutiveSlow: 0,
      since: Date.now() - 86_400_000,
    });
    handle.db
      .insert(monitor)
      .values({
        id: "hb",
        pageId: "p1",
        name: "Job",
        type: "heartbeat",
        url: "",
        heartbeatToken: "tok-hb",
        heartbeatPeriodSeconds: 3600,
        heartbeatGraceSeconds: 0,
        heartbeatLastAt: Date.now() - 30 * 86_400_000,
      })
      .run();
    await patch({ archived: true });
    await patch({ archived: true }, "hb");
    const before = Date.now();
    await patch({ archived: false });
    await patch({ archived: false }, "hb");
    expect(getState(sqlite, "m1")).toBeUndefined();
    expect(
      handle.db.select().from(monitor).where(eq(monitor.id, "hb")).get()
        ?.heartbeatLastAt,
    ).toBeGreaterThanOrEqual(before);
  });

  it("refuses a place in the order for a monitor that stays archived, changing nothing", async () => {
    await patch({ archived: true });
    const res = await patch({ position: 0, name: "Renamed" });
    expect(res.status).toBe(409);
    expect(
      handle.db.select().from(monitor).where(eq(monitor.id, "m1")).get()?.name,
    ).toBe("API");
    // Restored and placed in one call is fine.
    expect((await patch({ archived: false, position: 0 })).status).toBe(200);
  });
});
