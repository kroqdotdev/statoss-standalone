import { describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { statusPage } from "@/db/schema";
import { testDb } from "./test-db";

// The mail itself is only counted here.
const mailSubscribers = vi.fn(() => Promise.resolve());
vi.mock("./subscribers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./subscribers")>()),
  mailSubscribers: () => mailSubscribers(),
}));

const { endMaintenanceNow, postIncidentUpdate, scheduleMaintenance } =
  await import("./incident-ops");

const HOUR = 60 * 60_000;

function page(db: ReturnType<typeof testDb>["db"]) {
  const row = db.select().from(statusPage).where(eq(statusPage.id, "p1")).get();
  if (!row) throw new Error("no page");
  return row;
}

/** Schedules a window, posts an update to it and ends it early. */
function lifeOfWindow(quiet: boolean): number {
  mailSubscribers.mockClear();
  const { db } = testDb();
  const p = page(db);
  const scheduled = scheduleMaintenance(
    db,
    p,
    {
      title: quiet ? "Deploying v1.0.0" : "Upgrade",
      startsAt: 0,
      endsAt: HOUR,
      message: "",
      monitorIds: [],
      quiet,
    },
    0,
  );
  if ("error" in scheduled) throw new Error(scheduled.error);
  const posted = postIncidentUpdate(
    db,
    p,
    scheduled.incident,
    { message: "Halfway." },
    60_000,
  );
  if ("error" in posted) throw new Error(posted.error);
  const ended = endMaintenanceNow(db, p, posted.incident, 120_000);
  if ("error" in ended) throw new Error(ended.error);
  return mailSubscribers.mock.calls.length;
}

describe("a quiet maintenance window", () => {
  it("mails no subscriber when scheduled, updated or ended early", () => {
    expect(lifeOfWindow(true)).toBe(0);
  });

  it("while a normal one mails at each of the three", () => {
    expect(lifeOfWindow(false)).toBe(3);
  });
});
