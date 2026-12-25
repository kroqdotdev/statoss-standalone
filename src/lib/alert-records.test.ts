import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { alert, statusPage } from "@/db/schema";
import {
  acknowledgeAlert,
  addAlertNote,
  boundDetails,
  DETAILS_MAX,
  alertByNumber,
  alertTimeline,
  listAlerts,
  LOGGED_TRIGGERS,
  monitorAlert,
  MONITOR_SCOPE,
  openAlert,
  openCounts,
  pruneAlerts,
  resolveAlert,
  rewordAlert,
  triggerAlert,
  unacknowledgeAlert,
  type TriggerInput,
  unacknowledgedCount,
} from "./alert-records";
import { testDb } from "./test-db";

const T = Date.UTC(2026, 9, 5, 12);
const DAY = 24 * 60 * 60 * 1000;

function input(over: Partial<TriggerInput> = {}): TriggerInput {
  return {
    pageId: "p1",
    sourceId: null,
    scope: "s1",
    dedupKey: "db-down",
    summary: "Database is down",
    severity: "critical",
    affected: "db1.example.com",
    details: { details: { cpu: "98%" } },
    via: "pagerduty",
    by: "Grafana (PagerDuty API)",
    now: T,
    ...over,
  };
}

describe("an alert's life", () => {
  it("opens on the first trigger and counts later ones with the same key onto it", () => {
    const { db } = testDb();
    const first = triggerAlert(db, input());
    expect(first.created).toBe(true);
    expect(first.alert).toMatchObject({
      number: 1,
      status: "triggered",
      severity: "critical",
      summary: "Database is down",
      affected: "db1.example.com",
      count: 1,
      dedupKey: "db-down",
    });
    const again = triggerAlert(
      db,
      input({ now: T + 60_000, summary: "Database is down hard" }),
    );
    expect(again.created).toBe(false);
    expect(again.alert.id).toBe(first.alert.id);
    expect(again.alert.count).toBe(2);
    expect(again.alert.lastTriggeredAt).toBe(T + 60_000);
    // The first words stay; the new ones go on the timeline.
    expect(again.alert.summary).toBe("Database is down");
    expect(
      alertTimeline(db, first.alert.id).map((l) => [l.kind, l.body]),
    ).toEqual([
      ["triggered", null],
      ["retriggered", "Database is down hard"],
    ]);
  });

  it("keeps keys apart by scope, so two sources never share an alert", () => {
    const { db } = testDb();
    const a = triggerAlert(db, input({ scope: "s1" }));
    const b = triggerAlert(db, input({ scope: "s2" }));
    expect(b.created).toBe(true);
    expect(b.alert.id).not.toBe(a.alert.id);
    expect(b.alert.number).toBe(2);
  });

  it("opens a fresh alert for a key whose last alert was resolved", () => {
    const { db } = testDb();
    const first = triggerAlert(db, input());
    resolveAlert(db, first.alert.id, { by: "Grafana" }, T + 1);
    const next = triggerAlert(db, input({ now: T + 2 }));
    expect(next.created).toBe(true);
    expect(next.alert.id).not.toBe(first.alert.id);
    expect(next.alert.number).toBe(2);
  });

  it("makes up a key when the sender gave none, so the alert stands alone", () => {
    const { db } = testDb();
    const a = triggerAlert(db, input({ dedupKey: null }));
    const b = triggerAlert(db, input({ dedupKey: null }));
    expect(a.alert.dedupKey).toBe(a.alert.id);
    expect(b.created).toBe(true);
  });

  it("numbers alerts per page", () => {
    const { db } = testDb();
    db.insert(statusPage)
      .values({ id: "p2", userId: "u1", name: "Other", slug: "other" })
      .run();
    triggerAlert(db, input({ dedupKey: "a" }));
    triggerAlert(db, input({ dedupKey: "b" }));
    const other = triggerAlert(db, input({ pageId: "p2", dedupKey: "c" }));
    expect(other.alert.number).toBe(1);
    expect(alertByNumber(db, "p1", 2)?.dedupKey).toBe("b");
  });

  it("stops noting each trigger on the timeline past a hundred, and keeps counting", () => {
    const { db } = testDb();
    const { alert: a } = triggerAlert(db, input());
    for (let i = 1; i <= LOGGED_TRIGGERS + 5; i++)
      triggerAlert(db, input({ now: T + i }));
    expect(openAlert(db, "s1", "db-down")?.count).toBe(LOGGED_TRIGGERS + 6);
    expect(alertTimeline(db, a.id)).toHaveLength(LOGGED_TRIGGERS);
  });

  it("acknowledges only a triggered alert, unacknowledges only an acknowledged one", () => {
    const { db } = testDb();
    const { alert: a } = triggerAlert(db, input());
    const acked = acknowledgeAlert(
      db,
      a.id,
      { by: "Ana in the dashboard", userId: "u1" },
      T + 10,
    );
    expect(acked).toMatchObject({
      status: "acknowledged",
      acknowledgedAt: T + 10,
      acknowledgedBy: "Ana in the dashboard",
    });
    expect(acknowledgeAlert(db, a.id, { by: "again" }, T + 11)).toBeUndefined();
    const back = unacknowledgeAlert(db, a.id, { by: "Ana" }, T + 20);
    expect(back).toMatchObject({
      status: "triggered",
      acknowledgedAt: null,
      // The repeats start over from here.
      notifiedAt: T + 20,
    });
    expect(unacknowledgeAlert(db, a.id, { by: "Ana" }, T + 21)).toBeUndefined();
  });

  it("resolves an open alert once, with a note", () => {
    const { db } = testDb();
    const { alert: a } = triggerAlert(db, input());
    acknowledgeAlert(db, a.id, { by: "Ana" }, T + 10);
    const done = resolveAlert(db, a.id, { by: "Grafana" }, T + 20, "Back up");
    expect(done).toMatchObject({
      status: "resolved",
      resolvedAt: T + 20,
      resolvedBy: "Grafana",
    });
    expect(resolveAlert(db, a.id, { by: "Grafana" }, T + 30)).toBeUndefined();
    expect(alertTimeline(db, a.id).map((l) => [l.kind, l.body])).toEqual([
      ["triggered", null],
      ["acknowledged", null],
      ["resolved", "Back up"],
    ]);
  });

  it("takes notes and new words", () => {
    const { db } = testDb();
    const { alert: a } = triggerAlert(db, input());
    expect(addAlertNote(db, a.id, "  ", { by: "Ana" }, T)).toBe(false);
    expect(addAlertNote(db, a.id, "Looking", { by: "Ana" }, T + 1)).toBe(true);
    rewordAlert(
      db,
      a.id,
      { summary: "DB is slow, not down" },
      { by: "Zabbix" },
      T + 2,
    );
    rewordAlert(
      db,
      a.id,
      { description: "Replica lag" },
      { by: "Zabbix" },
      T + 3,
    );
    const row = openAlert(db, "s1", "db-down");
    expect(row?.summary).toBe("DB is slow, not down");
    expect(JSON.parse(row?.details ?? "{}")).toEqual({
      details: { cpu: "98%" },
      description: "Replica lag",
    });
  });
});

