import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { statusPage } from "@/db/schema";
import {
  editIncidentRecord,
  endMaintenanceNow,
  openIncident,
  postIncidentUpdate,
  scheduleMaintenance,
} from "./incident-ops";
import { allIncidents } from "./incidents";
import { testDb } from "./test-db";

const HOUR = 60 * 60_000;

function page(db: ReturnType<typeof testDb>["db"]) {
  const row = db.select().from(statusPage).where(eq(statusPage.id, "p1")).get();
  if (!row) throw new Error("no page");
  return row;
}

describe("incident operations", () => {
  it("opens, updates and resolves an incident, keeping only the page's monitors", () => {
    const { db } = testDb();
    const p = page(db);
    const opened = openIncident(
      db,
      p,
      {
        title: " API down ",
        status: "investigating",
        impact: "partial",
        message: "",
        monitorIds: ["m1", "elsewhere"],
      },
      1000,
    );
    if ("error" in opened) throw new Error(opened.error);
    expect(opened.incident.title).toBe("API down");
    expect(opened.update.body).toBe("We are looking into it.");
    expect(allIncidents(db, "p1")[0].monitors.map((m) => m.id)).toEqual(["m1"]);
    const posted = postIncidentUpdate(
      db,
      p,
      opened.incident,
      { status: "resolved", message: "Fixed." },
      2000,
    );
    if ("error" in posted) throw new Error(posted.error);
    expect(posted.incident.resolvedAt).toBe(2000);
    expect(posted.incident.status).toBe("resolved");
    expect(
      postIncidentUpdate(db, p, posted.incident, { message: " " }, 3000),
    ).toEqual({ error: "Write the update." });
  });

  it("refuses bad input by name", () => {
    const { db } = testDb();
    const p = page(db);
    expect(
      openIncident(
        db,
        p,
        {
          title: "",
          status: "investigating",
          impact: "partial",
          message: "",
          monitorIds: [],
        },
        0,
      ),
    ).toEqual({
      error: "Give it a title.",
    });
    expect(
      openIncident(
        db,
        p,
        {
          title: "x",
          status: "resolved",
          impact: "partial",
          message: "",
          monitorIds: [],
        },
        0,
      ),
    ).toMatchObject({
      error: expect.stringContaining("status"),
    });
    expect(
      openIncident(
        db,
        p,
        {
          title: "x",
          status: "identified",
          impact: "huge",
          message: "",
          monitorIds: [],
        },
        0,
      ),
    ).toMatchObject({
      error: expect.stringContaining("impact"),
    });
  });

  it("schedules, edits and ends maintenance", () => {
    const { db } = testDb();
    const p = page(db);
    expect(
      scheduleMaintenance(
        db,
        p,
        {
          title: "x",
          startsAt: 2000,
          endsAt: 1000,
          message: "",
          monitorIds: [],
        },
        0,
      ),
    ).toEqual({
      error: "The end has to come after the start.",
    });
    expect(
      scheduleMaintenance(
        db,
        p,
        {
          title: "x",
          startsAt: 0,
          endsAt: 8 * 24 * HOUR,
          message: "",
          monitorIds: [],
        },
        0,
      ),
    ).toEqual({ error: "A maintenance window can last up to 7 days." });
    const made = scheduleMaintenance(
      db,
      p,
      {
        title: "Upgrade",
        startsAt: HOUR,
        endsAt: 2 * HOUR,
        message: "",
        monitorIds: [],
      },
      0,
    );
    if ("error" in made) throw new Error(made.error);
    expect(made.incident.kind).toBe("maintenance");
    expect(made.update.status).toBe("scheduled");
    const edited = editIncidentRecord(db, p, made.incident, {
      startsAt: 2 * HOUR,
      endsAt: 3 * HOUR,
      monitorIds: ["m1"],
    });
    if ("error" in edited) throw new Error(edited.error);
    expect(edited.incident.startedAt).toBe(2 * HOUR);
    expect(allIncidents(db, "p1")[0].monitors).toHaveLength(1);
    const ended = endMaintenanceNow(db, p, edited.incident, 2.5 * HOUR);
    if ("error" in ended) throw new Error(ended.error);
    expect(ended.incident.status).toBe("completed");
    expect(ended.incident.resolvedAt).toBe(2.5 * HOUR);
    expect(endMaintenanceNow(db, p, ended.incident, 3 * HOUR)).toMatchObject({
      error: expect.stringContaining("already"),
    });
  });
});

describe("quiet maintenance", () => {
  it("is stored on the window, and a normal one is not quiet", () => {
    const { db } = testDb();
    const p = page(db);
    const loud = scheduleMaintenance(
      db,
      p,
      {
        title: "Upgrade",
        startsAt: 0,
        endsAt: HOUR,
        message: "",
        monitorIds: [],
      },
      0,
    );
    const quiet = scheduleMaintenance(
      db,
      p,
      {
        title: "Deploying abc1234",
        startsAt: 0,
        endsAt: HOUR,
        message: "",
        monitorIds: [],
        quiet: true,
      },
      0,
    );
    if ("error" in loud || "error" in quiet)
      throw new Error("expected windows");
    expect(loud.incident.quiet).toBe(false);
    expect(quiet.incident.quiet).toBe(true);
  });
});
