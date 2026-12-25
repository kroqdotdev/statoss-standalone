import { beforeEach, describe, expect, it } from "vitest";
import { openDb } from "@/db";
import { monitor, statusPage, user } from "@/db/schema";
import { createApiKey } from "@/lib/api-keys";
import { useTestPlaces } from "@/lib/test-places";

const { GET, PATCH } = await import("./route");

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };

let keys: { read: string; write: string };

function key(
  handle: ReturnType<typeof openDb>,
  access: "read" | "write",
): string {
  const made = createApiKey(
    handle.db,
    { userId: "u1", name: access, access, pageId: null },
    Date.now(),
  );
  if ("error" in made) throw new Error(made.error);
  return made.secret;
}

beforeEach(() => {
  useTestPlaces([
    { code: "iad", label: "Virginia, USA", region: "north-america" },
    { code: "ord", label: "Chicago, USA", region: "north-america" },
  ]);
  const handle = openDb(":memory:");
  globals.__statossDb = handle;
  handle.db
    .insert(user)
    .values({ id: "u1", name: "u1", email: "u1@example.com" })
    .run();
  handle.db
    .insert(statusPage)
    .values({ id: "p1", userId: "u1", name: "Shop", slug: "shop" })
    .run();
  handle.db
    .insert(monitor)
    .values([
      {
        id: "beat",
        pageId: "p1",
        name: "Nightly backup",
        type: "heartbeat",
        url: "",
        heartbeatToken: "tok_nightly",
        heartbeatPeriodSeconds: 86_400,
        heartbeatGraceSeconds: 600,
      },
      {
        id: "web",
        pageId: "p1",
        name: "API",
        url: "https://example.com",
        method: "POST",
        keywordMode: "present",
      },
    ])
    .run();
  keys = { read: key(handle, "read"), write: key(handle, "write") };
});

function call(
  handler: typeof GET,
  secret: string,
  monitorId: string,
  body?: unknown,
) {
  return handler(
    new Request(`http://localhost/api/v1/pages/p1/monitors/${monitorId}`, {
      method: body === undefined ? "GET" : "PATCH",
      headers: {
        authorization: `Bearer ${secret}`,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    { params: Promise.resolve({ pageId: "p1", monitorId }) },
  );
}

describe("a monitor through the API", () => {
  it("gives a heartbeat's ping URL to a write key, and not to a read key", async () => {
    const written = await (await call(GET, keys.write, "beat")).json();
    expect(written.monitor.heartbeat.pingUrl).toMatch(
      /\/api\/heartbeat\/tok_nightly$/,
    );
    const read = await (await call(GET, keys.read, "beat")).json();
    expect(read.monitor.heartbeat).toMatchObject({
      periodSeconds: 86_400,
      pingUrl: null,
    });
  });

  it("refuses a method or keywordMode it does not know, and keeps the saved one", async () => {
    for (const [body, field] of [
      [{ method: "FETCH" }, "method"],
      [{ keywordMode: "maybe" }, "keywordMode"],
    ] as const) {
      const res = await call(PATCH, keys.write, "web", body);
      expect(res.status).toBe(400);
      expect((await res.json()).error.message).toContain(field);
    }
    const saved = await (await call(GET, keys.write, "web")).json();
    expect(saved.monitor.method).toBe("POST");
  });

  it("refuses a header value with a line break, instead of making it two headers", async () => {
    const res = await call(PATCH, keys.write, "web", {
      headers: { "X-Token": "a\r\nX-Admin: yes" },
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toContain("X-Token");
    const named = await call(PATCH, keys.write, "web", {
      headers: { "X-A: b": "c" },
    });
    expect(named.status).toBe(400);
  });

  it("takes the places and regions that run its checks, and keeps them when left out", async () => {
    const homes = async () =>
      (await (await call(GET, keys.write, "web")).json()).monitor.homePlaces;
    expect(await homes()).toBeNull();
    const set = await call(PATCH, keys.write, "web", {
      homePlaces: ["europe", "iad"],
    });
    expect(set.status).toBe(200);
    expect((await set.json()).monitor.homePlaces).toEqual(["europe", "iad"]);
    expect(
      (await call(PATCH, keys.write, "web", { name: "API 2" })).status,
    ).toBe(200);
    expect(await homes()).toEqual(["europe", "iad"]);
    for (const homePlaces of [["oslo", "berlin"], ["mars"], [3]]) {
      const res = await call(PATCH, keys.write, "web", { homePlaces });
      expect(res.status, JSON.stringify(homePlaces)).toBe(400);
    }
    expect(await homes()).toEqual(["europe", "iad"]);
    const cleared = await call(PATCH, keys.write, "web", { homePlaces: null });
    expect(cleared.status).toBe(200);
    expect(await homes()).toBeNull();
  });

  it("says when to come back after the minute's 120 requests", async () => {
    for (let i = 0; i < 120; i++)
      expect((await call(GET, keys.read, "web")).status).toBe(200);
    const over = await call(GET, keys.read, "web");
    expect(over.status).toBe(429);
    const wait = Number(over.headers.get("retry-after"));
    expect(wait).toBeGreaterThanOrEqual(1);
    expect(wait).toBeLessThanOrEqual(60);
  });
});
