import { describe, expect, it, vi } from "vitest";
import { MailOffError } from "./mail-off";
import {
  addDestination,
  pageDestinations,
  pageTicked,
  setPageTicks,
} from "./alert-destinations";
import { sendAlerts, type AlertEvent } from "./alerts";
import { recordAlertResults } from "./scheduler";
import {
  BACKOFF_MS,
  dueDeliveries,
  listDeliveries,
  pruneDeliveries,
  recordDelivery,
  refusedForGood,
  settleDelivery,
} from "./deliveries";
import {
  addSubscriber,
  confirmSubscriber,
  mailSubscribers,
} from "./subscribers";
import { testDb } from "./test-db";

const page = { id: "p1", name: "Example", url: "https://example.example.net" };

const input = {
  pageId: "p1",
  kind: "alert" as const,
  channel: "slack",
  target: "hooks.slack.com",
  event: "down",
  subject: "Example is down",
  payload: { event: { kind: "down" } },
};

describe("the delivery record", () => {
  it("tells a refusal from a send that did not get through", () => {
    expect(refusedForGood(new Error("hooks.slack.com answered 404"))).toBe(
      true,
    );
    expect(refusedForGood(new Error("hooks.slack.com answered 503"))).toBe(
      false,
    );
    expect(refusedForGood(new Error("answered 429"))).toBe(false);
    expect(refusedForGood(new MailOffError())).toBe(true);
    expect(refusedForGood(new Error("fetch failed"))).toBe(false);
    // With what the other side said about it.
    expect(
      refusedForGood(
        new Error("api.telegram.org answered 400: Bad Request: chat not found"),
      ),
    ).toBe(true);
    expect(
      refusedForGood(new Error("api.telegram.org answered 429: retry after 5")),
    ).toBe(false);
    const smtp = Object.assign(new Error("no such user"), {
      responseCode: 550,
    });
    expect(refusedForGood(smtp)).toBe(true);
    const busy = Object.assign(new Error("try later"), { responseCode: 451 });
    expect(refusedForGood(busy)).toBe(false);
  });

  it("records sent, failed and queued, and retries with backoff", () => {
    const { db } = testDb();
    expect(recordDelivery(db, input, { ok: true }, 1000)).toBe("sent");
    expect(
      recordDelivery(
        db,
        input,
        { ok: false, error: new Error("hooks.slack.com answered 404") },
        1000,
      ),
    ).toBe("failed");
    expect(
      recordDelivery(
        db,
        input,
        { ok: false, error: new Error("fetch failed") },
        1000,
      ),
    ).toBe("queued");
    // Not due until the first backoff has passed.
    expect(dueDeliveries(db, 1000 + BACKOFF_MS[0] - 1)).toHaveLength(0);
    const [due] = dueDeliveries(db, 1000 + BACKOFF_MS[0]);
    expect(due.attempts).toBe(1);
    expect(JSON.parse(due.payload ?? "")).toEqual(input.payload);
    // Still not through: queued again, later.
    const at2 = 1000 + BACKOFF_MS[0];
    expect(
      settleDelivery(db, due, { ok: false, error: new Error("timeout") }, at2),
    ).toBe("queued");
    const [again] = dueDeliveries(db, at2 + BACKOFF_MS[1]);
    expect(again.attempts).toBe(2);
    // Through on the third try.
    expect(settleDelivery(db, again, { ok: true }, at2 + BACKOFF_MS[1])).toBe(
      "sent",
    );
    expect(dueDeliveries(db, 10_000_000)).toHaveLength(0);
    const rows = listDeliveries(db, "p1", "alert");
    expect(rows.map((r) => r.status).sort()).toEqual([
      "failed",
      "sent",
      "sent",
    ]);
    expect(rows.every((r) => r.payload === null)).toBe(true);
  });

  it("gives up after the tries are used up, and at a refusal", () => {
    const { db } = testDb();
    recordDelivery(db, input, { ok: false, error: new Error("x") }, 0);
    let row = dueDeliveries(db, BACKOFF_MS[0])[0];
    let now = BACKOFF_MS[0];
    for (let i = 1; i < BACKOFF_MS.length; i++) {
      expect(
        settleDelivery(db, row, { ok: false, error: new Error("x") }, now),
      ).toBe("queued");
      now += BACKOFF_MS[i];
      row = dueDeliveries(db, now)[0];
    }
    expect(
      settleDelivery(db, row, { ok: false, error: new Error("x") }, now),
    ).toBe("failed");
    recordDelivery(db, input, { ok: false, error: new Error("x") }, now);
    row = dueDeliveries(db, now + BACKOFF_MS[0])[0];
    expect(
      settleDelivery(
        db,
        row,
        { ok: false, error: new Error("answered 410") },
        now + BACKOFF_MS[0],
      ),
    ).toBe("failed");
    expect(pruneDeliveries(db, now + 100 * 24 * 3_600_000)).toBe(2);
  });

  it("puts every subscriber send on the record", async () => {
    const { db } = testDb();
    const added = addSubscriber(db, "p1", "a@example.com", 1000);
    if (added.status !== "confirm") throw new Error("unreachable");
    confirmSubscriber(db, added.token, 2000);
    const send = async () => {
      throw Object.assign(new Error("greylisted"), { responseCode: 451 });
    };
    await mailSubscribers(
      page,
      { subject: "Down", heading: "Down", paragraphs: [], url: page.url },
      { send, db, now: 5000 },
    );
    const [row] = listDeliveries(db, "p1", "subscriber");
    expect(row.status).toBe("queued");
    expect(row.target).toBe("a@example.com");
    expect(row.answer).toBe("greylisted");
    expect(dueDeliveries(db, 5000 + BACKOFF_MS[0])).toHaveLength(1);
  });
});

