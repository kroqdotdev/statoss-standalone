import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { incident, maintenanceSeries, monitor, statusPage } from "@/db/schema";
import { testDb } from "./test-db";

// The mail itself is only counted here.
const mailSubscribers = vi.fn(() => Promise.resolve());
vi.mock("./subscribers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./subscribers")>()),
  mailSubscribers: () => mailSubscribers(),
}));

const { scheduleMaintenance, stopRepeating, deleteIncidentRecord } =
  await import("./incident-ops");
const { planDueWindows, SERIES_AHEAD_MS } = await import("./maintenance");
const { maintenanceIcs } = await import("./public-feeds");

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
// Sunday 4 October 2026, 02:00 in Copenhagen.
const FIRST = Date.parse("2026-10-04T00:00:00Z");
const NOW = FIRST - 2 * DAY;

const globals = globalThis as { __statossDb?: ReturnType<typeof testDb> };

function setup() {
  const handle = testDb();
  globals.__statossDb = handle;
  const page = handle.db
    .select()
    .from(statusPage)
    .where(eq(statusPage.id, "p1"))
    .get()!;
  return { ...handle, page };
}

function plan(
  db: ReturnType<typeof testDb>["db"],
  page: ReturnType<typeof setup>["page"],
  extra: Partial<Parameters<typeof scheduleMaintenance>[2]> = {},
) {
  const made = scheduleMaintenance(
    db,
    page,
    {
      title: "Database upgrade",
      startsAt: FIRST,
      endsAt: FIRST + 2 * HOUR,
      message: "The API may be slow.",
      monitorIds: ["m1"],
      repeat: { cadence: "weekly", zone: "Europe/Copenhagen" },
      ...extra,
    },
    NOW,
  );
  if ("error" in made) throw new Error(made.error);
  return made;
}

const windows = (db: ReturnType<typeof testDb>["db"]) =>
  db
    .select()
    .from(incident)
    .orderBy(incident.startedAt)
    .all()
    .map((r) => new Date(r.startedAt).toISOString());

beforeEach(() => mailSubscribers.mockClear());

