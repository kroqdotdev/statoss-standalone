import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { openDb } from "@/db";
import { escalationLevel, escalationPolicy, member, user } from "@/db/schema";
import { clockParts } from "./format";
import { zonedTime } from "./repeats";
import {
  addLayer,
  addOverride,
  createSchedule,
  deleteSchedule,
  layerAt,
  onCallAt,
  parseWall,
  personShifts,
  pruneOverrides,
  restrictionCovers,
  scheduleShifts,
  shiftsBetween,
  turnStart,
  wallField,
  whoIsOnCall,
  type Layer,
  type Override,
} from "./schedules";
import { ensureOwnTeam } from "./teams";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const CPH = "Europe/Copenhagen";

/** A rotation for the maths; position 0 unless given. */
function layer(over: Partial<Layer>): Layer {
  return {
    id: "l1",
    position: 0,
    name: "Weekly",
    unit: "week",
    length: 1,
    startsAt: Date.UTC(2026, 9, 5, 7), // Mon 5 Oct 2026, 09:00 in Copenhagen
    endsAt: null,
    members: ["ana", "bo", "cy"],
    restriction: null,
    ...over,
  };
}

function local(ts: number, zone = CPH): string {
  const p = clockParts(ts, zone);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${p.year}-${two(p.month + 1)}-${two(p.day)} ${two(p.hours)}:${two(p.minutes)}`;
}

describe("turns", () => {
  it("go round the members, one week each", () => {
    const l = layer({});
    const start = l.startsAt;
    expect(layerAt(l, start, CPH)).toBe("ana");
    expect(layerAt(l, start + 7 * DAY - 1, CPH)).toBe("ana");
    expect(layerAt(l, start + 7 * DAY, CPH)).toBe("bo");
    expect(layerAt(l, start + 14 * DAY, CPH)).toBe("cy");
    expect(layerAt(l, start + 21 * DAY + HOUR, CPH)).toBe("ana");
    expect(layerAt(l, start - 1, CPH)).toBeNull();
  });

  it("keep the handoff at 09:00 when the clocks go back", () => {
    // Daily turns over the last Sunday of October 2026, when Copenhagen
    // goes from UTC+2 to UTC+1.
    const l = layer({ unit: "day" });
    const handoffs = [0, 20, 21, 22].map((k) => local(turnStart(l, k, CPH)));
    expect(handoffs).toEqual([
      "2026-10-05 09:00",
      "2026-10-25 09:00",
      "2026-10-26 09:00",
      "2026-10-27 09:00",
    ]);
    // The turn over the change, 24 to 25 Oct, is 25 hours long.
    expect(turnStart(l, 20, CPH) - turnStart(l, 19, CPH)).toBe(25 * HOUR);
    expect(turnStart(l, 21, CPH) - turnStart(l, 20, CPH)).toBe(24 * HOUR);
    // Who is on call at 09:30 on the 26th is the 21st turn's person.
    const at = zonedTime(2026, 9, 26, 9, 30, CPH);
    expect(layerAt(l, at, CPH)).toBe(["ana", "bo", "cy"][21 % 3]);
    expect(layerAt(l, at - HOUR, CPH)).toBe(["ana", "bo", "cy"][20 % 3]);
  });

  it("keep the handoff at 09:00 when the clocks go forward", () => {
    const l = layer({ startsAt: zonedTime(2027, 2, 22, 9, 0, CPH) });
    // Turn 1 starts Mon 29 Mar 2027, after the change on the 28th.
    expect(local(turnStart(l, 1, CPH))).toBe("2027-03-29 09:00");
    expect(turnStart(l, 1, CPH) - turnStart(l, 0, CPH)).toBe(7 * DAY - HOUR);
  });

  it("of hours are fixed lengths whatever the clocks do", () => {
    const l = layer({ unit: "hour", length: 12 });
    expect(turnStart(l, 41, CPH) - turnStart(l, 40, CPH)).toBe(12 * HOUR);
  });

  it("stop at the rotation's end", () => {
    const l = layer({ endsAt: Date.UTC(2026, 9, 12, 7) });
    expect(layerAt(l, Date.UTC(2026, 9, 12, 6), CPH)).toBe("ana");
    expect(layerAt(l, Date.UTC(2026, 9, 12, 7), CPH)).toBeNull();
  });
});

describe("limits", () => {
  const office = { days: [1, 2, 3, 4, 5], start: "09:00", end: "17:00" };
  const nights = { days: [1, 2, 3, 4, 5], start: "22:00", end: "06:00" };

  it("cover weekday hours only", () => {
    // Tue 6 Oct 2026.
    expect(
      restrictionCovers(office, zonedTime(2026, 9, 6, 9, 0, CPH), CPH),
    ).toBe(true);
    expect(
      restrictionCovers(office, zonedTime(2026, 9, 6, 17, 0, CPH), CPH),
    ).toBe(false);
    expect(
      restrictionCovers(office, zonedTime(2026, 9, 6, 8, 59, CPH), CPH),
    ).toBe(false);
    // Sat 10 Oct.
    expect(
      restrictionCovers(office, zonedTime(2026, 9, 10, 12, 0, CPH), CPH),
    ).toBe(false);
  });

  it("run past midnight when the end is before the start", () => {
    // Friday night runs into Saturday morning; Sunday night is not on.
    expect(
      restrictionCovers(nights, zonedTime(2026, 9, 9, 23, 0, CPH), CPH),
    ).toBe(true);
    expect(
      restrictionCovers(nights, zonedTime(2026, 9, 10, 5, 59, CPH), CPH),
    ).toBe(true);
    expect(
      restrictionCovers(nights, zonedTime(2026, 9, 10, 6, 0, CPH), CPH),
    ).toBe(false);
    expect(
      restrictionCovers(nights, zonedTime(2026, 9, 11, 23, 0, CPH), CPH),
    ).toBe(false);
    // Monday 01:00 belongs to Sunday night.
    expect(
      restrictionCovers(nights, zonedTime(2026, 9, 12, 1, 0, CPH), CPH),
    ).toBe(false);
  });

  it("let a lower rotation fill the rest", () => {
    const weekdays = layer({
      id: "office",
      position: 1,
      members: ["ana"],
      restriction: office,
    });
    const always = layer({ id: "all", position: 0, members: ["bo"] });
    const tue = zonedTime(2026, 9, 6, 10, 0, CPH);
    const sat = zonedTime(2026, 9, 10, 10, 0, CPH);
    expect(onCallAt([always, weekdays], [], tue, CPH)?.userId).toBe("ana");
    expect(onCallAt([always, weekdays], [], sat, CPH)?.userId).toBe("bo");
  });
});

describe("overrides", () => {
  const l = layer({});
  const t = l.startsAt + DAY;
  const o = (id: string, userId: string, createdAt: number): Override => ({
    id,
    userId,
    startsAt: t - HOUR,
    endsAt: t + HOUR,
    createdAt,
  });

  it("win over the rotations", () => {
    expect(onCallAt([l], [o("o1", "dee", 1)], t, CPH)).toEqual({
      userId: "dee",
      layerId: null,
      overrideId: "o1",
    });
    expect(onCallAt([l], [o("o1", "dee", 1)], t + HOUR, CPH)?.userId).toBe(
      "ana",
    );
  });

  it("the newest wins where two cover the same time", () => {
    expect(
      onCallAt([l], [o("o1", "dee", 1), o("o2", "eve", 2)], t, CPH)?.userId,
    ).toBe("eve");
  });
});

describe("shifts", () => {
  it("run together while the same person is on, and split at an override", () => {
    const l = layer({});
    const from = l.startsAt;
    const shifts = shiftsBetween(
      [l],
      [
        {
          id: "o1",
          userId: "dee",
          startsAt: from + DAY,
          endsAt: from + 2 * DAY,
          createdAt: 1,
        },
      ],
      from,
      from + 14 * DAY,
      CPH,
    );
    expect(
      shifts.map((s) => [
        s.userId,
        (s.start - from) / DAY,
        (s.end - from) / DAY,
      ]),
    ).toEqual([
      ["ana", 0, 1],
      ["dee", 1, 2],
      ["ana", 2, 7],
      ["bo", 7, 14],
    ]);
  });

  it("leave out stretches with nobody", () => {
    const l = layer({
      members: ["ana"],
      restriction: { days: [1], start: "09:00", end: "17:00" },
    });
    const shifts = shiftsBetween(
      [l],
      [],
      l.startsAt,
      l.startsAt + 7 * DAY,
      CPH,
    );
    expect(shifts).toHaveLength(1);
    expect(shifts[0].end - shifts[0].start).toBe(8 * HOUR);
  });
});

describe("wall times", () => {
  it("read and write a datetime-local value on a zone's clock", () => {
    const ts = parseWall("2026-10-25T09:00", CPH);
    expect(ts).toBe(Date.UTC(2026, 9, 25, 8));
    expect(wallField(ts, CPH)).toBe("2026-10-25T09:00");
    expect(parseWall("25/10/2026 09:00", CPH)).toBeNaN();
    expect(parseWall("2026-13-01T09:00", CPH)).toBeNaN();
  });
});

// ---------------------------------------------------------------------------
// Stored schedules.

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
const NOW = Date.UTC(2026, 9, 5, 12);

function db() {
  return globals.__statossDb!.db;
}

beforeEach(() => {
  const handle = openDb(":memory:");
  globals.__statossDb = handle;
  for (const [id, email] of [
    ["u1", "owner@example.com"],
    ["u2", "two@example.com"],
    ["x1", "other@example.com"],
  ])
    handle.db.insert(user).values({ id, name: id, email }).run();
  ensureOwnTeam(handle.db, { id: "u1", name: "u1" });
  ensureOwnTeam(handle.db, { id: "x1", name: "x1" });
  handle.db
    .insert(member)
    .values({
      id: "m2",
      organizationId: "u1",
      userId: "u2",
      role: "member",
      createdAt: new Date(NOW),
    })
    .run();
});

function made() {
  const r = createSchedule(db(), "u1", { name: "Primary", timeZone: CPH }, NOW);
  if ("error" in r) throw new Error(r.error);
  return r.schedule;
}

describe("stored schedules", () => {
  it("refuse an unknown zone and people outside the team", () => {
    expect(
      createSchedule(db(), "u1", { name: "X", timeZone: "Mars/Base" }, NOW),
    ).toEqual({ error: "Pick a time zone." });
    const s = made();
    const input = {
      name: "Weekly",
      unit: "week",
      length: 1,
      startsAt: NOW,
      endsAt: null,
      members: ["u1", "x1"],
      restriction: null,
    };
    expect(addLayer(db(), s, input)).toEqual({
      error: "Pick people in the team.",
    });
    expect(addLayer(db(), s, { ...input, unit: "month" })).toEqual({
      error: "Pick how long a turn is.",
    });
    expect(
      addLayer(db(), s, { ...input, members: ["u1", "u2"] }),
    ).toHaveProperty("layer");
  });

  it("have nobody on call for someone who left the team", () => {
    const s = made();
    addLayer(db(), s, {
      name: "Weekly",
      unit: "week",
      length: 1,
      startsAt: NOW - HOUR,
      endsAt: null,
      members: ["u2"],
      restriction: null,
    });
    expect(whoIsOnCall(db(), s, NOW)).toBe("u2");
    db().delete(member).where(eqMember("u2")).run();
    expect(whoIsOnCall(db(), s, NOW)).toBeNull();
  });

  it("take overrides within the team, ending in the future, up to a month", () => {
    const s = made();
    const o = (userId: string, startsAt: number, endsAt: number) =>
      addOverride(db(), s, { userId, startsAt, endsAt }, NOW);
    expect(o("x1", NOW, NOW + HOUR)).toEqual({
      error: "Pick someone in the team.",
    });
    expect(o("u2", NOW - 2 * HOUR, NOW - HOUR)).toEqual({
      error: "It has to end in the future.",
    });
    expect(o("u2", NOW, NOW + 40 * DAY)).toEqual({
      error: "Keep an override to a month.",
    });
    expect(o("u2", NOW - HOUR, NOW + HOUR)).toHaveProperty("override");
    expect(whoIsOnCall(db(), s, NOW)).toBe("u2");
    expect(scheduleShifts(db(), s, NOW - HOUR, NOW + HOUR)).toHaveLength(1);
    // Kept 90 days after it ends.
    expect(pruneOverrides(db(), NOW + 89 * DAY)).toBe(0);
    expect(pruneOverrides(db(), NOW + 91 * DAY)).toBe(1);
  });

  it("show a person their shifts in every schedule they are on", () => {
    const s = made();
    addLayer(db(), s, {
      name: "Daily",
      unit: "day",
      length: 1,
      startsAt: NOW,
      endsAt: null,
      members: ["u1", "u2"],
      restriction: null,
    });
    const mine = personShifts(db(), "u2", NOW, NOW + 4 * DAY);
    expect(mine.map((x) => (x.start - NOW) / DAY)).toEqual([1, 3]);
    expect(mine[0].schedule.id).toBe(s.id);
  });

  it("come off the escalation levels that paged them when removed", () => {
    const s = made();
    db()
      .insert(escalationPolicy)
      .values({ id: "ep", teamId: "u1", name: "P", createdAt: NOW })
      .run();
    db()
      .insert(escalationLevel)
      .values({
        id: "el",
        policyId: "ep",
        position: 0,
        delayMinutes: 5,
        targets: JSON.stringify([
          { kind: "schedule", id: s.id },
          { kind: "user", id: "u2" },
        ]),
      })
      .run();
    deleteSchedule(db(), s);
    expect(
      JSON.parse(db().select().from(escalationLevel).get()!.targets),
    ).toEqual([{ kind: "user", id: "u2" }]);
  });
});

function eqMember(userId: string) {
  return and(eq(member.organizationId, "u1"), eq(member.userId, userId));
}

describe("review fixes", () => {
  it("starts a limit inside the skipped hour where paging starts it", () => {
    // 29 Mar 2026: Copenhagen skips 02:00 to 03:00. A limit from 02:30 is
    // on from 03:00, the first minute after the change.
    const l = layer({
      unit: "day",
      startsAt: zonedTime(2026, 2, 28, 0, 0, CPH),
      members: ["ana"],
      restriction: { days: [7], start: "02:30", end: "05:00" },
    });
    const from = zonedTime(2026, 2, 29, 0, 0, CPH);
    const shifts = shiftsBetween([l], [], from, from + DAY, CPH);
    expect(shifts.map((s) => [local(s.start), local(s.end)])).toEqual([
      ["2026-03-29 03:00", "2026-03-29 05:00"],
    ]);
    expect(onCallAt([l], [], shifts[0].start, CPH)?.userId).toBe("ana");
  });

  it("passes over someone left out, to the rotation under them", () => {
    const top = layer({ id: "top", position: 1, members: ["gone"] });
    const base = layer({ id: "base", position: 0, members: ["ana"] });
    const t = top.startsAt + HOUR;
    const override: Override = {
      id: "o",
      userId: "gone",
      startsAt: t - HOUR,
      endsAt: t + HOUR,
      createdAt: 1,
    };
    expect(
      onCallAt([top, base], [override], t, CPH, (id) => id !== "gone")?.userId,
    ).toBe("ana");
  });
});
