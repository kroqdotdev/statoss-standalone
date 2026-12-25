import { beforeEach, describe, expect, it } from "vitest";
import { openDb } from "@/db";
import { member, user } from "@/db/schema";
import { calendarFeed, feedFor } from "./oncall-calendar";
import {
  addContactMethod,
  calendarOwner,
  calendarToken,
  contactMethods,
  MAX_METHODS,
  newCalendarToken,
  notificationRules,
  removeContactMethod,
  rulesOrDefault,
  setNotificationRules,
} from "./people";
import { addLayer, createSchedule } from "./schedules";
import { ensureOwnTeam } from "./teams";

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
const T = Date.UTC(2026, 9, 5, 12);
const HOUR = 3_600_000;

function db() {
  return globals.__statossDb!.db;
}

beforeEach(() => {
  const handle = openDb(":memory:");
  globals.__statossDb = handle;
  for (const [id, email] of [
    ["u1", "owner@example.com"],
    ["u2", "two@example.com"],
  ])
    handle.db.insert(user).values({ id, name: id, email }).run();
  ensureOwnTeam(handle.db, { id: "u1", name: "u1" });
  handle.db
    .insert(member)
    .values({
      id: "m2",
      organizationId: "u1",
      userId: "u2",
      role: "member",
      createdAt: new Date(T),
    })
    .run();
});

const fields =
  (values: Record<string, string>) =>
  (name: string): string | null =>
    values[name] ?? null;

function ntfy(userId: string, topic = "phone") {
  const made = addContactMethod(
    db(),
    userId,
    "ntfy",
    fields({ target: `https://ntfy.sh/${userId}-${topic}` }),
    T,
  );
  if ("error" in made) throw new Error(made.error);
  return made.method;
}

describe("ways to reach a person", () => {
  it("are checked like destinations, and kept to a number", () => {
    expect(
      addContactMethod(db(), "u1", "email", fields({ target: "a@b.c" }), T),
    ).toEqual({ error: "Pick Pushover, ntfy or Telegram." });
    expect(
      addContactMethod(
        db(),
        "u1",
        "pushover",
        fields({ target: "u".repeat(30), secret: "short" }),
        T,
      ),
    ).toEqual({
      error: "A Pushover application token is 30 letters and digits.",
    });
    const labelled = addContactMethod(
      db(),
      "u1",
      "ntfy",
      fields({ target: "https://ntfy.sh/x", label: "Phone" }),
      T,
    );
    expect(labelled).toMatchObject({ method: { label: "Phone" } });
    for (let i = 1; i < MAX_METHODS; i++) ntfy("u1", String(i));
    expect(
      addContactMethod(
        db(),
        "u1",
        "ntfy",
        fields({ target: "https://ntfy.sh/y" }),
        T,
      ),
    ).toEqual({ error: `Keep at most ${MAX_METHODS} ways.` });
  });

  it("are each person's own to remove, with the rules that used them", () => {
    const phone = ntfy("u2");
    setNotificationRules(db(), "u2", [{ method: phone.id, delayMinutes: 0 }]);
    expect(removeContactMethod(db(), "u1", phone.id)).toBe(false);
    expect(contactMethods(db(), "u2")).toHaveLength(1);
    expect(removeContactMethod(db(), "u2", phone.id)).toBe(true);
    expect(notificationRules(db(), "u2")).toEqual([]);
  });
});

describe("rules", () => {
  it("default to the account address at once", () => {
    expect(rulesOrDefault(db(), "u1")).toEqual([
      { method: "account", delayMinutes: 0 },
    ]);
  });

  it("keep only the person's own ways, once each, at the offered delays", () => {
    const mine = ntfy("u1");
    const theirs = ntfy("u2");
    expect(
      setNotificationRules(db(), "u1", [{ method: mine.id, delayMinutes: 4 }]),
    ).toBe("Pick when each way is used.");
    expect(
      setNotificationRules(db(), "u1", [
        { method: "account", delayMinutes: 5 },
        { method: mine.id, delayMinutes: 0 },
        { method: mine.id, delayMinutes: 0 },
        { method: theirs.id, delayMinutes: 1 },
      ]),
    ).toBe(null);
    expect(notificationRules(db(), "u1")).toEqual([
      { method: mine.id, delayMinutes: 0 },
      { method: "account", delayMinutes: 5 },
    ]);
  });
});

describe("the calendar feed", () => {
  it("is found by its secret, which can be changed", () => {
    const token = calendarToken(db(), "u1");
    expect(calendarToken(db(), "u1")).toBe(token);
    expect(calendarOwner(db(), token)).toBe("u1");
    const fresh = newCalendarToken(db(), "u1");
    expect(fresh).not.toBe(token);
    expect(calendarOwner(db(), token)).toBeUndefined();
    expect(feedFor(db(), `${fresh}.ics`, T)).toContain("BEGIN:VCALENDAR");
    expect(feedFor(db(), "nope.ics", T)).toBeUndefined();
  });

  it("lists the person's shifts, its text escaped and folded", () => {
    const s = createSchedule(
      db(),
      "u1",
      {
        name: "Primary, the long one; with a name that runs past one line of a calendar",
        timeZone: "UTC",
      },
      T,
    );
    if ("error" in s) throw new Error(s.error);
    addLayer(db(), s.schedule, {
      name: "Daily",
      unit: "day",
      length: 1,
      startsAt: T,
      endsAt: null,
      members: ["u1", "u2"],
      restriction: null,
    });
    const feed = calendarFeed(db(), "u2", T);
    expect(feed).toContain("DTSTART:20261006T120000Z\r\n");
    expect(feed).toContain("DTEND:20261007T120000Z\r\n");
    expect(feed).toContain("SUMMARY:On call: Primary\\, the long one\\; with");
    // Folded: no line is longer than 75 octets.
    for (const line of feed.split("\r\n"))
      expect(Buffer.byteLength(line)).toBeLessThanOrEqual(75);
    expect(feed.endsWith("END:VCALENDAR\r\n")).toBe(true);
    // A month back and three ahead, every other day.
    expect(feed.match(/BEGIN:VEVENT/g)?.length).toBe(45);
    expect(calendarFeed(db(), "u2", T - 60 * 24 * HOUR)).toContain(
      "BEGIN:VEVENT",
    );
  });
});
