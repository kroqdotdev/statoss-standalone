import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as onCallRoute } from "@/app/api/v1/pages/[pageId]/on-call/route";
import { POST as mcpRoute } from "@/app/api/v1/mcp/route";
import { openDb } from "@/db";
import { member, statusPage, user, type Schedule } from "@/db/schema";
import { createApiKey } from "./api-keys";
import {
  createPolicy,
  savePolicy,
  setPagePolicy,
  setSourcePaging,
  type Target,
} from "./escalation";
import { createSource } from "./on-call";
import { addLayer, addOverride, createSchedule } from "./schedules";
import { ensureOwnTeam } from "./teams";
import { testDb } from "./test-db";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

// On-call can be turned off for a test.
const state = vi.hoisted(() => ({
  onCall: true,
}));
vi.mock("./on-call", async (importOriginal) => {
  const real = await importOriginal<typeof import("./on-call")>();
  return {
    ...real,
    onCallOn: () => state.onCall && real.onCallOn(),
  };
});

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
const T = Date.UTC(2026, 9, 8, 12);
const HOUR = 3_600_000;

let db: ReturnType<typeof testDb>["db"];
let primary: Schedule;
let weekend: Schedule;
const ids = { policy: "", payments: "", source: "" };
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

function schedule(name: string, at: number): Schedule {
  const made = createSchedule(
    db,
    "u1",
    { name, timeZone: "Europe/Copenhagen" },
    at,
  );
  if ("error" in made) throw new Error(made.error);
  return made.schedule;
}

function policy(
  name: string,
  levels: Array<{ delayMinutes: number; targets: Target[] }>,
): string {
  const made = createPolicy(db, "u1", { name }, T);
  if ("error" in made) throw new Error(made.error);
  const problem = savePolicy(db, made.policy, { name, repeat: 1, levels });
  if (problem) throw new Error(problem);
  return made.policy.id;
}

