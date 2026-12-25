import { describe, expect, it } from "vitest";
import { incident, incidentMonitor, monitor } from "@/db/schema";
import { setState } from "./checks";
import {
  activeMaintenance,
  currentIncidents,
  incidentsBetween,
  inMaintenance,
  maintenanceUntil,
  openAutoIncident,
  pastIncidents,
  pastIncidentsStarted,
  resolveAutoIncident,
  resolveAutoIncidentsForDeletedMonitor,
  unnotifiedOutages,
} from "./incidents";
import { testDb } from "./test-db";

const HOUR = 60 * 60_000;

describe("maintenance windows", () => {
  it("covers the whole page without linked monitors, or only the linked ones", () => {
    const { db } = testDb();
    db.insert(monitor)
      .values({ id: "m2", pageId: "p1", name: "Two", url: "https://x" })
      .run();
    db.insert(incident)
      .values({
        id: "w1",
        pageId: "p1",
        kind: "maintenance",
        title: "All",
        status: "scheduled",
        startedAt: 1000,
        endsAt: 1000 + HOUR,
      })
      .run();
    const during = activeMaintenance(db, 2000);
    expect(inMaintenance(during, "p1", "m1")).toBe(true);
    expect(inMaintenance(during, "p1", "m2")).toBe(true);
    expect(inMaintenance(activeMaintenance(db, 500), "p1", "m1")).toBe(false);
    expect(inMaintenance(activeMaintenance(db, 1000 + HOUR), "p1", "m1")).toBe(
      false,
    );

    db.insert(incidentMonitor)
      .values({ incidentId: "w1", monitorId: "m2" })
      .run();
    const linked = activeMaintenance(db, 2000);
    expect(inMaintenance(linked, "p1", "m1")).toBe(false);
    expect(inMaintenance(linked, "p1", "m2")).toBe(true);
    expect(maintenanceUntil(linked, "p1", "m2")).toBe(1000 + HOUR);
    expect(maintenanceUntil(linked, "p1", "m1")).toBeNull();
  });

  it("ends early when resolved by hand", () => {
    const { db } = testDb();
    db.insert(incident)
      .values({
        id: "w1",
        pageId: "p1",
        kind: "maintenance",
        title: "All",
        status: "scheduled",
        startedAt: 1000,
        endsAt: 1000 + HOUR,
        resolvedAt: 1500,
      })
      .run();
    expect(activeMaintenance(db, 2000).size).toBe(0);
  });
});

describe("auto incidents", () => {
  it("opens once per outage and resolves when every linked monitor is up", () => {
    const { db, sqlite } = testDb();
    const opened = openAutoIncident(db, {
      pageId: "p1",
      monitorId: "m1",
      monitorName: "Main site",
      error: "timeout",
      now: 5000,
    });
    expect(opened?.incident).toMatchObject({
      auto: true,
      status: "investigating",
    });
    expect(opened?.update.body).toContain("Timed out");
    expect(
      openAutoIncident(db, {
        pageId: "p1",
        monitorId: "m1",
        monitorName: "Main site",
        error: null,
        now: 6000,
      }),
    ).toBeNull();
    setState(sqlite, {
      monitorId: "m1",
      status: "up",
      consecutiveFails: 0,
      consecutiveSlow: 0,
      since: 9000,
    });
    const resolved = resolveAutoIncident(db, sqlite, "m1", 9000);
    expect(resolved?.incident.resolvedAt).toBe(9000);
    expect(resolved?.update.status).toBe("resolved");
    expect(resolveAutoIncident(db, sqlite, "m1", 9500)).toBeNull();
  });

  it("lists unnotified outages only once they are old enough", () => {
    const { db } = testDb();
    openAutoIncident(db, {
      pageId: "p1",
      monitorId: "m1",
      monitorName: "Main site",
      error: null,
      now: 0,
    });
    expect(unnotifiedOutages(db, "m1", 5, 4 * 60_000)).toHaveLength(0);
    expect(unnotifiedOutages(db, "m1", 5, 5 * 60_000)).toHaveLength(1);
  });
});

describe("page views", () => {
  it("separates current from past, and lists upcoming maintenance", () => {
    const { db } = testDb();
    const now = 100 * HOUR;
    const rows = [
      { id: "open", kind: "incident", title: "Open", startedAt: now - HOUR },
      {
        id: "done",
        kind: "incident",
        title: "Done",
        startedAt: now - 5 * HOUR,
        resolvedAt: now - 4 * HOUR,
      },
      {
        id: "soon",
        kind: "maintenance",
        title: "Soon",
        startedAt: now + 2 * HOUR,
        endsAt: now + 3 * HOUR,
      },
      {
        id: "far",
        kind: "maintenance",
        title: "Far",
        startedAt: now + 300 * HOUR,
        endsAt: now + 301 * HOUR,
      },
      {
        id: "over",
        kind: "maintenance",
        title: "Over",
        startedAt: now - 3 * HOUR,
        endsAt: now - 2 * HOUR,
      },
    ] as const;
    for (const r of rows)
      db.insert(incident)
        .values({ status: "investigating", pageId: "p1", ...r })
        .run();
    expect(currentIncidents(db, "p1", now).map((v) => v.id)).toEqual([
      "open",
      "soon",
    ]);
    expect(
      pastIncidents(db, "p1", now - 30 * 24 * HOUR, now).map((v) => v.id),
    ).toEqual(["over", "done"]);
  });
});

