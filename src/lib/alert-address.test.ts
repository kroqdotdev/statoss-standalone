import { describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { alertDestination } from "@/db/schema";
import {
  alertAddressByToken,
  confirmAlertAddress,
  sendAlertAddressLink,
} from "./alert-address";
import { addDestination, tickDestination } from "./alert-destinations";
import { alertAddressEmail } from "./emails/account";
import { testDb } from "./test-db";

const SOURCE = { pages: ["Acme"], ownerEmail: "owner@example.com" };

describe("the confirmation link", () => {
  it("lets the address take alerts once, and only with its token", () => {
    const { db } = testDb();
    const { row } = addDestination(
      db,
      "u1",
      { kind: "email", target: "ops@example.com" },
      1000,
    );
    tickDestination(db, "p1", row.id);
    expect(row.confirmedAt).toBeNull();
    const token = row.token!;
    expect(confirmAlertAddress(db, "wrong")).toBeNull();
    expect(alertAddressByToken(db, token)).toMatchObject({
      address: "ops@example.com",
      pages: ["Example"],
      ownerEmail: "owner@example.com",
    });
    expect(confirmAlertAddress(db, token, 2000)).toMatchObject({
      address: "ops@example.com",
    });
    const saved = db
      .select()
      .from(alertDestination)
      .where(eq(alertDestination.id, row.id))
      .get()!;
    expect(saved.confirmedAt?.getTime()).toBe(2000);
    expect(saved.token).toBeNull();
    expect(confirmAlertAddress(db, token)).toBeNull();
  });

  it("is sent a few times an hour at most", async () => {
    const send = vi.fn(async () => {});
    const t = Date.UTC(2026, 8, 27, 0);
    const results = [];
    for (let i = 0; i < 4; i++)
      results.push(
        await sendAlertAddressLink(
          SOURCE,
          "limit@example.com",
          "tok",
          "u1",
          send,
          t + i,
        ),
      );
    expect(results).toEqual([true, true, true, false]);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("names the pages that would send there, or the account when none does", () => {
    expect(alertAddressEmail(SOURCE, "https://x").text).toContain(
      "The owner of the status page Acme on StatOSS wants its down, slow and recovery alerts sent to this address.",
    );
    expect(
      alertAddressEmail(
        { pages: ["Acme", "Northwind"], ownerEmail: "o@x.test" },
        "https://x",
      ).text,
    ).toContain("status pages Acme and Northwind on StatOSS wants their");
    expect(
      alertAddressEmail({ pages: [], ownerEmail: "o@x.test" }, "https://x")
        .text,
    ).toContain("The StatOSS account o@x.test wants");
  });
});

describe("alert address links per account", () => {
  it("go out five a day from one account, whatever the addresses", async () => {
    const send = vi.fn(async () => {});
    const t = Date.UTC(2026, 8, 28, 0);
    let sent = 0;
    for (let i = 0; i < 8; i++)
      if (
        await sendAlertAddressLink(
          SOURCE,
          `n${i}@example.com`,
          "tok",
          "u9",
          send,
          t + i,
        )
      )
        sent++;
    expect(sent).toBe(5);
  });
});