beforeEach(() => {
  state.onCall = true;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T);
  const handle = testDb();
  globals.__statossDb = handle;
  db = handle.db;
  ensureOwnTeam(db, { id: "u1", name: "Owner" });
  db.insert(user)
    .values([
      { id: "u2", name: "Two", email: "two@example.com" },
      { id: "u3", name: "Third", email: "third@example.com" },
    ])
    .run();
  ensureOwnTeam(db, { id: "u2", name: "Two" });
  db.insert(member)
    .values({
      id: "m3",
      organizationId: "u1",
      userId: "u3",
      role: "member",
      createdAt: new Date(T),
    })
    .run();
  db.insert(statusPage)
    .values([
      { id: "p9", userId: "u1", name: "Shop", slug: "shop" },
      { id: "p2", userId: "u2", name: "Theirs", slug: "theirs" },
    ])
    .run();

  // Daily turns from midnight in Copenhagen: the Owner, then Third.
  primary = schedule("Primary", T - 2 * HOUR);
  const layer = addLayer(db, primary, {
    name: "Days",
    unit: "day",
    length: 1,
    startsAt: Date.UTC(2026, 9, 6, 22),
    endsAt: null,
    members: ["u1", "u3"],
    restriction: null,
  });
  if ("error" in layer) throw new Error(layer.error);
  weekend = schedule("Weekend", T - HOUR);

  ids.policy = policy("Default", [
    { delayMinutes: 5, targets: [{ kind: "schedule", id: primary.id }] },
    {
      delayMinutes: 10,
      targets: [
        { kind: "user", id: "u1" },
        { kind: "schedule", id: weekend.id },
      ],
    },
  ]);
  ids.payments = policy("Payments", [
    { delayMinutes: 1, targets: [{ kind: "user", id: "u3" }] },
  ]);
  const page = { id: "p1", userId: "u1" };
  if (setPagePolicy(db, page, ids.policy)) throw new Error("no policy");
  const stripe = createSource(db, page, { name: "Stripe" }, T);
  if ("error" in stripe) throw new Error(stripe.error);
  ids.source = stripe.source.id;
  setSourcePaging(db, stripe.source, "u1", ids.payments);
  // A source that pages through the page's policy adds no other.
  const grafana = createSource(db, page, { name: "Grafana" }, T);
  if ("error" in grafana) throw new Error(grafana.error);
  setSourcePaging(db, grafana.source, "u1", "page");

  keys.write = key("u1", "CI", "write");
  keys.read = key("u1", "Read", "read");
  keys.shop = key("u1", "Shop CI", "read", "p9");
  keys.other = key("u2", "Theirs", "write");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

type Body = Record<string, unknown> & {
  error?: { code: string; message: string };
};

async function onCall(
  secret: string,
  pageId: string,
): Promise<{ status: number; body: Body }> {
  const res = await onCallRoute(
    new Request(`https://statoss.test/api/v1/pages/${pageId}/on-call`, {
      headers: { authorization: `Bearer ${secret}` },
    }),
    { params: Promise.resolve({ pageId }) } as never,
  );
  return { status: res.status, body: (await res.json()) as Body };
}

const owner = { id: "u1", name: "Owner", email: "owner@example.com" };
const third = { id: "u3", name: "Third", email: "third@example.com" };

describe("who is on call", () => {
  it("names each schedule's person and until when, and who each level would page", async () => {
    const res = await onCall(keys.write, "p1");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({
      pageId: "p1",
      at: new Date(T).toISOString(),
      schedules: [
        {
          id: primary.id,
          name: "Primary",
          timeZone: "Europe/Copenhagen",
          onCall: third,
          // Midnight in Copenhagen.
          until: "2026-10-08T22:00:00.000Z",
        },
        {
          id: weekend.id,
          name: "Weekend",
          timeZone: "Europe/Copenhagen",
          onCall: null,
          until: null,
        },
      ],
      policies: [
        {
          id: ids.policy,
          name: "Default",
          repeat: 1,
          forPage: true,
          sources: [],
          levels: [
            {
              level: 1,
              delayMinutes: 5,
              targets: [{ kind: "schedule", id: primary.id, name: "Primary" }],
              pages: [third],
            },
            {
              level: 2,
              delayMinutes: 10,
              targets: [
                { kind: "user", id: "u1", name: "Owner" },
                { kind: "schedule", id: weekend.id, name: "Weekend" },
              ],
              pages: [owner],
            },
          ],
        },
        {
          id: ids.payments,
          name: "Payments",
          repeat: 1,
          forPage: false,
          sources: [{ id: ids.source, name: "Stripe" }],
          levels: [
            {
              level: 1,
              delayMinutes: 1,
              targets: [{ kind: "user", id: "u3", name: "Third" }],
              pages: [third],
            },
          ],
        },
      ],
    });
  });

  it("follows an override, and passes over someone who left", async () => {
    const over = addOverride(
      db,
      primary,
      { userId: "u1", startsAt: T - HOUR, endsAt: T + 2 * HOUR },
      T,
    );
    if ("error" in over) throw new Error(over.error);
    const covered = (await onCall(keys.write, "p1")).body as {
      schedules: Array<{ onCall: unknown; until: string | null }>;
      policies: Array<{ levels: Array<{ pages: unknown[] }> }>;
    };
    expect(covered.schedules[0]).toMatchObject({
      onCall: owner,
      until: new Date(T + 2 * HOUR).toISOString(),
    });
    expect(covered.policies[0].levels[0].pages).toEqual([owner]);

    // Third leaves: their turn pages nobody, and their name is not kept.
    db.delete(member)
      .where(and(eq(member.organizationId, "u1"), eq(member.userId, "u3")))
      .run();
    vi.setSystemTime(T + 3 * HOUR);
    const left = (await onCall(keys.write, "p1")).body as {
      schedules: Array<{ onCall: unknown }>;
      policies: Array<{
        levels: Array<{ targets: Array<{ name: string }>; pages: unknown[] }>;
      }>;
    };
    expect(left.schedules[0].onCall).toBeNull();
    expect(left.policies[1].levels[0]).toMatchObject({
      targets: [{ name: "Someone no longer in the team" }],
      pages: [],
    });
  });

  it("lets a read key and a key held to the page read it, and refuses other pages", async () => {
    expect((await onCall(keys.read, "p1")).status).toBe(200);
    const shop = await onCall(keys.shop, "p9");
    expect(shop.status).toBe(200);
    expect(shop.body).toMatchObject({ pageId: "p9", policies: [] });
    expect((shop.body.schedules as unknown[]).length).toBe(2);
    for (const [secret, pageId] of [
      [keys.shop, "p1"],
      [keys.write, "p2"],
      [keys.other, "p1"],
      [keys.write, "nope"],
    ])
      expect(await onCall(secret, pageId)).toMatchObject({
        status: 404,
        body: { error: { code: "not_found" } },
      });
    // Their own page shows nothing of ours.
    const theirs = await onCall(keys.other, "p2");
    expect(theirs.status).toBe(200);
    expect(JSON.stringify(theirs.body)).not.toContain(primary.id);
    expect(JSON.stringify(theirs.body)).not.toContain(ids.policy);
  });

  it("is not there for a team without on-call", async () => {
    expect((await onCall(keys.write, "p1")).status).toBe(200);
    state.onCall = false;
    expect(await onCall(keys.write, "p1")).toMatchObject({
      status: 404,
      body: { error: { message: "On-call is not on for this account." } },
    });
  });
});

describe("get_on_call", () => {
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

  const tools = async (secret: string) =>
    (await mcp(secret, "tools/list")).result.tools ?? [];

  it("is offered with on-call, to read keys too, as a reader", async () => {
    const read = await tools(keys.read);
    expect(read.find((t) => t.name === "get_on_call")?.annotations).toEqual({
      readOnlyHint: true,
      openWorldHint: false,
    });
    const names = (await tools(keys.write)).map((t) => t.name);
    expect(names).toContain("get_on_call");
    state.onCall = false;
    expect((await tools(keys.write)).map((t) => t.name)).not.toContain(
      "get_on_call",
    );
  });

  it("answers as the API does, and refuses another team's page", async () => {
    const answer = await mcp(keys.read, "tools/call", {
      name: "get_on_call",
      arguments: { pageId: "p1" },
    });
    expect(answer.result.isError).not.toBe(true);
    expect(JSON.parse(answer.result.content![0].text)).toEqual(
      (await onCall(keys.read, "p1")).body,
    );
    for (const [secret, pageId] of [
      [keys.write, "p2"],
      [keys.shop, "p1"],
    ]) {
      const refused = await mcp(secret, "tools/call", {
        name: "get_on_call",
        arguments: { pageId },
      });
      expect(refused.result.isError).toBe(true);
      expect(refused.result.content![0].text).toMatch(/No such page/);
    }
  });
});
