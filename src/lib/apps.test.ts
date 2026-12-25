import { describe, expect, it } from "vitest";
import { appKey, statusPage, user } from "@/db/schema";
import {
  addKey,
  appByDsn,
  appKeys,
  createApp,
  createPageApp,
  deleteApp,
  dsnFor,
  liveKey,
  MAX_KEYS,
  PLATFORMS,
  readDsn,
  revokeKey,
  setErrorsShare,
  setKeyProtection,
  setStar,
  slugify,
  starredApps,
  teamApp,
  teamApps,
  updateApp,
} from "./apps";
import { testDb } from "./test-db";

const T = Date.UTC(2026, 9, 7, 12);

function setup() {
  const { db } = testDb();
  db.insert(user)
    .values({ id: "u2", name: "Other", email: "other@example.com" })
    .run();
  db.insert(statusPage)
    .values({ id: "p2", userId: "u2", name: "Theirs", slug: "theirs" })
    .run();
  return db;
}

function made(r: ReturnType<typeof createApp>) {
  if ("error" in r) throw new Error(r.error);
  return r;
}

describe("slugify", () => {
  it("writes names as short lowercase slugs", () => {
    expect(slugify("Checkout API")).toBe("checkout-api");
    expect(slugify("  Café   Ølstue! ")).toBe("cafe-lstue");
    expect(slugify("!!!")).toBe("app");
    expect(slugify("x".repeat(60))).toHaveLength(40);
  });
});

describe("readDsn", () => {
  const key = "0123456789abcdef0123456789abcdef";
  it("reads the key and the app's number", () => {
    expect(readDsn(`https://${key}@ingest.example.net/12`)).toEqual({
      key,
      num: 12,
    });
    expect(readDsn(` https://${key.toUpperCase()}:secret@x.test/3 `)).toEqual({
      key,
      num: 3,
    });
  });
  it("refuses what is not a DSN", () => {
    expect(readDsn("Checkout")).toBeNull();
    expect(readDsn(`https://${key}@x.test/abc`)).toBeNull();
    expect(readDsn(`https://short@x.test/1`)).toBeNull();
  });
});