describe("the lists", () => {
  it("puts triggered before acknowledged, newest first, and keeps resolved apart", () => {
    const { db } = testDb();
    const a = triggerAlert(db, input({ dedupKey: "a", now: T })).alert;
    const b = triggerAlert(db, input({ dedupKey: "b", now: T + 1 })).alert;
    const c = triggerAlert(db, input({ dedupKey: "c", now: T + 2 })).alert;
    const d = triggerAlert(db, input({ dedupKey: "d", now: T + 3 })).alert;
    acknowledgeAlert(db, c.id, { by: "Ana" }, T + 5);
    resolveAlert(db, d.id, { by: "Ana" }, T + 6);
    expect(listAlerts(db, ["p1"], "open").map((r) => r.dedupKey)).toEqual([
      "b",
      "a",
      "c",
    ]);
    expect(listAlerts(db, ["p1"], "resolved").map((r) => r.id)).toEqual([d.id]);
    expect(openCounts(db, ["p1"]).get("p1")).toEqual({
      triggered: 2,
      acknowledged: 1,
    });
    expect(listAlerts(db, [], "open")).toEqual([]);
    void a;
    void b;
  });

  it("counts the unacknowledged ones the way the sidebar does, leaving out held and grouped alerts", () => {
    const { db } = testDb();
    const [a, b, c, d, e] = ["a", "b", "c", "d", "e"].map(
      (k, i) => triggerAlert(db, input({ dedupKey: k, now: T + i })).alert,
    );
    expect(unacknowledgedCount(db, ["p1"])).toBe(5);
    db.update(alert)
      .set({ heldByMaintenance: "w1" })
      .where(eq(alert.id, a.id))
      .run();
    db.update(alert).set({ groupedInto: b.id }).where(eq(alert.id, c.id)).run();
    acknowledgeAlert(db, d.id, { by: "Ana" }, T + 10);
    resolveAlert(db, e.id, { by: "Ana" }, T + 11);
    expect(unacknowledgedCount(db, ["p1"])).toBe(1);
    expect(unacknowledgedCount(db, [])).toBe(0);
    // The tab on the open-alerts page counts the held one too.
    expect(openCounts(db, ["p1"]).get("p1")?.triggered).toBe(2);
  });

  it("drops resolved alerts once the server keeps them no longer, and keeps open ones", () => {
    const { db } = testDb();
    const old = triggerAlert(db, input({ dedupKey: "old", now: T })).alert;
    resolveAlert(db, old.id, { by: "x" }, T);
    triggerAlert(db, input({ dedupKey: "open", now: T }));
    const kept = () =>
      db
        .select()
        .from(alert)
        .all()
        .map((r) => r.dedupKey);
    pruneAlerts(db, T + 100 * DAY);
    expect(kept()).toEqual(["old", "open"]);
    vi.stubEnv("RECORD_DAYS", "99");
    pruneAlerts(db, T + 100 * DAY);
    vi.unstubAllEnvs();
    expect(kept()).toEqual(["open"]);
  });
});

