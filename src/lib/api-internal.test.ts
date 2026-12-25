import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import { subscriber } from "@/db/schema";
import { createApiKey } from "./api-keys";
import { testDb } from "./test-db";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const mailed = vi.hoisted(() => ({ subjects: [] as string[] }));
vi.mock("./subscribers", async (original) => ({
  ...(await original<typeof import("./subscribers")>()),
  mailSubscribers: async (_page: unknown, message: { subject: string }) => {
    mailed.subjects.push(message.subject);
  },
}));

const { POST } = await import("@/app/api/v1/pages/[pageId]/incidents/route");
const { PATCH, GET } =
  await import("@/app/api/v1/pages/[pageId]/incidents/[incidentId]/route");

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
let key = "";

beforeEach(() => {
  const handle = testDb();
  globals.__statossDb = handle;
  const made = createApiKey(
    handle.db,
    { userId: "u1", name: "CI", access: "write", pageId: null },
    Date.now(),
  );
  if ("error" in made) throw new Error(made.error);
  key = made.secret;
  mailed.subjects = [];
  handle.db
    .insert(subscriber)
    .values({
      id: "s1",
      pageId: "p1",
      email: "r@example.com",
      token: "t",
      confirmedAt: 1,
    })
    .run();
});

afterEach(() => vi.unstubAllEnvs());

const req = (method: string, body: unknown) =>
  new Request("https://statoss.test/api/v1/pages/p1/incidents", {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });

async function openOne(body: Record<string, unknown>) {
  const res = await POST(
    req("POST", { title: "Queue backed up", message: "Looking.", ...body }),
    {
      params: Promise.resolve({ pageId: "p1" }),
    },
  );
  return {
    status: res.status,
    body: (await res.json()) as { incident: Record<string, unknown> },
  };
}

describe("internal incidents in the API", () => {
  it("opens one with internal true and says so; a public one says nothing of it", async () => {
    const internal = await openOne({ internal: true, notify: false });
    expect(internal.status).toBe(201);
    expect(internal.body.incident.internal).toBe(true);
    const shown = await openOne({ notify: false });
    expect("internal" in shown.body.incident).toBe(false);
  });

  it("publishes with internal false, and will not make a public one internal", async () => {
    const { body } = await openOne({ internal: true, notify: false });
    const id = String(body.incident.id);
    const ctx = { params: Promise.resolve({ pageId: "p1", incidentId: id }) };
    const res = await PATCH(
      req("PATCH", { internal: false, notify: false }),
      ctx,
    );
    expect(res.status).toBe(200);
    expect(
      "internal" in ((await res.json()) as { incident: object }).incident,
    ).toBe(false);
    const back = await PATCH(req("PATCH", { internal: true }), ctx);
    expect(back.status).toBe(400);
    const got = await GET(
      new Request("https://statoss.test/x", {
        headers: { authorization: `Bearer ${key}` },
      }),
      ctx,
    );
    expect(
      ((await got.json()) as { incident: { title: string } }).incident.title,
    ).toBe("Queue backed up");
  });
});

describe("after the review", () => {
  it("makes an edit sent with the publish first, so subscribers get the final words", async () => {
    const { body } = await openOne({
      internal: true,
      notify: false,
      title: "db-primary 5xx",
    });
    const ctx = {
      params: Promise.resolve({
        pageId: "p1",
        incidentId: String(body.incident.id),
      }),
    };
    const bad = await PATCH(
      req("PATCH", { internal: false, impact: "bogus" }),
      ctx,
    );
    expect(bad.status).toBe(400);
    expect(mailed.subjects).toEqual([]);
    const res = await PATCH(
      req("PATCH", { internal: false, title: "Login is slow" }),
      ctx,
    );
    expect(res.status).toBe(200);
    expect(mailed.subjects).toHaveLength(1);
    expect(mailed.subjects[0]).toContain("Login is slow");
  });

  it("refuses an internal maintenance window", async () => {
    const res = await POST(
      req("POST", {
        kind: "maintenance",
        internal: true,
        title: "Upgrade",
        startsAt: new Date(Date.now() + 3_600_000).toISOString(),
        endsAt: new Date(Date.now() + 7_200_000).toISOString(),
      }),
      { params: Promise.resolve({ pageId: "p1" }) },
    );
    expect(res.status).toBe(400);
  });
});
