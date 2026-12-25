import { describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { incident, incidentMonitor, monitor, statusPage } from "@/db/schema";
import { testDb } from "./test-db";

// The mail itself is only counted here.
const mailSubscribers = vi.fn(() => Promise.resolve());
vi.mock("./subscribers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./subscribers")>()),
  mailSubscribers: () => mailSubscribers(),
}));

const {
  editIncidentRecord,
  editUpdateText,
  openIncident,
  postIncidentUpdate,
  scheduleMaintenance,
} = await import("./incident-ops");
const { incidentView } = await import("./incidents");

const MIN = 60_000;
const NOW = Date.UTC(2026, 8, 26, 12);

function setup() {
  mailSubscribers.mockClear();
  const { db } = testDb();
  db.insert(monitor)
    .values({
      id: "m2",
      pageId: "p1",
      name: "API",
      url: "https://api.example.com",
    })
    .run();
  const p = db.select().from(statusPage).where(eq(statusPage.id, "p1")).get();
  if (!p) throw new Error("no page");
  return { db, p };
}

const base = {
  title: "Checkout is down",
  status: "investigating",
  impact: "partial",
  message: "",
  monitorIds: [] as string[],
};

describe("incident controls", () => {
  it("gives each monitor its own state, and the incident the worst of them", () => {
    const { db, p } = setup();
    const r = openIncident(
      db,
      p,
      {
        ...base,
        monitorIds: ["m1", "m2", "not-on-this-page"],
        monitorImpacts: { m1: "major", m2: "degraded" },
      },
      NOW,
    );
    if ("error" in r) throw new Error(r.error);
    expect(r.incident.impact).toBe("major");
    const view = incidentView(db, r.incident.id);
    expect(view?.monitors.map((m) => [m.id, m.impact])).toEqual([
      ["m1", "major"],
      ["m2", "degraded"],
    ]);
    // Editing a row's state moves the incident's impact with it.
    const edited = editIncidentRecord(db, p, r.incident, {
      monitorIds: ["m1", "m2"],
      monitorImpacts: { m1: "none", m2: "partial" },
    });
    if ("error" in edited) throw new Error(edited.error);
    expect(edited.incident.impact).toBe("partial");
    expect(
      db
        .select()
        .from(incidentMonitor)
        .all()
        .map((l) => [l.monitorId, l.impact]),
    ).toEqual([
      ["m1", "none"],
      ["m2", "partial"],
    ]);
    // A state that is not one is refused.
    const bad = openIncident(
      db,
      p,
      { ...base, monitorIds: ["m1"], monitorImpacts: { m1: "catastrophic" } },
      NOW,
    );
    expect("error" in bad).toBe(true);
  });

  it("opens one that started earlier, and files one already over without telling anyone", () => {
    const { db, p } = setup();
    const earlier = openIncident(
      db,
      p,
      { ...base, startedAt: NOW - 40 * MIN },
      NOW,
    );
    if ("error" in earlier) throw new Error(earlier.error);
    expect(earlier.incident.startedAt).toBe(NOW - 40 * MIN);
    expect(mailSubscribers).toHaveBeenCalledTimes(1);
    const past = openIncident(
      db,
      p,
      {
        ...base,
        startedAt: NOW - 3 * 24 * 60 * MIN,
        resolvedAt: NOW - 3 * 24 * 60 * MIN + 25 * MIN,
      },
      NOW,
    );
    if ("error" in past) throw new Error(past.error);
    expect(past.incident).toMatchObject({ status: "resolved" });
    const view = incidentView(db, past.incident.id);
    // Nothing was written but when it ended: its only update says so.
    expect(view?.updates.map((u) => [u.status, u.body])).toEqual([
      ["resolved", "It lasted 25 min."],
    ]);
    // One that started earlier is still posted now.
    expect(incidentView(db, earlier.incident.id)?.updates[0].createdAt).toBe(
      NOW,
    );
    expect(mailSubscribers).toHaveBeenCalledTimes(1);
    for (const wrong of [
      { startedAt: NOW + 10 * MIN },
      { startedAt: NOW - 400 * 24 * 60 * MIN },
      { startedAt: NOW - 10 * MIN, resolvedAt: NOW - 20 * MIN },
    ])
      expect("error" in openIncident(db, p, { ...base, ...wrong }, NOW)).toBe(
        true,
      );
  });

  it("keeps the rows' states when only the monitors or only the impact change", () => {
    const { db, p } = setup();
    const r = openIncident(
      db,
      p,
      { ...base, monitorIds: ["m1"], monitorImpacts: { m1: "degraded" } },
      NOW,
    );
    if ("error" in r) throw new Error(r.error);
    // A second monitor added: the first keeps degraded, the new one starts
    // in the incident's impact (degraded, the worst of the rows so far).
    const more = editIncidentRecord(db, p, r.incident, {
      monitorIds: ["m1", "m2"],
    });
    if ("error" in more) throw new Error(more.error);
    const states = () =>
      incidentView(db, r.incident.id)?.monitors.map((m) => [m.id, m.impact]);
    expect(states()).toEqual([
      ["m1", "degraded"],
      ["m2", "degraded"],
    ]);
    // The impact alone, as an older client sends it, moves every row.
    const moved = editIncidentRecord(db, p, more.incident, { impact: "major" });
    if ("error" in moved) throw new Error(moved.error);
    expect(states()).toEqual([
      ["m1", "major"],
      ["m2", "major"],
    ]);
    expect(moved.incident.impact).toBe("major");
    // Every row at No change: the page takes the incident's own impact.
    const quiet = editIncidentRecord(db, p, moved.incident, {
      impact: "partial",
      monitorIds: ["m1", "m2"],
      monitorImpacts: { m1: "none", m2: "none" },
    });
    if ("error" in quiet) throw new Error(quiet.error);
    expect(quiet.incident.impact).toBe("partial");
  });

  it("posts without mail when told not to, and fixes an update's text in silence", () => {
    const { db, p } = setup();
    const r = openIncident(db, p, { ...base, notify: false }, NOW);
    if ("error" in r) throw new Error(r.error);
    expect(mailSubscribers).not.toHaveBeenCalled();
    const posted = postIncidentUpdate(
      db,
      p,
      r.incident,
      { status: "identified", message: "Found it", notify: false },
      NOW + MIN,
    );
    if ("error" in posted) throw new Error(posted.error);
    expect(mailSubscribers).not.toHaveBeenCalled();
    expect(
      editUpdateText(
        db,
        posted.incident,
        posted.update.id,
        "Found it: a bad certificate.",
      ),
    ).toEqual({ ok: true });
    expect(mailSubscribers).not.toHaveBeenCalled();
    expect(incidentView(db, r.incident.id)?.updates[0].body).toBe(
      "Found it: a bad certificate.",
    );
    expect("error" in editUpdateText(db, posted.incident, "nope", "x")).toBe(
      true,
    );
    postIncidentUpdate(
      db,
      p,
      posted.incident,
      { message: "Still on it" },
      NOW + 2 * MIN,
    );
    expect(mailSubscribers).toHaveBeenCalledTimes(1);
  });
});

describe("a window's reminders", () => {
  it("are what the owner picked, and go again once the window moves", () => {
    const { db, p } = setup();
    const r = scheduleMaintenance(
      db,
      p,
      {
        title: "Upgrade",
        startsAt: NOW + 48 * 60 * MIN,
        endsAt: NOW + 49 * 60 * MIN,
        message: "",
        monitorIds: [],
        remind: { day: true, hour: false },
      },
      NOW,
    );
    if ("error" in r) throw new Error(r.error);
    expect(r.incident).toMatchObject({ remindDay: true, remindHour: false });
    db.update(incident)
      .set({ remindedDayAt: NOW + 24 * 60 * MIN })
      .run();
    const moved = editIncidentRecord(db, p, r.incident, {
      startsAt: NOW + 72 * 60 * MIN,
      endsAt: NOW + 73 * 60 * MIN,
      remind: { day: true, hour: true },
    });
    if ("error" in moved) throw new Error(moved.error);
    expect(db.select().from(incident).get()).toMatchObject({
      remindedDayAt: null,
      remindedAt: null,
      remindHour: true,
    });
  });
});
