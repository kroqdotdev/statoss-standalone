import { beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import { monitor, statusPage, user } from "@/db/schema";
import { insertCheck } from "@/lib/checks";

let session: {
  user: Record<string, unknown>;
  session: Record<string, unknown>;
} | null = null;
vi.mock("@/lib/session", () => ({
  getSession: () => Promise.resolve(session),
}));

const { GET } = await import("./route");

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };

beforeEach(() => {
  const handle = openDb(":memory:");
  globals.__statossDb = handle;
  for (const id of ["u1", "u2"]) {
    handle.db
      .insert(user)
      .values({ id, name: id, email: `${id}@example.com` })
      .run();
    handle.db
      .insert(statusPage)
      .values({ id: `p-${id}`, userId: id, name: id, slug: id })
      .run();
    handle.db
      .insert(monitor)
      .values({
        id: `m-${id}`,
        pageId: `p-${id}`,
        name: "API",
        url: "https://example.com",
      })
      .run();
    for (let i = 0; i < 3; i++)
      insertCheck(handle.sqlite, {
        monitorId: `m-${id}`,
        ts: 1000 + i,
        ok: 1,
        statusCode: 200,
        latencyMs: 10 + i,
        error: null,
      });
  }
  session = {
    user: {
      id: "u1",
      name: "u1",
      email: "u1@example.com",
      createdAt: new Date(0),
    },
    session: {},
  };
});

describe("the account export", () => {
  it("needs a signed-in user", async () => {
    session = null;
    expect((await GET()).status).toBe(401);
  });

  it("streams the account's own pages, monitors and checks as JSON", async () => {
    const res = await GET();
    expect(res.headers.get("content-disposition")).toMatch(
      /^attachment; filename="statoss-export-\d{4}-\d{2}-\d{2}\.json"$/,
    );
    const body = JSON.parse(await res.text());
    expect(body.account.email).toBe("u1@example.com");
    expect(body.pages).toHaveLength(1);
    expect(body.pages[0].slug).toBe("u1");
    expect(body.pages[0]).not.toHaveProperty("userId");
    const [exported] = body.pages[0].monitors;
    expect(exported.url).toBe("https://example.com");
    const check = (ts: number, latencyMs: number) => ({
      ts,
      ok: 1,
      statusCode: 200,
      latencyMs,
      error: null,
      maintenance: 0,
      remoteOk: null,
      remoteLatencyMs: null,
      location: null,
      remoteLocation: null,
      latencyCounted: 1,
    });
    expect(exported.type).toBe("http");
    expect(exported.checks).toEqual([
      check(1000, 10),
      check(1001, 11),
      check(1002, 12),
    ]);
    expect(exported.hours).toHaveLength(1);
    expect(exported.hours[0]).toMatchObject({ total: 3, up: 3 });
    expect(exported).not.toHaveProperty("heartbeatToken");
    expect(body.pages[0]).not.toHaveProperty("passwordHash");
    expect(body.pages[0]).not.toHaveProperty("webhookSecret");
    expect(body.pages[0].incidents).toEqual([]);
    expect(body.pages[0].templates).toEqual([]);
    expect(body.pages[0].subscribers).toEqual([]);
    expect(body.pages[0].deploys).toEqual([]);
    expect(body.account.apiKeys).toEqual([]);
  });
});