describe("claiming due rows", () => {
  it("does not hand the same row to two ticks", () => {
    const { db } = testDb();
    recordDelivery(db, input, { ok: false, error: new Error("x") }, 0);
    const at = BACKOFF_MS[0];
    expect(dueDeliveries(db, at)).toHaveLength(1);
    // The next tick, a minute on, sees nothing while the first is still sending.
    expect(dueDeliveries(db, at + 60_000)).toHaveLength(0);
  });
});

describe("a destination's token", () => {
  it("stays off the record, sent or refused", async () => {
    const BOT = "110201543:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw";
    const APP = "azGDORePK8gMaC0QOYAMyEEuzJnyUi";
    const { db } = testDb();
    const ids = [
      addDestination(
        db,
        "u1",
        { kind: "telegram", target: "-1001234567890", secret: BOT },
        1,
      ).row.id,
      addDestination(
        db,
        "u1",
        {
          kind: "pushover",
          target: "uQiRzpo4DXghDmr9QzzfQu27cmVRsG",
          secret: APP,
        },
        2,
      ).row.id,
    ];
    setPageTicks(db, "u1", "p1", ids);
    const destinations =
      pageDestinations(
        { alertsEnabled: true, alertOwnerEmail: false },
        "owner@example.com",
        pageTicked(db, "p1"),
      ) ?? [];
    const event: AlertEvent = {
      kind: "went-down",
      page: "Example",
      monitor: "Main site",
      monitorId: "m1",
      url: "https://example.com",
      pageUrl: "https://example.example.net",
      now: 1_000,
    };
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const answer of [
      () => Response.json({ ok: true, status: 1 }),
      // An answer that repeats what it was sent.
      () =>
        Response.json(
          { description: `no bot ${BOT}`, errors: [`token ${APP} is invalid`] },
          { status: 400 },
        ),
    ]) {
      const results = await sendAlerts(destinations, event, {
        send: async () => {},
        fetch: (async () => answer()) as unknown as typeof fetch,
      });
      recordAlertResults(db, "p1", destinations, event, results, 1_000);
    }
    errorSpy.mockRestore();
    const rows = listDeliveries(db, "p1", "alert");
    expect(rows.map((r) => [r.channel, r.target, r.status]).sort()).toEqual([
      ["pushover", "user key ending VRsG", "failed"],
      ["pushover", "user key ending VRsG", "sent"],
      ["telegram", "chat -1001234567890", "failed"],
      ["telegram", "chat -1001234567890", "sent"],
    ]);
    const record = JSON.stringify(rows);
    expect(record).not.toContain(BOT);
    expect(record).not.toContain(APP);
    expect(record).toContain("[token]");
  });
});
