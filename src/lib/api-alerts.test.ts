import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import { createApiKey } from "./api-keys";
import { triggerAlert } from "./alert-records";
import { testDb } from "./test-db";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

vi.mock("./alert-paging", async (original) => ({
  ...(await original<typeof import("./alert-paging")>()),
  alertChanged: async () => undefined,
}));

const { GET: list } = await import("@/app/api/v1/pages/[pageId]/alerts/route");
const { GET: one } =
  await import("@/app/api/v1/pages/[pageId]/alerts/[alertId]/route");
const { POST: act } =
  await import("@/app/api/v1/pages/[pageId]/alerts/[alertId]/[action]/route");

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
const keys = { write: "", read: "" };
let alertId = "";

beforeEach(() => {
  const handle = testDb();
  globals.__statossDb = handle;
  for (const access of ["write", "read"] as const) {
    const made = createApiKey(
      handle.db,
      { userId: "u1", name: access, access, pageId: null },
      Date.now(),
    );
    if ("error" in made) throw new Error(made.error);
    keys[access] = made.secret;
  }
  alertId = triggerAlert(handle.db, {
    pageId: "p1",
    sourceId: null,
    scope: "s1",
    dedupKey: "db",
    summary: "Database is down",
    severity: "critical",
    details: { details: { region: "eu" } },
    via: "pagerduty",
    by: "Grafana (PagerDuty API)",
    now: Date.now(),
  }).alert.id;
});

afterEach(() => vi.unstubAllEnvs());

const req = (key: string, method = "GET", query = "") =>
  new Request(`https://statoss.test/api/v1/pages/p1/alerts${query}`, {
    method,
    headers: { authorization: `Bearer ${key}` },
  });

const params = <T extends object>(p: T) => ({ params: Promise.resolve(p) });

describe("alerts in the API", () => {
  it("lists a page's open alerts, and its resolved ones on asking", async () => {
    const res = await list(req(keys.read), params({ pageId: "p1" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      alerts: [
        {
          id: alertId,
          number: 1,
          status: "triggered",
          severity: "critical",
          summary: "Database is down",
          url: expect.stringContaining(`/app/p1/alerts/${alertId}`),
        },
      ],
    });
    const resolved = await list(
      req(keys.read, "GET", "?status=resolved"),
      params({ pageId: "p1" }),
    );
    expect(await resolved.json()).toEqual({ alerts: [] });
    const bad = await list(
      req(keys.read, "GET", "?status=all"),
      params({ pageId: "p1" }),
    );
    expect(bad.status).toBe(400);
  });

  it("gives one alert with its details and timeline", async () => {
    const res = await one(req(keys.read), params({ pageId: "p1", alertId }));
    expect(await res.json()).toMatchObject({
      alert: {
        dedupKey: "db",
        via: "pagerduty",
        details: { fields: [["region", "eu"]] },
        timeline: [{ kind: "triggered", by: "Grafana (PagerDuty API)" }],
      },
    });
  });

  it("acknowledges and resolves with a write key, and says when it is past that", async () => {
    const ack = await act(
      req(keys.write, "POST"),
      params({ pageId: "p1", alertId, action: "acknowledge" }),
    );
    expect(ack.status).toBe(200);
    expect(await ack.json()).toMatchObject({
      alert: { status: "acknowledged", acknowledgedBy: "API key write" },
    });
    const again = await act(
      req(keys.write, "POST"),
      params({ pageId: "p1", alertId, action: "acknowledge" }),
    );
    expect(again.status).toBe(409);
    const done = await act(
      req(keys.write, "POST"),
      params({ pageId: "p1", alertId, action: "resolve" }),
    );
    expect(await done.json()).toMatchObject({ alert: { status: "resolved" } });
    const snoozeWithout = await act(
      req(keys.write, "POST"),
      params({ pageId: "p1", alertId, action: "snooze" }),
    );
    expect(snoozeWithout.status).toBe(400);
    const snoozeResolved = await act(
      new Request("https://statoss.test/api/v1/pages/p1/alerts", {
        method: "POST",
        headers: {
          authorization: `Bearer ${keys.write}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ minutes: 60 }),
      }),
      params({ pageId: "p1", alertId, action: "snooze" }),
    );
    expect(snoozeResolved.status).toBe(409);
    const unknown = await act(
      req(keys.write, "POST"),
      params({ pageId: "p1", alertId, action: "escalate" }),
    );
    expect(unknown.status).toBe(404);
  });

  it("refuses a read key's changes", async () => {
    const res = await act(
      req(keys.read, "POST"),
      params({ pageId: "p1", alertId, action: "resolve" }),
    );
    expect(res.status).toBe(403);
  });
});