describe("past incidents", () => {
  const DAY = 24 * HOUR;
  const now = 400 * DAY;

  function seed() {
    const { db } = testDb();
    const rows = [
      // Opened long ago, resolved an hour ago: recent news.
      {
        id: "long",
        startedAt: now - 40 * DAY,
        resolvedAt: now - HOUR,
      },
      { id: "old", startedAt: now - 50 * DAY, resolvedAt: now - 49 * DAY },
      { id: "open", startedAt: now - 2 * DAY },
    ];
    for (const r of rows)
      db.insert(incident)
        .values({
          pageId: "p1",
          kind: "incident",
          title: r.id,
          status: "investigating",
          ...r,
        })
        .run();
    for (let i = 0; i < 5; i++)
      db.insert(incident)
        .values({
          id: `flap${i}`,
          pageId: "p1",
          kind: "incident",
          title: "Flap",
          status: "resolved",
          startedAt: now - 10 * DAY + i * HOUR,
          resolvedAt: now - 10 * DAY + i * HOUR + 60_000,
        })
        .run();
    return db;
  }

  it("counts one by when it ended, not when it began", () => {
    const db = seed();
    expect(
      pastIncidents(db, "p1", now - 7 * DAY, now).map((v) => v.id),
    ).toEqual(["long"]);
    expect(
      pastIncidents(db, "p1", now - 30 * DAY, now).map((v) => v.id),
    ).toEqual(["flap4", "flap3", "flap2", "flap1", "flap0", "long"]);
  });

  it("reads a page of the history by start, bounded and capped", () => {
    const db = seed();
    const page = pastIncidentsStarted(db, "p1", now - 45 * DAY, now, now, 3);
    expect(page.map((v) => v.id)).toEqual(["flap4", "flap3", "flap2"]);
    expect(
      pastIncidentsStarted(
        db,
        "p1",
        now - 60 * DAY,
        now - 45 * DAY,
        now,
        10,
      ).map((v) => v.id),
    ).toEqual(["old"]);
  });
});

describe("incidents on the bars", () => {
  it("names each with its monitors, and leaves out an automatic one whose monitor is gone", () => {
    const { db } = testDb();
    const HOUR2 = 3_600_000;
    db.insert(incident)
      .values([
        {
          id: "auto",
          pageId: "p1",
          kind: "incident",
          title: "Old API down",
          status: "resolved",
          auto: true,
          startedAt: 5 * HOUR2,
          resolvedAt: 6 * HOUR2,
        },
        {
          id: "page",
          pageId: "p1",
          kind: "incident",
          title: "Everything",
          status: "investigating",
          startedAt: 7 * HOUR2,
        },
        {
          id: "named",
          pageId: "p1",
          kind: "incident",
          title: "Main site slow",
          status: "resolved",
          startedAt: 2 * HOUR2,
          resolvedAt: 3 * HOUR2,
        },
        {
          id: "before",
          pageId: "p1",
          kind: "incident",
          title: "Long ago",
          status: "resolved",
          startedAt: 0,
          resolvedAt: HOUR2,
        },
      ])
      .run();
    db.insert(incidentMonitor)
      .values({ incidentId: "named", monitorId: "m1", impact: "degraded" })
      .run();
    const found = incidentsBetween(db, "p1", 2 * HOUR2, 10 * HOUR2);
    expect(found.map((i) => [i.id, i.monitorIds, i.impacts])).toEqual([
      ["page", [], {}],
      ["named", ["m1"], { m1: "degraded" }],
    ]);
  });
});

describe("deleting a monitor", () => {
  it("resolves the auto incident that only it covered", () => {
    const { db } = testDb();
    db.insert(monitor)
      .values({ id: "m2", pageId: "p1", name: "Two", url: "https://x" })
      .run();
    const alone = openAutoIncident(db, {
      pageId: "p1",
      monitorId: "m1",
      monitorName: "One",
      error: "timeout",
      now: 1000,
    });
    const shared = openAutoIncident(db, {
      pageId: "p1",
      monitorId: "m2",
      monitorName: "Two",
      error: "timeout",
      now: 1000,
    });
    if (!alone || !shared) throw new Error("expected incidents");
    db.insert(incidentMonitor)
      .values({ incidentId: shared.incident.id, monitorId: "m1" })
      .run();
    expect(resolveAutoIncidentsForDeletedMonitor(db, "m1", 5000)).toBe(1);
    const rows = db.select().from(incident).all();
    expect(rows.find((r) => r.id === alone.incident.id)?.resolvedAt).toBe(5000);
    expect(
      rows.find((r) => r.id === shared.incident.id)?.resolvedAt,
    ).toBeNull();
  });
});
