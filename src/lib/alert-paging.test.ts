import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import { alert, delivery } from "@/db/schema";
import { addDestination, setPageTicks } from "./alert-destinations";
import {
  acknowledgeAlert,
  alertById,
  resolveAlert,
  triggerAlert,
  type TriggerInput,
} from "./alert-records";
import {
  alertDestinations,
  alertEventStillTrue,
  alertChanged,
  announce,
  EMAIL_REPEAT_MS,
  repeatAlerts,
  sourceAlertEvent,
  alertContext,
  type PagingDeps,
} from "./alert-paging";
import type { AlertDestination, AlertEvent } from "./alerts";
import { createSource, setSourceRouting } from "./on-call";
import { ensureOwnTeam } from "./teams";
import { testDb } from "./test-db";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };

const T = Date.UTC(2026, 9, 5, 12);
const MIN = 60_000;

let sourceId = "";

beforeEach(() => {
  const handle = testDb();
  globals.__statossDb = handle;
  const made = createSource(
    handle.db,
    { id: "p1", userId: "u1" },
    { name: "Grafana" },
    T,
    3,
  );
  if ("error" in made) throw new Error(made.error);
  sourceId = made.source.id;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function db() {
  return globals.__statossDb!.db;
}

function open(over: Partial<TriggerInput> = {}) {
  return triggerAlert(db(), {
    pageId: "p1",
    sourceId,
    scope: sourceId,
    dedupKey: "db",
    summary: "Database is down",
    severity: "critical",
    affected: "db1",
    details: { description: "Primary unreachable", details: { region: "eu" } },
    via: "pagerduty",
    by: "Grafana (PagerDuty API)",
    now: T,
    ...over,
  }).alert;
}

function fakeDeps() {
  const sent: Array<{ to: AlertDestination[]; event: AlertEvent }> = [];
  const fetchFn = vi
    .fn()
    .mockResolvedValue(new Response("{}", { status: 200 }));
  const deps: PagingDeps = {
    send: async (to, event) => {
      sent.push({ to, event });
      return to.map((d) => ({
        destinationId: d.id,
        channel: d.kind,
        ok: true,
      }));
    },
    fetch: fetchFn as unknown as typeof fetch,
  };
  return { deps, sent, fetchFn };
}

function pushover(emergency = true) {
  return addDestination(
    db(),
    "u1",
    {
      kind: "pushover",
      target: "u".repeat(30),
      secret: "a".repeat(30),
      emergency,
    },
    T,
  ).row;
}

describe("where an alert goes", () => {
  it("follows its page's alerts by default", () => {
    const p = pushover();
    setPageTicks(db(), "u1", "p1", [p.id]);
    const a = open();
    expect(alertDestinations(db(), a)?.map((d) => d.kind)).toEqual([
      "email",
      "pushover",
    ]);
  });

  it("goes to the source's own picks when it has them, people included", () => {
    const p = pushover();
    const slack = addDestination(
      db(),
      "u1",
      { kind: "slack", target: "https://hooks.slack.com/x" },
      T,
    ).row;
    setPageTicks(db(), "u1", "p1", [slack.id]);
    ensureOwnTeam(db(), { id: "u1", name: "Owner" });
    setSourceRouting(db(), { id: sourceId }, "u1", {
      ownRouting: true,
      repeatMinutes: 5,
      destinationIds: [p.id, "not-ours"],
      memberIds: ["u1"],
    });
    const a = open();
    expect(alertDestinations(db(), a)).toMatchObject([
      { kind: "pushover", emergency: true },
      { kind: "email", to: "owner@example.com" },
    ]);
  });

  it("goes nowhere while the page has alerts off and the source follows it", () => {
    db().run("UPDATE status_page SET alerts_enabled = 0");
    expect(alertDestinations(db(), open())).toBeNull();
  });
});

describe("the message", () => {
  it("names the alert, its source and its details, with links to act on it", () => {
    const a = open();
    const event = sourceAlertEvent(
      a,
      alertContext(db(), a)!,
      "alert-triggered",
      T,
    );
    expect(event).toMatchObject({
      kind: "alert-triggered",
      page: "Example",
      alertId: a.id,
      alert: {
        number: 1,
        severity: "critical",
        summary: "Database is down",
        source: "Grafana",
        affected: "db1",
        detail: ["Primary unreachable", "region: eu"],
      },
      dashboardUrl: expect.stringMatching(
        new RegExp(`/app/p1/alerts/${a.id}$`),
      ),
    });
    expect(event.actions?.acknowledge).toMatch(/\/alerts\/act\//);
    expect(event.pushoverCallback).toMatch(/\/api\/alerts\/pushover\//);
    const resolved = sourceAlertEvent(
      a,
      alertContext(db(), a)!,
      "alert-resolved",
      T,
    );
    expect(resolved.actions).toBeUndefined();
  });
});

describe("paging", () => {
  it("sends a new alert, records each delivery and notes when it went", async () => {
    const { deps, sent } = fakeDeps();
    const a = open();
    await alertChanged(db(), a, "created", T, deps);
    expect(sent.map((s) => [s.event.kind, s.to.map((d) => d.kind)])).toEqual([
      ["alert-triggered", ["email"]],
    ]);
    expect(db().select().from(delivery).all()).toMatchObject([
      {
        pageId: "p1",
        event: "alert-triggered",
        status: "sent",
        subject: "Example: Database is down",
      },
    ]);
    expect(alertById(db(), a.id)).toMatchObject({
      notifiedAt: T,
      emailedAt: T,
    });
  });

  it("says when it was resolved", async () => {
    const { deps, sent } = fakeDeps();
    const a = open();
    const done = resolveAlert(db(), a.id, { by: "Grafana" }, T + MIN)!;
    await alertChanged(db(), done, "resolved", T + MIN, deps);
    expect(sent[0].event).toMatchObject({
      kind: "alert-resolved",
      alert: { resolvedBy: "Grafana" },
    });
  });

  it("stops Pushover's emergency repeats once acknowledged", async () => {
    const { deps, sent, fetchFn } = fakeDeps();
    setPageTicks(db(), "u1", "p1", [pushover().id, pushover(false).id]);
    const a = open();
    const acked = acknowledgeAlert(db(), a.id, { by: "Ana" }, T + MIN)!;
    await alertChanged(db(), acked, "acknowledged", T + MIN, deps);
    expect(sent).toEqual([]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(String(fetchFn.mock.calls[0][0])).toContain(
      `/1/receipts/cancel_by_tag/statoss-alert-${a.id}.json`,
    );
  });

  it("does nothing for a monitor's new alert, which the scheduler sends", async () => {
    const { deps, sent } = fakeDeps();
    const a = open({
      sourceId: null,
      scope: "monitor",
      dedupKey: "m1",
      monitorId: "m1",
      via: "monitor",
    });
    await announce(db(), a, "alert-triggered", T, deps);
    expect(sent).toEqual([]);
  });
});

describe("the repeats", () => {
  it("send again every five minutes until acknowledged, email at most every half hour", async () => {
    const { deps, sent } = fakeDeps();
    const a = open();
    await alertChanged(db(), a, "created", T, deps);
    sent.length = 0;
    expect(await repeatAlerts(db(), T + 5 * MIN - 1, deps)).toBe(0);
    await repeatAlerts(db(), T + 5 * MIN, deps);
    // The email went five minutes ago: this one goes to the other channels only.
    expect(sent).toHaveLength(0);
    expect(alertById(db(), a.id)).toMatchObject({
      repeats: 1,
      notifiedAt: T + 5 * MIN,
    });
    for (let m = 10; m <= 30; m += 5)
      await repeatAlerts(db(), T + m * MIN, deps);
    expect(sent.map((s) => [s.event.kind, s.to.map((d) => d.kind)])).toEqual([
      ["alert-repeat", ["email"]],
    ]);
    expect(alertById(db(), a.id)).toMatchObject({
      emailedAt: T + EMAIL_REPEAT_MS,
      emailRepeats: 1,
      repeats: 6,
    });
    acknowledgeAlert(db(), a.id, { by: "Ana" }, T + 31 * MIN);
    expect(await repeatAlerts(db(), T + 60 * MIN, deps)).toBe(0);
  });

  it("follow the source's rhythm, and none at 0", async () => {
    const { deps } = fakeDeps();
    setSourceRouting(db(), { id: sourceId }, "u1", {
      ownRouting: false,
      repeatMinutes: 0,
      destinationIds: [],
      memberIds: [],
    });
    const a = open();
    await alertChanged(db(), a, "created", T, deps);
    expect(await repeatAlerts(db(), T + 24 * 60 * MIN, deps)).toBe(0);
  });
});

describe("a queued message", () => {
  it("holds while the alert is as it said", () => {
    const a = open();
    const event = (kind: AlertEvent["kind"]) =>
      ({
        kind,
        alertId: a.id,
        page: "",
        monitor: "",
        url: "",
        pageUrl: "",
        now: T,
      }) as AlertEvent;
    expect(alertEventStillTrue(db(), event("alert-triggered"))).toBe(true);
    acknowledgeAlert(db(), a.id, { by: "Ana" }, T);
    expect(alertEventStillTrue(db(), event("alert-repeat"))).toBe(false);
    expect(alertEventStillTrue(db(), event("still-down"))).toBe(false);
    resolveAlert(db(), a.id, { by: "Ana" }, T);
    expect(alertEventStillTrue(db(), event("alert-resolved"))).toBe(true);
    db().delete(alert).where(eq(alert.id, a.id)).run();
    expect(alertEventStillTrue(db(), event("alert-triggered"))).toBe(false);
  });
});

describe("the repeats, run against each other", () => {
  it("skip an alert acknowledged while another one's send was under way", async () => {
    const first = open({ dedupKey: "a" });
    const second = open({ dedupKey: "b" });
    for (const a of [first, second])
      db()
        .update(alert)
        .set({ notifiedAt: T, emailedAt: T })
        .where(eq(alert.id, a.id))
        .run();
    const sent: string[] = [];
    const deps: PagingDeps = {
      send: async (to, event) => {
        sent.push(event.alertId ?? "");
        // While the first goes out, someone acknowledges the second.
        if (event.alertId === first.id)
          acknowledgeAlert(db(), second.id, { by: "Ana" }, T + 5 * MIN);
        return to.map((d) => ({
          destinationId: d.id,
          channel: d.kind,
          ok: true,
        }));
      },
      fetch: vi.fn() as unknown as typeof fetch,
    };
    setPageTicks(db(), "u1", "p1", [pushover().id]);
    await repeatAlerts(db(), T + 5 * MIN, deps);
    expect(sent).toEqual([first.id]);
  });

  it("run one at a time, so a slow run is not overtaken by the next tick's", async () => {
    const a = open();
    db()
      .update(alert)
      .set({ notifiedAt: T, emailedAt: T })
      .where(eq(alert.id, a.id))
      .run();
    setPageTicks(db(), "u1", "p1", [pushover().id]);
    let release: () => void = () => undefined;
    const sent: string[] = [];
    const deps: PagingDeps = {
      send: (to, event) => {
        sent.push(event.alertId ?? "");
        return new Promise((resolve) => {
          release = () =>
            resolve(
              to.map((d) => ({
                destinationId: d.id,
                channel: d.kind,
                ok: true,
              })),
            );
        });
      },
      fetch: vi.fn() as unknown as typeof fetch,
    };
    const slow = repeatAlerts(db(), T + 5 * MIN, deps);
    expect(await repeatAlerts(db(), T + 6 * MIN, deps)).toBe(0);
    release();
    await slow;
    expect(sent).toEqual([a.id]);
  });
});
