import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import { alertPage, member, user } from "@/db/schema";
import {
  acknowledgeAlert,
  resolveAlert,
  snoozeAlert,
  triggerAlert,
} from "./alert-records";
import {
  hourKind,
  median,
  personLoad,
  personZone,
  setPersonZone,
  sourceLoad,
} from "./on-call-load";
import { createSource } from "./on-call";
import { addLayer, createSchedule } from "./schedules";
import { ensureOwnTeam } from "./teams";
import { testDb } from "./test-db";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };

// Tuesday 6 Oct 2026, 12:00 UTC: 14:00 in Copenhagen.
const T = Date.UTC(2026, 9, 6, 12);
const MIN = 60_000;
const HOUR = 60 * MIN;
const CPH = "Europe/Copenhagen";

let sourceId = "";

beforeEach(() => {
  const handle = testDb();
  globals.__statossDb = handle;
  handle.db
    .insert(user)
    .values({ id: "ana", name: "Ana", email: "ana@example.com" })
    .run();
  ensureOwnTeam(handle.db, { id: "u1", name: "Owner" });
  handle.db
    .insert(member)
    .values({
      id: "m-ana",
      organizationId: "u1",
      userId: "ana",
      role: "member",
      createdAt: new Date(T),
    })
    .run();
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

afterEach(() => vi.unstubAllEnvs());

function db() {
  return globals.__statossDb!.db;
}

function open(at: number) {
  return triggerAlert(db(), {
    pageId: "p1",
    sourceId,
    scope: sourceId,
    dedupKey: null,
    summary: "Disk full",
    severity: "critical",
    via: "pagerduty",
    by: "Grafana",
    now: at,
  }).alert;
}

function paged(alertId: string, userId: string, at: number, sent = true) {
  db()
    .insert(alertPage)
    .values({
      alertId,
      userId,
      method: "account",
      level: 0,
      dueAt: at,
      doneAt: at,
      sentAt: sent ? at : null,
    })
    .run();
}

describe("hours", () => {
  it("are working on weekdays from 9 to 6, sleeping from 11 to 7", () => {
    expect(hourKind(T, CPH)).toBe("working");
    expect(hourKind(Date.UTC(2026, 9, 6, 19), CPH)).toBe("evening");
    expect(hourKind(Date.UTC(2026, 9, 6, 22), CPH)).toBe("sleeping");
    expect(hourKind(Date.UTC(2026, 9, 7, 4), CPH)).toBe("sleeping");
    // Saturday afternoon.
    expect(hourKind(Date.UTC(2026, 9, 10, 12), CPH)).toBe("evening");
  });

  it("are read in the person's own zone, else the team's", () => {
    expect(personZone(db(), "ana", "UTC")).toBe("UTC");
    expect(setPersonZone(db(), "ana", "Asia/Tokyo")).toBeNull();
    expect(personZone(db(), "ana", "UTC")).toBe("Asia/Tokyo");
    expect(setPersonZone(db(), "ana", "Mars/Base")).toBe("Pick a time zone.");
    expect(setPersonZone(db(), "ana", "")).toBeNull();
    expect(personZone(db(), "ana", "UTC")).toBe("UTC");
  });
});

describe("people", () => {
  it("count each alert that paged them once, by when it first did", () => {
    setPersonZone(db(), "ana", CPH);
    const day = open(T - HOUR);
    paged(day.id, "ana", T);
    // A second way, and a later level, for the same alert.
    paged(day.id, "ana", T + MIN);
    const night = open(Date.UTC(2026, 9, 5, 1));
    paged(night.id, "ana", Date.UTC(2026, 9, 5, 1));
    // Dropped before it went: not a page.
    paged(open(T).id, "ana", T, false);
    const load = personLoad(db(), "u1", T - 7 * 24 * HOUR, T + HOUR);
    expect(load.find((p) => p.userId === "ana")).toMatchObject({
      zone: CPH,
      pages: { working: 1, evening: 0, sleeping: 1 },
    });
  });

  it("add up their hours on call", () => {
    const r = createSchedule(db(), "u1", { name: "Primary", timeZone: CPH }, T);
    if ("error" in r) throw new Error(r.error);
    addLayer(db(), r.schedule, {
      name: "Daily",
      unit: "day",
      length: 1,
      startsAt: T - 10 * HOUR,
      endsAt: null,
      members: ["ana"],
      restriction: null,
    });
    const load = personLoad(db(), "u1", T - 24 * HOUR, T);
    expect(load.find((p) => p.userId === "ana")?.onCallHours).toBeCloseTo(10);
  });
});

describe("sources", () => {
  it("give alerts, the share acknowledged, and middle times", () => {
    const a = open(T);
    acknowledgeAlert(db(), a.id, { by: "Ana" }, T + 2 * MIN);
    resolveAlert(db(), a.id, { by: "Ana" }, T + 30 * MIN);
    const b = open(T + HOUR);
    snoozeAlert(db(), b.id, 60, { by: "Ana" }, T + HOUR + 4 * MIN);
    open(T + 2 * HOUR);
    const [row] = sourceLoad(db(), "u1", T - HOUR, T + 3 * HOUR);
    expect(row).toMatchObject({
      key: sourceId,
      name: "Grafana",
      page: "Example",
      alerts: 3,
      acknowledged: 2,
      ackMedianMs: 3 * MIN,
      resolveMedianMs: 30 * MIN,
    });
  });

  it("take the middle of an even count as the mean of the two", () => {
    expect(median([1, 3, 2, 10])).toBe(2.5);
    expect(median([])).toBeNull();
  });
});
