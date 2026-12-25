import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { incident, incidentUpdate, statusPage } from "@/db/schema";
import { addDestination, setPageTicks } from "./alert-destinations";
import {
  dueNudges,
  MAX_NUDGES,
  nudgeStillTrue,
  QUIET_MS,
  quietIncidents,
} from "./incident-nudge";
import { testDb } from "./test-db";

const T = Date.UTC(2026, 8, 27, 12);
const MIN = 60_000;

function open(db: ReturnType<typeof testDb>["db"], lastUpdateAt: number) {
  db.insert(incident)
    .values({
      id: "i1",
      pageId: "p1",
      kind: "incident",
      title: "Payments failing",
      status: "investigating",
      startedAt: lastUpdateAt - 10 * MIN,
    })
    .run();
  db.insert(incidentUpdate)
    .values({
      id: "u1",
      incidentId: "i1",
      status: "investigating",
      body: "Looking.",
      createdAt: lastUpdateAt,
    })
    .run();
}

describe("the nudge on a quiet incident", () => {
  it("comes an hour after the last update, then each hour it stays quiet", () => {
    const { db } = testDb();
    open(db, T);
    expect(dueNudges(db, T + QUIET_MS - MIN)).toEqual([]);
    const [first] = dueNudges(db, T + QUIET_MS);
    expect(first).toMatchObject({
      pageId: "p1",
      destinations: [{ kind: "email", to: "owner@example.com" }],
      event: {
        kind: "quiet-incident",
        monitor: "Payments failing",
        downSince: T,
        dashboardUrl: expect.stringMatching(/\/app\/p1\/incidents\/i1$/),
      },
    });
    expect(dueNudges(db, T + QUIET_MS + 30 * MIN)).toEqual([]);
    expect(dueNudges(db, T + 2 * QUIET_MS)).toHaveLength(1);
  });

  it("waits again after a new update, and stops when resolved", () => {
    const { db } = testDb();
    open(db, T);
    db.insert(incidentUpdate)
      .values({
        id: "u2",
        incidentId: "i1",
        status: "identified",
        body: "Found it.",
        createdAt: T + 50 * MIN,
      })
      .run();
    expect(quietIncidents(db, T + QUIET_MS)).toEqual([]);
    expect(quietIncidents(db, T + 50 * MIN + QUIET_MS)).toHaveLength(1);
    db.update(incident)
      .set({ resolvedAt: T + 2 * QUIET_MS, status: "resolved" })
      .run();
    expect(quietIncidents(db, T + 3 * QUIET_MS)).toEqual([]);
  });

  it("skips pagers, and pages with alerts off", () => {
    const { db } = testDb();
    open(db, T);
    const pager = addDestination(
      db,
      "u1",
      { kind: "pagerduty", target: "pd-1" },
      T,
    ).row;
    setPageTicks(db, "u1", "p1", [pager.id]);
    db.update(statusPage)
      .set({ alertOwnerEmail: false })
      .where(eq(statusPage.id, "p1"))
      .run();
    // Only a pager is left, so nothing goes, but the hour is still counted.
    expect(dueNudges(db, T + QUIET_MS)).toEqual([]);
    db.update(statusPage)
      .set({ alertOwnerEmail: true, alertsEnabled: false })
      .where(eq(statusPage.id, "p1"))
      .run();
    expect(dueNudges(db, T + 2 * QUIET_MS)).toEqual([]);
    expect(db.select().from(incident).get()?.nudgedAt).toBe(T + 2 * QUIET_MS);
  });
});

describe("where a nudge goes", () => {
  it("goes to the chats and phones a person reads, not to pagers or webhooks", () => {
    const { db } = testDb();
    open(db, T);
    const ticks = (
      [
        ["pagerduty", "pd-1", null],
        ["opsgenie", "og-1", null],
        ["webhook", "https://example.com/hook", null],
        [
          "teams",
          "https://prod-1.westeurope.logic.azure.com/workflows/1",
          null,
        ],
        [
          "telegram",
          "-1001234567890",
          "110201543:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw",
        ],
        [
          "pushover",
          "uQiRzpo4DXghDmr9QzzfQu27cmVRsG",
          "azGDORePK8gMaC0QOYAMyEEuzJnyUi",
        ],
        ["ntfy", "https://ntfy.sh/acme", null],
      ] as const
    ).map(
      ([kind, target, secret], i) =>
        addDestination(db, "u1", { kind, target, secret }, T + i).row.id,
    );
    setPageTicks(db, "u1", "p1", ticks);
    const [nudge] = dueNudges(db, T + QUIET_MS);
    expect(nudge.destinations.map((d) => d.kind)).toEqual([
      "email",
      "teams",
      "telegram",
      "pushover",
      "ntfy",
    ]);
  });
});

describe("which incidents are nudged", () => {
  it("leaves out automatic incidents, and stops after a day of nudges", () => {
    const { db } = testDb();
    open(db, T);
    db.update(incident).set({ auto: true }).run();
    expect(quietIncidents(db, T + QUIET_MS)).toEqual([]);
    db.update(incident).set({ auto: false }).run();
    for (let n = 1; n <= MAX_NUDGES + 2; n++) dueNudges(db, T + n * QUIET_MS);
    expect(db.select().from(incident).get()?.nudges).toBe(MAX_NUDGES);
  });

  it("drops a queued nudge once an update is posted or the incident resolved", () => {
    const { db } = testDb();
    open(db, T);
    expect(nudgeStillTrue(db, "i1", T)).toBe(true);
    db.insert(incidentUpdate)
      .values({
        id: "u2",
        incidentId: "i1",
        status: "identified",
        body: "Found it.",
        createdAt: T + 70 * MIN,
      })
      .run();
    expect(nudgeStillTrue(db, "i1", T)).toBe(false);
    expect(nudgeStillTrue(db, "i1", T + 70 * MIN)).toBe(true);
    db.update(incident)
      .set({ resolvedAt: T + 80 * MIN })
      .run();
    expect(nudgeStillTrue(db, "i1", T + 70 * MIN)).toBe(false);
  });
});