describe("a monitor's alert", () => {
  it("is found by the monitor, acknowledged or not", () => {
    const { db } = testDb();
    const { alert: a } = triggerAlert(
      db,
      input({
        scope: MONITOR_SCOPE,
        dedupKey: "m1",
        monitorId: "m1",
        via: "monitor",
      }),
    );
    expect(monitorAlert(db, "m1")?.status).toBe("triggered");
    acknowledgeAlert(db, a.id, { by: "Ana" }, T + 1);
    expect(monitorAlert(db, "m1")?.status).toBe("acknowledged");
  });
});

describe("new words for an alert", () => {
  it("are noted only when they differ, since Alertmanager sends them with every notification", () => {
    const { db } = testDb();
    const { alert: a } = triggerAlert(db, input());
    rewordAlert(db, a.id, { summary: "Database is down" }, { by: "AM" }, T + 1);
    rewordAlert(db, a.id, { description: "Same" }, { by: "AM" }, T + 2);
    rewordAlert(db, a.id, { description: "Same" }, { by: "AM" }, T + 3);
    expect(alertTimeline(db, a.id).map((l) => l.body)).toEqual([
      null,
      "Description changed.",
    ]);
  });
});

describe("a sender's details", () => {
  it("are kept whole up to 16 KB, and past that cut to what fits, saying so", () => {
    expect(boundDetails({ details: { a: "b" } })).toBe('{"details":{"a":"b"}}');
    expect(boundDetails({})).toBeNull();
    const big: Record<string, string> = {};
    for (let i = 0; i < 200; i++) big[`field${i}`] = "x".repeat(400);
    const stored = boundDetails({
      description: "d".repeat(20_000),
      details: big,
      images: Array.from({ length: 50 }, () => ({
        src: "https://x/" + "y".repeat(500),
      })),
    })!;
    expect(stored.length).toBeLessThanOrEqual(DETAILS_MAX);
    const parsed = JSON.parse(stored) as Record<string, unknown>;
    expect(parsed.cut).toMatch(/over 16 KB/);
    expect(String(parsed.description)).toHaveLength(4000);
    expect(Object.keys(parsed.details as object).length).toBeGreaterThan(10);
    expect(parsed.images).toBeUndefined();
  });
});