describe("apps", () => {
  it("numbers apps across teams, frees slugs within one, and gives each a key", () => {
    const db = setup();
    const a = made(createApp(db, "u1", { name: "Checkout API" }, T));
    const b = made(createApp(db, "u1", { name: "Checkout API" }, T + 1));
    const c = made(createApp(db, "u2", { name: "Checkout API" }, T + 2));
    expect([a.app.num, b.app.num, c.app.num]).toEqual([1, 2, 3]);
    expect([a.app.slug, b.app.slug, c.app.slug]).toEqual([
      "checkout-api",
      "checkout-api-2",
      "checkout-api",
    ]);
    expect(a.key).toMatch(/^[0-9a-f]{32}$/);
    expect(liveKey(db, a.app.id)?.key).toBe(a.key);
  });

  it("never gives a removed app's number again", () => {
    const db = setup();
    made(createApp(db, "u1", { name: "One" }, T));
    const two = made(createApp(db, "u1", { name: "Two" }, T + 1));
    deleteApp(db, two.app);
    const three = made(createApp(db, "u2", { name: "Three" }, T + 2));
    expect(three.app.num).toBe(3);
  });

  it("takes a new slug when it is well formed and free in the team", () => {
    const db = setup();
    const a = made(createApp(db, "u1", { name: "Web" }, T));
    const b = made(createApp(db, "u1", { name: "Shop" }, T + 1));
    made(createApp(db, "u2", { name: "Store" }, T + 2));
    const edit = (slug: string) =>
      updateApp(db, a.app, { name: "Web", slug, platform: null, pageId: null });
    expect(edit("Bad Slug")).toBe(
      "Use lowercase letters, digits and dashes, up to 40.",
    );
    expect(edit(b.app.slug)).toBe("Another app has that slug.");
    expect(edit("store")).toBeNull();
    expect(teamApp(db, "u1", a.app.id)?.slug).toBe("store");
    // An empty slug keeps the one it has.
    const now = teamApp(db, "u1", a.app.id)!;
    expect(
      updateApp(db, now, {
        name: "Web",
        slug: "",
        platform: null,
        pageId: null,
      }),
    ).toBeNull();
    expect(teamApp(db, "u1", a.app.id)?.slug).toBe("store");
  });

  it("refuses an empty name, an unknown platform and another team's page", () => {
    const db = setup();
    expect(createApp(db, "u1", { name: "  " }, T)).toEqual({
      error: "Give it a name.",
    });
    expect(createApp(db, "u1", { name: "A", platform: "cobol" }, T)).toEqual({
      error: `Pick a platform from the list: ${PLATFORMS.map((p) => p.id).join(", ")}.`,
    });
    expect(createApp(db, "u1", { name: "A", pageId: "p2" }, T)).toEqual({
      error: "Pick one of the team's status pages.",
    });
    expect(teamApps(db, "u1")).toEqual([]);
  });

  it("gives a new page an app named after it", () => {
    const db = setup();
    createPageApp(db, { id: "p1", userId: "u1", name: "Example" }, T);
    expect(teamApps(db, "u1")).toMatchObject([
      { name: "Example", slug: "example", pageId: "p1" },
    ]);
  });

  it("finds an app by its DSN only within its team and only with a live key", () => {
    const db = setup();
    const a = made(createApp(db, "u1", { name: "Web" }, T));
    const dsn = dsnFor(a.app, a.key);
    expect(appByDsn(db, "u1", dsn)?.id).toBe(a.app.id);
    expect(appByDsn(db, "u2", dsn)).toBeUndefined();
    expect(
      appByDsn(db, "u1", dsn.replace(/\/1$/, `/${a.app.num + 1}`)),
    ).toBeUndefined();
    const second = addKey(db, a.app, "CI", T + 1);
    if ("error" in second) throw new Error(second.error);
    expect(revokeKey(db, a.app, a.key, T + 2)).toBeNull();
    expect(appByDsn(db, "u1", dsn)).toBeUndefined();
    expect(appByDsn(db, "u1", dsnFor(a.app, second.key))?.id).toBe(a.app.id);
  });

  it("keeps the last live key, and caps the live keys", () => {
    const db = setup();
    const a = made(createApp(db, "u1", { name: "Web" }, T));
    expect(revokeKey(db, a.app, a.key, T)).toBe(
      "Add another key before revoking the last.",
    );
    expect(revokeKey(db, a.app, "nope", T)).toBe("That key is gone.");
    for (let i = 1; i < MAX_KEYS; i++) addKey(db, a.app, `k${i}`, T + i);
    expect(addKey(db, a.app, "one more", T + 99)).toEqual({
      error: `Keep at most ${MAX_KEYS} keys.`,
    });
    expect(appKeys(db, a.app.id)).toHaveLength(MAX_KEYS);
  });

  it("changes and removes an app, its keys and stars going with it", () => {
    const db = setup();
    const a = made(createApp(db, "u1", { name: "Web" }, T));
    expect(
      updateApp(db, a.app, { name: "Shop", platform: "node", pageId: "p1" }),
    ).toBeNull();
    expect(teamApp(db, "u1", a.app.id)).toMatchObject({
      name: "Shop",
      platform: "node",
      pageId: "p1",
    });
    expect(
      updateApp(db, a.app, { name: "Shop", platform: null, pageId: "p2" }),
    ).toBe("Pick one of the team's status pages.");
    setStar(db, "u1", a.app.id, true);
    setStar(db, "u1", a.app.id, true);
    expect(starredApps(db, "u1", [a.app.id])).toEqual(new Set([a.app.id]));
    deleteApp(db, a.app);
    expect(teamApp(db, "u1", a.app.id)).toBeUndefined();
    expect(db.select().from(appKey).all()).toEqual([]);
    expect(starredApps(db, "u1", [a.app.id])).toEqual(new Set());
  });

  it("does not reach another team's app by id", () => {
    const db = setup();
    const a = made(createApp(db, "u2", { name: "Theirs" }, T));
    expect(teamApp(db, "u1", a.app.id)).toBeUndefined();
  });
});

