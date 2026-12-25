import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import { incident, statusPage, subscriber } from "@/db/schema";
import { triggerAlert } from "./alert-records";
import {
  alertIncidents,
  incidentAlerts,
  linkAlert,
  openIncidentFromAlert,
} from "./incident-alerts";
import {
  openIncident,
  postIncidentUpdate,
  publishIncident,
} from "./incident-ops";
import {
  allIncidents,
  currentIncidents,
  incidentsBetween,
  incidentView,
  pastIncidents,
  pastIncidentsStarted,
} from "./incidents";
import { quietIncidents } from "./incident-nudge";
import { buildMonthlyReport } from "./reports";
import { testDb } from "./test-db";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const mailed = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock("./subscribers", async (original) => ({
  ...(await original<typeof import("./subscribers")>()),
  mailSubscribers: async (_page: unknown, message: { subject: string }) => {
    mailed.calls.push(message.subject);
  },
}));

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
const T = Date.UTC(2026, 9, 5, 12);
const HOUR = 60 * 60_000;

beforeEach(() => {
  globals.__statossDb = testDb();
  mailed.calls = [];
  db()
    .insert(subscriber)
    .values({
      id: "s1",
      pageId: "p1",
      email: "reader@example.com",
      token: "t",
      confirmedAt: T - HOUR,
    })
    .run();
});

afterEach(() => vi.unstubAllEnvs());

const db = () => globals.__statossDb!.db;
const page = () =>
  db().select().from(statusPage).where(eq(statusPage.id, "p1")).get()!;

function open(
  internal: boolean,
  over: Partial<Parameters<typeof openIncident>[2]> = {},
) {
  const made = openIncident(
    db(),
    page(),
    {
      title: internal ? "Queue backed up" : "API down",
      status: "investigating",
      impact: "major",
      message: "Looking.",
      monitorIds: ["m1"],
      internal,
      ...over,
    },
    T,
  );
  if ("error" in made) throw new Error(made.error);
  return made.incident;
}

describe("an internal incident", () => {
  it("is mailed to nobody, whatever it is told", () => {
    const row = open(true);
    expect(row.internal).toBe(true);
    expect(row.notifiedAt).toBeNull();
    postIncidentUpdate(
      db(),
      page(),
      row,
      { message: "Still looking.", notify: true },
      T + 60_000,
    );
    expect(mailed.calls).toEqual([]);
    open(false);
    expect(mailed.calls).toHaveLength(1);
  });

  it("is left out of everything public and kept in the dashboard", () => {
    const internal = open(true);
    const shown = open(false);
    expect(currentIncidents(db(), "p1", T + 1).map((v) => v.id)).toEqual([
      shown.id,
    ]);
    expect(
      currentIncidents(db(), "p1", T + 1, undefined, true)
        .map((v) => v.id)
        .sort(),
    ).toEqual([internal.id, shown.id].sort());
    expect(
      incidentsBetween(db(), "p1", T - HOUR, T + HOUR).map((i) => i.id),
    ).toEqual([shown.id]);
    expect(incidentView(db(), internal.id, "p1", true)).toBeUndefined();
    expect(incidentView(db(), internal.id, "p1")).toMatchObject({
      internal: true,
    });
    expect(
      allIncidents(db(), "p1")
        .map((v) => v.id)
        .sort(),
    ).toEqual([internal.id, shown.id].sort());
    for (const row of [internal, shown])
      postIncidentUpdate(
        db(),
        page(),
        row,
        { status: "resolved", message: "Done." },
        T + HOUR,
      );
    expect(
      pastIncidents(db(), "p1", T - HOUR, T + 2 * HOUR).map((v) => v.id),
    ).toEqual([shown.id]);
    expect(
      pastIncidentsStarted(
        db(),
        "p1",
        T - HOUR,
        T + HOUR,
        T + 2 * HOUR,
        10,
      ).map((v) => v.id),
    ).toEqual([shown.id]);
  });

  it("gets no nudges, which ask for updates for subscribers", () => {
    const internal = open(true);
    const shown = open(false);
    const quiet = quietIncidents(db(), T + 2 * HOUR).map((q) => q.incident.id);
    expect(quiet).toContain(shown.id);
    expect(quiet).not.toContain(internal.id);
  });

  it("is not in the monthly report", () => {
    open(true);
    const shown = open(false);
    const report = buildMonthlyReport(
      db(),
      globals.__statossDb!.sqlite,
      {
        id: "p1",
        name: "Example",
        url: "https://example.example.net",
        uptimeTarget: null,
      },
      Date.UTC(2026, 9, 1),
    );
    expect(JSON.stringify(report)).toContain(shown.title);
    expect(JSON.stringify(report)).not.toContain("Queue backed up");
  });
});

