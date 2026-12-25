import { beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import { triggerAlert } from "./alert-records";
import { testDb } from "./test-db";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const paging = vi.hoisted(() => ({ changes: [] as string[] }));
vi.mock("./alert-paging", async (original) => ({
  ...(await original<typeof import("./alert-paging")>()),
  alertChanged: async (_db: unknown, _a: unknown, change: string) => {
    paging.changes.push(change);
  },
}));

const { actionLinks, pushoverCallback } = await import("./alert-paging");
const { actByEmail, actView, acknowledgeFromPushover, readActToken } =
  await import("./alert-acts");

const T = Date.UTC(2026, 9, 5, 12);
const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
let alertId = "";

beforeEach(() => {
  const handle = testDb();
  globals.__statossDb = handle;
  paging.changes = [];
  alertId = triggerAlert(handle.db, {
    pageId: "p1",
    sourceId: null,
    scope: "s1",
    dedupKey: "k",
    summary: "Queue backed up",
    severity: "error",
    via: "pagerduty",
    by: "Grafana",
    now: T,
  }).alert.id;
});

const db = () => globals.__statossDb!.db;
const tokenOf = (url: string) => url.split("/").pop()!;

describe("the links in an alert email", () => {
  it("name the alert and the act, for a week", () => {
    const { acknowledge, resolve } = actionLinks(alertId, T);
    expect(readActToken(tokenOf(acknowledge), T)).toEqual({
      alertId,
      act: "acknowledge",
    });
    expect(readActToken(tokenOf(resolve), T)).toEqual({
      alertId,
      act: "resolve",
    });
    expect(readActToken(tokenOf(acknowledge), T + 8 * 86_400_000)).toBeNull();
    expect(readActToken(`${tokenOf(acknowledge)}x`, T)).toBeNull();
    // A Pushover callback's token is not an email link's.
    expect(readActToken(tokenOf(pushoverCallback(alertId, T)), T)).toBeNull();
  });

  it("show the alert, then acknowledge it once and resolve it once", () => {
    const { acknowledge, resolve } = actionLinks(alertId, T);
    expect(actView(db(), tokenOf(acknowledge), T)).toMatchObject({
      page: "Example",
      act: "acknowledge",
      alert: { summary: "Queue backed up" },
    });
    expect(
      actByEmail(db(), tokenOf(acknowledge), T + 1)?.changed,
    ).toMatchObject({
      status: "acknowledged",
      acknowledgedBy: "Email link",
    });
    expect(
      actByEmail(db(), tokenOf(acknowledge), T + 2)?.changed,
    ).toBeUndefined();
    expect(actByEmail(db(), tokenOf(resolve), T + 3)?.changed).toMatchObject({
      status: "resolved",
    });
    expect(paging.changes).toEqual(["acknowledged", "resolved"]);
  });
});

describe("Pushover's callback", () => {
  it("acknowledges the alert it was signed for, once", () => {
    const token = tokenOf(pushoverCallback(alertId, T));
    expect(
      acknowledgeFromPushover(db(), token, { acknowledged: "1" }, T + 1),
    ).toMatchObject({
      status: "acknowledged",
      acknowledgedBy: "Pushover",
    });
    expect(
      acknowledgeFromPushover(db(), token, { acknowledged: "1" }, T + 2),
    ).toBeUndefined();
  });

  it("ignores a forged token and a callback that is not an acknowledgement", () => {
    const token = tokenOf(pushoverCallback(alertId, T));
    expect(acknowledgeFromPushover(db(), `${token}x`, {}, T)).toBeUndefined();
    expect(
      acknowledgeFromPushover(db(), token, { acknowledged: "0" }, T),
    ).toBeUndefined();
  });
});
