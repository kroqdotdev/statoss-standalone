import nock from "nock";
import { event, change } from "@pagerduty/pdjs";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { openDb } from "@/db";
import { alert, deploy } from "@/db/schema";
import { createSource } from "./on-call";
import { resetIntake } from "./intake";
import { testDb } from "./test-db";

/**
 * PagerDuty's own JavaScript SDK against our endpoint: its requests, as
 * it makes them, are handed to the route and its answer back, so what the
 * SDK sends and what it reads are both what PagerDuty's would be.
 */

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

vi.mock("./alert-paging", async (original) => ({
  ...(await original<typeof import("./alert-paging")>()),
  alertChanged: async () => undefined,
}));

const { pagerDutyChange, pagerDutyV2 } = await import("./intake-routes");

const HOST = "api.statoss.test";
const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
let key = "";
const seen: Array<{
  path: string;
  headers: Record<string, string | string[]>;
}> = [];

beforeAll(() => {
  nock.disableNetConnect();
  // Every request the SDK makes to the host goes to the route, as it was made.
  nock(`https://${HOST}`)
    .persist()
    .post(/.*/)
    // nock 15 hands the reply the request itself, as a fetch Request. It
    // must take one argument: with two, nock waits on a callback instead.
    .reply(async (request: Request) => {
      const url = new URL(request.url);
      const path = url.pathname + url.search;
      seen.push({ path, headers: Object.fromEntries(request.headers) });
      const handler =
        path === "/v2/change/enqueue" ? pagerDutyChange : pagerDutyV2;
      const res = await handler(
        new Request(`https://${HOST}${path}`, {
          method: "POST",
          headers: {
            "content-type": request.headers.get("content-type") ?? "",
          },
          body: await request.text(),
        }),
      );
      return [
        res.status,
        await res.text(),
        { "content-type": "application/json" },
      ];
    });
});

afterAll(() => {
  nock.cleanAll();
  nock.enableNetConnect();
});

beforeEach(() => {
  const handle = testDb();
  globals.__statossDb = handle;
  resetIntake();
  seen.length = 0;
  const made = createSource(
    handle.db,
    { id: "p1", userId: "u1" },
    { name: "SDK" },
    Date.now(),
    3,
  );
  if ("error" in made) throw new Error(made.error);
  key = made.key;
});

afterEach(() => vi.unstubAllEnvs());

const alerts = () => globals.__statossDb!.db.select().from(alert).all();

describe("PagerDuty's JavaScript SDK, pointed at api.<root>", () => {
  // The SDK's types ask every event for a payload; acknowledge and resolve
  // send none, as PagerDuty's documentation has them.
  it("triggers, acknowledges and resolves, and reads our answers as PagerDuty's", async () => {
    const triggered = await event({
      server: HOST,
      data: {
        routing_key: key,
        event_action: "trigger",
        dedup_key: "cpu-web1",
        payload: {
          summary: "CPU over 95% on web1",
          source: "web1",
          severity: "warning",
        },
      },
    });
    expect(triggered.response.status).toBe(202);
    expect(triggered.data).toEqual({
      status: "success",
      message: "Event processed",
      dedup_key: "cpu-web1",
    });
    expect(seen[0].path).toBe("/v2/enqueue");
    expect(alerts()).toMatchObject([
      {
        summary: "CPU over 95% on web1",
        severity: "warning",
        status: "triggered",
      },
    ]);
    await event({
      server: HOST,
      data: {
        routing_key: key,
        event_action: "acknowledge",
        dedup_key: "cpu-web1",
      } as never,
    });
    expect(alerts()[0].status).toBe("acknowledged");
    await event({
      server: HOST,
      data: {
        routing_key: key,
        event_action: "resolve",
        dedup_key: "cpu-web1",
      } as never,
    });
    expect(alerts()[0].status).toBe("resolved");
  });

  it("gets PagerDuty's 400 for an event it should not send", async () => {
    const res = await event({
      server: HOST,
      data: {
        routing_key: key,
        event_action: "trigger",
        payload: { summary: "x", source: "y", severity: "fatal" },
      } as never,
    });
    expect(res.response.status).toBe(400);
    expect(res.data).toMatchObject({ status: "invalid event" });
  });

  it("sends change events, which become deploy markers", async () => {
    const res = await change({
      server: HOST,
      data: {
        routing_key: key,
        payload: {
          summary: "Deployed v3.2.0",
          source: "ci",
          timestamp: new Date().toISOString(),
        },
        links: [{ href: "https://ci.example/runs/42", text: "Run" }],
        // The SDK's types ask change events for a severity, which
        // PagerDuty's change events do not have.
      } as never,
    });
    expect(res.response.status).toBe(202);
    expect(seen[0].path).toBe("/v2/change/enqueue");
    expect(globals.__statossDb!.db.select().from(deploy).all()).toMatchObject([
      { version: "Deployed v3.2.0", url: "https://ci.example/runs/42" },
    ]);
  });
});