describe("publishing an internal incident", () => {
  it("puts it on the page and tells subscribers, unless asked not to", () => {
    const row = open(true);
    const done = publishIncident(
      db(),
      page(),
      row,
      { notify: true },
      T + 60_000,
    );
    expect(done).toMatchObject({ incident: { internal: false } });
    expect(mailed.calls).toHaveLength(1);
    expect(currentIncidents(db(), "p1", T + 61_000).map((v) => v.id)).toEqual([
      row.id,
    ]);
    const quiet = open(true);
    publishIncident(db(), page(), quiet, { notify: false }, T + 60_000);
    expect(mailed.calls).toHaveLength(1);
  });

  it("tells nobody about one already resolved, and refuses one already public", () => {
    const row = open(true);
    const resolved = postIncidentUpdate(
      db(),
      page(),
      row,
      { status: "resolved", message: "Fixed." },
      T + HOUR,
    );
    if ("error" in resolved) throw new Error(resolved.error);
    publishIncident(
      db(),
      page(),
      resolved.incident,
      { notify: true },
      T + 2 * HOUR,
    );
    expect(mailed.calls).toEqual([]);
    expect(
      publishIncident(db(), page(), open(false), { notify: true }, T),
    ).toEqual({
      error: "It is on the page already.",
    });
  });
});

describe("incidents from alerts", () => {
  function alertOn(pageId: string, key: string) {
    return triggerAlert(db(), {
      pageId,
      sourceId: null,
      scope: "s1",
      dedupKey: key,
      summary: "Database is down",
      severity: "critical",
      via: "pagerduty",
      by: "Grafana",
      now: T,
    }).alert;
  }

  it("opens an internal incident from an alert and links them both ways", () => {
    const a = alertOn("p1", "db");
    const made = openIncidentFromAlert(
      db(),
      page(),
      a,
      {
        title: a.summary,
        status: "investigating",
        impact: "major",
        message: "From the alert.",
        monitorIds: [],
      },
      T,
    );
    if ("error" in made) throw new Error(made.error);
    expect(made.incident.internal).toBe(true);
    expect(mailed.calls).toEqual([]);
    expect(incidentAlerts(db(), made.incident.id).map((x) => x.id)).toEqual([
      a.id,
    ]);
    expect(alertIncidents(db(), a.id).map((i) => i.id)).toEqual([
      made.incident.id,
    ]);
    const second = alertOn("p1", "db-replica");
    expect(linkAlert(db(), made.incident.id, second.id, T + 1)).toBe(true);
    expect(incidentAlerts(db(), made.incident.id)).toHaveLength(2);
  });

  it("links nothing across pages", () => {
    db()
      .insert(statusPage)
      .values({ id: "p2", userId: "u1", name: "Other", slug: "other" })
      .run();
    const elsewhere = alertOn("p2", "x");
    const row = open(true);
    expect(linkAlert(db(), row.id, elsewhere.id, T)).toBe(false);
    expect(
      openIncidentFromAlert(
        db(),
        page(),
        elsewhere,
        {
          title: "x",
          status: "investigating",
          impact: "major",
          message: "",
          monitorIds: [],
        },
        T,
      ),
    ).toEqual({ error: "That alert is on another page." });
    expect(db().select().from(incident).all()).toHaveLength(1);
  });
});

describe("after the review", () => {
  it("publishes once, however many ask at the same moment, and starts the nudge hour then", () => {
    const row = open(true);
    expect(
      publishIncident(db(), page(), row, { notify: true }, T + 1),
    ).toMatchObject({
      incident: { internal: false, nudgedAt: T + 1 },
    });
    // A second request that read the row while it was still internal.
    expect(publishIncident(db(), page(), row, { notify: true }, T + 2)).toEqual(
      {
        error: "It is on the page already.",
      },
    );
    expect(mailed.calls).toHaveLength(1);
  });

  it("links an alert only to an open incident", () => {
    const row = open(true);
    const a = triggerAlert(db(), {
      pageId: "p1",
      sourceId: null,
      scope: "s1",
      dedupKey: "k",
      summary: "x",
      severity: "error",
      via: "pagerduty",
      by: "Grafana",
      now: T,
    }).alert;
    postIncidentUpdate(
      db(),
      page(),
      row,
      { status: "resolved", message: "Done." },
      T + 1,
    );
    expect(linkAlert(db(), row.id, a.id, T + 2)).toBe(false);
  });

  it("leaves internal incidents out of the public list in the query, before any limit", () => {
    for (let i = 0; i < 3; i++) open(true);
    const shown = open(false);
    expect(allIncidents(db(), "p1", 1, false, false).map((v) => v.id)).toEqual([
      shown.id,
    ]);
  });
});