describe("protecting a browser key", () => {
  it("gives a new app half of the team's monthly errors and its key any website at 1,200 a minute", () => {
    const db = setup();
    const a = made(createApp(db, "u1", { name: "Web" }, T));
    expect(a.app.errorsShare).toBe(50);
    expect(appKeys(db, a.app.id)[0]).toMatchObject({
      allowedOrigins: [],
      ratePerMinute: 1200,
    });
    const second = addKey(db, a.app, "CI", T + 1);
    if ("error" in second) throw new Error(second.error);
    expect(second).toMatchObject({ allowedOrigins: [], ratePerMinute: 1200 });
  });

  it("adds a key with its websites and rate, checked", () => {
    const db = setup();
    const a = made(createApp(db, "u1", { name: "Web" }, T));
    const k = addKey(db, a.app, "Site", T + 1, {
      allowedWebsites: "Widgets.example\n*.widgets.example",
      ratePerMinute: 120,
    });
    expect(k).toMatchObject({
      allowedOrigins: ["widgets.example", "*.widgets.example"],
      ratePerMinute: 120,
    });
    // A refusal adds no key.
    expect(addKey(db, a.app, "Bad", T + 2, { ratePerMinute: 9 })).toEqual({
      error: "Events a minute is a whole number from 10 to 1,200.",
    });
    expect(
      addKey(db, a.app, "Bad", T + 3, { allowedWebsites: "a b@c" }),
    ).toEqual({ error: expect.stringContaining("is not a website") });
    expect(appKeys(db, a.app.id)).toHaveLength(2);
  });

  it("changes a live key's settings, what is left out staying", () => {
    const db = setup();
    const a = made(createApp(db, "u1", { name: "Web" }, T));
    expect(
      setKeyProtection(db, a.app, a.key, {
        allowedWebsites: ["widgets.example"],
      }),
    ).toMatchObject({
      allowedOrigins: ["widgets.example"],
      ratePerMinute: 1200,
    });
    expect(
      setKeyProtection(db, a.app, a.key.toUpperCase(), { ratePerMinute: 50 }),
    ).toMatchObject({ allowedOrigins: ["widgets.example"], ratePerMinute: 50 });
    expect(
      setKeyProtection(db, a.app, a.key, { allowedWebsites: [] }),
    ).toMatchObject({ allowedOrigins: [], ratePerMinute: 50 });
    // A refusal changes nothing.
    expect(setKeyProtection(db, a.app, a.key, { ratePerMinute: 5000 })).toEqual(
      { error: "Events a minute is a whole number from 10 to 1,200." },
    );
    expect(appKeys(db, a.app.id)[0]).toMatchObject({ ratePerMinute: 50 });
  });

  it("will not change a key that is revoked, gone or another app's", () => {
    const db = setup();
    const a = made(createApp(db, "u1", { name: "Web" }, T));
    const b = made(createApp(db, "u1", { name: "Shop" }, T + 1));
    const second = addKey(db, a.app, "Old", T + 2);
    if ("error" in second) throw new Error(second.error);
    expect(revokeKey(db, a.app, second.key, T + 3)).toBeNull();
    expect(
      setKeyProtection(db, a.app, second.key, { ratePerMinute: 50 }),
    ).toEqual({ error: "That key is revoked." });
    expect(setKeyProtection(db, a.app, "nope", { ratePerMinute: 50 })).toEqual({
      error: "That key is gone.",
    });
    expect(setKeyProtection(db, a.app, b.key, { ratePerMinute: 50 })).toEqual({
      error: "That key is gone.",
    });
    expect(appKeys(db, b.app.id)[0].ratePerMinute).toBe(1200);
  });

  it("sets an app's share from 1 to 100, with updateApp or alone", () => {
    const db = setup();
    const a = made(createApp(db, "u1", { name: "Web" }, T));
    expect(setErrorsShare(db, a.app, 20)).toBeNull();
    expect(teamApp(db, "u1", a.app.id)?.errorsShare).toBe(20);
    for (const bad of [0, 101, 2.5, Number.NaN])
      expect(setErrorsShare(db, a.app, bad)).toBe(
        "The share is a whole number of percent from 1 to 100.",
      );
    expect(teamApp(db, "u1", a.app.id)?.errorsShare).toBe(20);
    // Saving the app's other settings leaves the share; naming it sets it.
    expect(
      updateApp(db, a.app, { name: "Web 2", platform: null, pageId: null }),
    ).toBeNull();
    expect(teamApp(db, "u1", a.app.id)?.errorsShare).toBe(20);
    expect(
      updateApp(db, a.app, {
        name: "Web 2",
        platform: null,
        pageId: null,
        errorsShare: 100,
      }),
    ).toBeNull();
    expect(teamApp(db, "u1", a.app.id)?.errorsShare).toBe(100);
    expect(
      updateApp(db, a.app, {
        name: "Web 2",
        platform: null,
        pageId: null,
        errorsShare: 0,
      }),
    ).toBe("The share is a whole number of percent from 1 to 100.");
  });

  it("keeps the GitHub repository as owner/name, and leaves it when not named", () => {
    const db = setup();
    const a = made(
      createApp(
        db,
        "u1",
        { name: "Web", repository: "https://github.com/acme/web.git" },
        T,
      ),
    );
    expect(a.app.repository).toBe("acme/web");
    expect(
      createApp(db, "u1", { name: "Shop", repository: "acme" }, T),
    ).toEqual({ error: "Give the GitHub repository as owner/name." });
    expect(teamApps(db, "u1").map((x) => x.name)).toEqual(["Web"]);
    const base = { name: "Web", platform: null, pageId: null };
    // Saving the app's other settings leaves it.
    expect(updateApp(db, a.app, base)).toBeNull();
    expect(teamApp(db, "u1", a.app.id)?.repository).toBe("acme/web");
    expect(
      updateApp(db, a.app, { ...base, repository: "git@github.com:acme/shop" }),
    ).toBeNull();
    expect(teamApp(db, "u1", a.app.id)?.repository).toBe("acme/shop");
    expect(
      updateApp(db, a.app, { ...base, name: "Web 2", repository: "nope" }),
    ).toBe("Give the GitHub repository as owner/name.");
    // Refused, nothing else was saved either.
    expect(teamApp(db, "u1", a.app.id)).toMatchObject({
      name: "Web",
      repository: "acme/shop",
    });
    expect(updateApp(db, a.app, { ...base, repository: "" })).toBeNull();
    expect(teamApp(db, "u1", a.app.id)?.repository).toBeNull();
    expect(
      updateApp(db, a.app, { ...base, repository: "acme/web" }),
    ).toBeNull();
    expect(updateApp(db, a.app, { ...base, repository: null })).toBeNull();
    expect(teamApp(db, "u1", a.app.id)?.repository).toBeNull();
  });
});