describe("maintenance that repeats", () => {
  it("plans each window a week before it starts, once, and tells subscribers", () => {
    const { db, page } = setup();
    const first = plan(db, page);
    expect(first.incident.seriesId).not.toBeNull();
    expect(mailSubscribers).toHaveBeenCalledTimes(1);
    // Nothing more until the next one is a week away.
    expect(planDueWindows(db, NOW + DAY)).toEqual([]);
    const made = planDueWindows(db, FIRST + WEEK - SERIES_AHEAD_MS);
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({
      subscribersEnabled: true,
      incident: {
        title: "Database upgrade",
        endsAt: FIRST + WEEK + 2 * HOUR,
        seriesId: first.incident.seriesId,
        seriesAt: FIRST + WEEK,
      },
      update: { body: "The API may be slow." },
    });
    expect(planDueWindows(db, FIRST + WEEK - SERIES_AHEAD_MS + HOUR)).toEqual(
      [],
    );
    expect(windows(db)).toEqual([
      "2026-10-04T00:00:00.000Z",
      "2026-10-11T00:00:00.000Z",
    ]);
  });

  it("plans no whole-page window when the monitors it named are all archived", () => {
    const { db, page } = setup();
    plan(db, page);
    db.update(monitor)
      .set({ archivedAt: NOW })
      .where(eq(monitor.id, "m1"))
      .run();
    expect(planDueWindows(db, FIRST + WEEK - SERIES_AHEAD_MS)).toEqual([]);
    expect(windows(db)).toEqual(["2026-10-04T00:00:00.000Z"]);
    // Back on the page, the next window is planned for it again.
    db.update(monitor)
      .set({ archivedAt: null })
      .where(eq(monitor.id, "m1"))
      .run();
    expect(planDueWindows(db, FIRST + 2 * WEEK - SERIES_AHEAD_MS)).toHaveLength(
      1,
    );
  });

  it("does not bring back a window deleted by hand, and plans none once stopped", () => {
    const { db, page } = setup();
    const first = plan(db, page);
    const [next] = planDueWindows(db, FIRST + WEEK - SERIES_AHEAD_MS);
    deleteIncidentRecord(db, next.incident);
    expect(planDueWindows(db, FIRST + WEEK)).toHaveLength(1);
    expect(stopRepeating(db, first.incident, FIRST + WEEK)).toEqual({
      ok: true,
    });
    expect(stopRepeating(db, first.incident, FIRST + WEEK)).toMatchObject({
      error: expect.stringMatching(/already/),
    });
    expect(planDueWindows(db, FIRST + 5 * WEEK)).toEqual([]);
    expect(windows(db)).toEqual([
      "2026-10-04T00:00:00.000Z",
      "2026-10-18T00:00:00.000Z",
    ]);
  });

  it("skips a window that ended while nothing planned, and tells nobody about one under way", () => {
    const { db, page } = setup();
    plan(db, page);
    // The box was off for three weeks: the one in progress is planned alone.
    const made = planDueWindows(db, FIRST + 3 * WEEK + HOUR);
    expect(
      made.map((m) => new Date(m.incident.startedAt).toISOString()),
    ).toEqual(["2026-10-25T01:00:00.000Z", "2026-11-01T01:00:00.000Z"]);
    expect(made.map((m) => m.subscribersEnabled)).toEqual([false, true]);
  });

  it("keeps its time in its zone, and a quiet one tells nobody", () => {
    const { db, page } = setup();
    plan(db, page, { quiet: true });
    expect(mailSubscribers).not.toHaveBeenCalled();
    // Winter time from 25 October: 02:00 in Copenhagen is 01:00 UTC.
    const made = planDueWindows(db, FIRST + 3 * WEEK - SERIES_AHEAD_MS + HOUR);
    expect(
      made.map((m) => new Date(m.incident.startedAt).toISOString()),
    ).toEqual(["2026-10-18T00:00:00.000Z", "2026-10-25T01:00:00.000Z"]);
    expect(made.every((m) => !m.subscribersEnabled)).toBe(true);
  });

  it("refuses a weekly window of a week or more, and an unknown zone", () => {
    const { db, page } = setup();
    const long = scheduleMaintenance(
      db,
      page,
      {
        title: "Move",
        startsAt: FIRST,
        endsAt: FIRST + WEEK,
        message: "",
        monitorIds: [],
        repeat: { cadence: "weekly", zone: "UTC" },
      },
      NOW,
    );
    expect(long).toMatchObject({ error: expect.stringMatching(/shorter/) });
    const zone = scheduleMaintenance(
      db,
      page,
      {
        title: "Move",
        startsAt: FIRST,
        endsAt: FIRST + HOUR,
        message: "",
        monitorIds: [],
        repeat: { cadence: "weekly", zone: "Mars/Olympus" },
      },
      NOW,
    );
    expect(zone).toMatchObject({ error: "Pick a time zone." });
    const far = scheduleMaintenance(
      db,
      page,
      {
        title: "Move",
        startsAt: NOW + 400 * DAY,
        endsAt: NOW + 400 * DAY + HOUR,
        message: "",
        monitorIds: [],
        repeat: { cadence: "monthly", zone: "UTC" },
      },
      NOW,
    );
    expect(far).toMatchObject({ error: expect.stringMatching(/next year/) });
    expect(db.select().from(maintenanceSeries).all()).toEqual([]);
  });
});

describe("the maintenance calendar", () => {
  it("lists what is planned and what will repeat, each under one UID throughout", () => {
    const { db, page } = setup();
    const first = plan(db, page);
    const seriesId = first.incident.seriesId;
    const withMonitors = { ...page, monitors: db.select().from(monitor).all() };
    const before = maintenanceIcs(withMonitors, NOW);
    expect(before).toContain("BEGIN:VCALENDAR\r\n");
    expect(before).toContain("X-WR-CALNAME:Example maintenance\r\n");
    expect(before).toContain("SUMMARY:Example: Database upgrade\r\n");
    expect(before).toContain(
      "DESCRIPTION:The API may be slow.\\n\\nAffects Main site.\r\n",
    );
    expect(before).toContain("DTSTART:20261004T000000Z\r\n");
    const second = `UID:${seriesId}-${FIRST + WEEK}@statoss\r\n`;
    // Not planned yet, it is already in the calendar; planned, it keeps its UID.
    expect(before).toContain(second);
    planDueWindows(db, FIRST + WEEK - SERIES_AHEAD_MS);
    const after = maintenanceIcs(withMonitors, NOW);
    expect(after.split(second)).toHaveLength(2);
    // The first, then every Sunday to 90 days ahead, and no further.
    expect(before.match(/BEGIN:VEVENT/g)).toHaveLength(13);
    expect(after.match(/BEGIN:VEVENT/g)).toHaveLength(13);
    expect(after.endsWith("END:VCALENDAR\r\n")).toBe(true);
  });
});
