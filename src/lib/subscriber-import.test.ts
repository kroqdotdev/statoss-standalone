import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { pageViewer, subscriber } from "@/db/schema";
import {
  applyImport,
  planImport,
  readAddresses,
  subscribersCsv,
} from "./subscriber-import";
import { addSubscriber, confirmedSubscriberCount } from "./subscribers";
import { testDb } from "./test-db";

const PAGE = { id: "p1", userId: "u1", isPrivate: false, viewerDomains: [] };

describe("reading addresses", () => {
  it("takes the email column of a CSV, as Statuspage exports it", () => {
    const csv = [
      "Email,Phone Number,Subscription Type",
      "Ana@Example.com,,email",
      '"bo@example.com",,email',
      ",+4512345678,sms",
      "not-an-address,,email",
      "ana@example.com,,email",
    ].join("\r\n");
    expect(readAddresses(csv)).toEqual({
      addresses: ["ana@example.com", "bo@example.com"],
      invalid: 1,
    });
  });

  it("takes a one-column CSV whose header is only email", () => {
    expect(readAddresses("email\nana@example.com\n")).toEqual({
      addresses: ["ana@example.com"],
      invalid: 0,
    });
  });

  it("takes a plain list, one per line or run together", () => {
    expect(
      readAddresses(
        "ana@example.com\n<bo@example.com>, mailto:cy@example.com; nope",
      ),
    ).toEqual({
      addresses: ["ana@example.com", "bo@example.com", "cy@example.com"],
      invalid: 1,
    });
  });
});

describe("an import", () => {
  it("adds new addresses confirmed, confirms waiting ones, and stops at the allowance", () => {
    const { db } = testDb();
    addSubscriber(db, "p1", "old@example.com", 0);
    const kept = addSubscriber(db, "p1", "done@example.com", 0);
    if (kept.status === "confirm")
      db.update(subscriber)
        .set({ confirmedAt: 1 })
        .where(eq(subscriber.token, kept.token))
        .run();
    const plan = planImport(
      db,
      PAGE,
      "old@example.com\ndone@example.com\nnew1@example.com\nnew2@example.com",
      3,
    );
    expect(plan).toMatchObject({
      add: ["new1@example.com"],
      confirm: ["old@example.com"],
      already: 1,
      noRoom: 1,
      invalid: 0,
    });
    expect(applyImport(db, "p1", plan, 5)).toBe(2);
    expect(confirmedSubscriberCount(db, "p1")).toBe(3);
  });

  it("keeps a private page's list to the people who may see it", () => {
    const { db } = testDb();
    db.insert(pageViewer)
      .values({
        id: "v1",
        pageId: "p1",
        email: "in@example.com",
        createdAt: new Date(0),
      })
      .run();
    const plan = planImport(
      db,
      { ...PAGE, isPrivate: true, viewerDomains: ["acme.test"] },
      "in@example.com\nout@example.com\nsomeone@acme.test",
      100,
    );
    expect(plan.add).toEqual(["in@example.com", "someone@acme.test"]);
    expect(plan.notAllowed).toBe(1);
  });

  it("counts what the browser left out when it read the paste first", () => {
    const { db } = testDb();
    const plan = planImport(db, PAGE, "ana@example.com\nnope", 100, {
      invalid: 3,
      cut: 5,
    });
    expect(plan).toMatchObject({
      add: ["ana@example.com"],
      invalid: 4,
      cut: 5,
    });
  });
});

describe("the export", () => {
  it("puts addresses first, names channels instead of their webhooks, and keeps formulas as text", () => {
    const csv = subscribersCsv(
      [
        {
          kind: "email",
          email: "=cmd@example.com",
          label: null,
          monitorIds: JSON.stringify(["m1"]),
          confirmedAt: Date.UTC(2026, 8, 1),
          createdAt: new Date(Date.UTC(2026, 7, 31)),
        },
        {
          kind: "discord",
          email: "https://discord.com/api/webhooks/1/secret",
          label: "Status on Discord",
          monitorIds: null,
          confirmedAt: null,
          createdAt: new Date(Date.UTC(2026, 8, 2)),
        },
      ],
      new Map([["m1", "Checkout"]]),
    );
    expect(csv.split("\r\n")).toEqual([
      "email,kind,follows,confirmed_at,created_at",
      "'=cmd@example.com,email,Checkout,2026-09-01T00:00:00.000Z,2026-08-31T00:00:00.000Z",
      "Status on Discord,discord,,,2026-09-02T00:00:00.000Z",
      "",
    ]);
    expect(csv).not.toContain("secret");
  });
});
