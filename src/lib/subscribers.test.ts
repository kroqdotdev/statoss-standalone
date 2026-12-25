import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pageAsset, subscriber } from "@/db/schema";
import type { Mail } from "./mail";
import {
  addSubscriber,
  addWebhookSubscriber,
  confirmSubscriber,
  confirmedSubscriberCount,
  mailSubscribers,
  pruneUnconfirmedSubscribers,
  removeSubscriber,
  signSubscriberWebhook,
  subscriberLinks,
  subscriberMonitorIds,
  wantsIncident,
  refusedForGood,
} from "./subscribers";
import { testDb } from "./test-db";

const page = { id: "p1", name: "Example", url: "https://example.example.net" };

beforeEach(() => vi.stubEnv("MAIL_FROM", "status@example.net"));
afterEach(() => vi.unstubAllEnvs());

describe("subscribers", () => {
  it("adds, confirms and removes an address by token", () => {
    const { db } = testDb();
    const added = addSubscriber(db, "p1", " Someone@Example.com ", 1000);
    expect(added.status).toBe("confirm");
    if (added.status !== "confirm") throw new Error("unreachable");
    expect(confirmedSubscriberCount(db, "p1")).toBe(0);
    // A second try within ten minutes is not resent.
    expect(addSubscriber(db, "p1", "someone@example.com", 2000)).toEqual({
      status: "already",
    });
    expect(confirmSubscriber(db, "nope", 3000)).toBeNull();
    expect(confirmSubscriber(db, added.token, 3000)).toBe("p1");
    expect(confirmedSubscriberCount(db, "p1")).toBe(1);
    expect(addSubscriber(db, "p1", "someone@example.com", 999_999)).toEqual({
      status: "already",
    });
    expect(removeSubscriber(db, added.token)).toBe("p1");
    expect(removeSubscriber(db, added.token)).toBeNull();
    expect(confirmedSubscriberCount(db, "p1")).toBe(0);
  });

  it("builds the confirm link under the page, and the unsubscribe and manage links on the app", () => {
    process.env.NEXT_PUBLIC_APP_URL = "https://statoss.example";
    expect(subscriberLinks("https://acme.example.net/", "t")).toEqual({
      confirm: "https://acme.example.net/confirm?token=t",
      unsubscribe: "https://statoss.example/unsubscribe?token=t",
      manage: "https://statoss.example/subscription?token=t",
    });
    delete process.env.NEXT_PUBLIC_APP_URL;
  });

  it("mails confirmed addresses only, with an unsubscribe link and header", async () => {
    const { db } = testDb();
    const a = addSubscriber(db, "p1", "a@example.com", 0);
    addSubscriber(db, "p1", "b@example.com", 0);
    if (a.status !== "confirm") throw new Error("unreachable");
    confirmSubscriber(db, a.token, 1);
    const send = vi.fn<(mail: Mail) => Promise<void>>().mockResolvedValue();
    const sent = await mailSubscribers(
      page,
      { subject: "Hi", heading: "Hi", paragraphs: ["Body"], url: page.url },
      { send, db },
    );
    expect(sent).toBe(1);
    const mail = send.mock.calls[0][0];
    expect(mail.to).toBe("a@example.com");
    expect(mail.listUnsubscribe).toBe(
      `http://localhost:3000/unsubscribe?token=${a.token}`,
    );
    expect(mail.text).toContain("Unsubscribe:");
    expect(mail.text).toContain(
      `Change what you get: http://localhost:3000/subscription?token=${a.token}`,
    );
    expect(mail.html).toContain(">Change what you get</a>");
  });

  it("comes from the page, names it, and shows its logo when a mail can", async () => {
    const { db } = testDb();
    const a = addSubscriber(db, "p1", "a@example.com", 0);
    if (a.status !== "confirm") throw new Error("unreachable");
    confirmSubscriber(db, a.token, 1);
    const send = vi.fn<(mail: Mail) => Promise<void>>().mockResolvedValue();
    const message = {
      subject: "Hi",
      heading: "Hi",
      paragraphs: ["Body"],
      url: page.url,
    };
    await mailSubscribers(page, message, { send, db });
    let mail = send.mock.calls[0][0];
    expect(mail.from).toBe('"Example status" <status@example.net>');
    expect(mail.text).toContain("You subscribed on the Example status page.");
    expect(mail.html).toContain(">Example</p>");
    expect(mail.html).not.toContain("statoss-mark");
    db.insert(pageAsset)
      .values({
        pageId: "p1",
        kind: "logo",
        contentType: "image/png",
        data: Buffer.from("png"),
        updatedAt: 42,
      })
      .run();
    await mailSubscribers(page, message, { send, db });
    mail = send.mock.calls[1][0];
    expect(mail.html).toContain(
      'src="https://example.example.net/logo?v=42" height="32" alt="Example"',
    );
  });

  it("drops an address after three refused sends", async () => {
    const { db } = testDb();
    const a = addSubscriber(db, "p1", "a@example.com", 0);
    if (a.status !== "confirm") throw new Error("unreachable");
    confirmSubscriber(db, a.token, 1);
    const refused = Object.assign(new Error("550 no such user"), {
      responseCode: 550,
    });
    const send = vi
      .fn<(mail: Mail) => Promise<void>>()
      .mockRejectedValue(refused);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const message = {
      subject: "x",
      heading: "x",
      paragraphs: [],
      url: page.url,
    };
    await mailSubscribers(page, message, { send, db });
    await mailSubscribers(page, message, { send, db });
    expect(db.select().from(subscriber).all()[0].failures).toBe(2);
    await mailSubscribers(page, message, { send, db });
    expect(db.select().from(subscriber).all()).toHaveLength(0);
    errorSpy.mockRestore();
  });

  it("does not count a timeout or a mail outage against the address", async () => {
    const { db } = testDb();
    const a = addSubscriber(db, "p1", "a@example.com", 0);
    if (a.status !== "confirm") throw new Error("unreachable");
    confirmSubscriber(db, a.token, 1);
    const send = vi
      .fn<(mail: Mail) => Promise<void>>()
      .mockRejectedValueOnce(new Error("connect ETIMEDOUT"))
      .mockRejectedValueOnce(
        Object.assign(new Error("451 try later"), { responseCode: 451 }),
      )
      .mockRejectedValueOnce(new Error("SMTP is not configured"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const message = {
      subject: "x",
      heading: "x",
      paragraphs: [],
      url: page.url,
    };
    for (let i = 0; i < 3; i++)
      await mailSubscribers(page, message, { send, db });
    expect(db.select().from(subscriber).all()[0].failures).toBe(0);
    errorSpy.mockRestore();
    expect(refusedForGood(new Error("answered 404"))).toBe(true);
    expect(refusedForGood(new Error("answered 503"))).toBe(false);
  });
});

describe("who hears what", () => {
  it("filters by the monitors a subscriber chose", () => {
    expect(wantsIncident({ monitorIds: null }, ["m1"])).toBe(true);
    expect(wantsIncident({ monitorIds: '["m1"]' }, ["m1", "m2"])).toBe(true);
    expect(wantsIncident({ monitorIds: '["m1"]' }, ["m2"])).toBe(false);
    // An incident on the whole page reaches everyone.
    expect(wantsIncident({ monitorIds: '["m1"]' }, [])).toBe(true);
    expect(wantsIncident({ monitorIds: "broken" }, ["m2"])).toBe(true);
  });

  it("stores the visitor's choice and skips them for other monitors", async () => {
    const { db } = testDb();
    const a = addSubscriber(db, "p1", "a@example.com", 0, ["m1"]);
    if (a.status !== "confirm") throw new Error("unreachable");
    confirmSubscriber(db, a.token, 1);
    expect(subscriberMonitorIds(db.select().from(subscriber).all()[0])).toEqual(
      ["m1"],
    );
    const send = vi.fn<(mail: Mail) => Promise<void>>().mockResolvedValue();
    const message = {
      subject: "x",
      heading: "x",
      paragraphs: [],
      url: page.url,
    };
    expect(
      await mailSubscribers(page, message, { send, db, monitorIds: ["m2"] }),
    ).toBe(0);
    expect(
      await mailSubscribers(page, message, { send, db, monitorIds: ["m1"] }),
    ).toBe(1);
  });

  it("posts signed JSON to webhook subscribers", async () => {
    const { db } = testDb();
    const row = addWebhookSubscriber(
      db,
      "p1",
      "https://example.com/hook",
      [],
      5,
    );
    expect(row?.kind).toBe("webhook");
    expect(row?.confirmedAt).toBe(5);
    // The same URL twice is refused.
    expect(
      addWebhookSubscriber(db, "p1", "https://example.com/hook", [], 6),
    ).toBeNull();
    const fetchFn = vi.fn(
      async () => new Response("ok", { status: 200 }),
    ) as unknown as typeof fetch;
    const send = vi.fn<(mail: Mail) => Promise<void>>().mockResolvedValue();
    const message = {
      subject: "Acme: API down",
      heading: "API down",
      paragraphs: ["Looking into it."],
      url: page.url,
    };
    const sent = await mailSubscribers(page, message, {
      send,
      fetch: fetchFn,
      db,
      now: 99,
    });
    expect(sent).toBe(1);
    expect(send).not.toHaveBeenCalled();
    const [url, init] = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock
      .calls[0] as [string, RequestInit];
    expect(url).toBe("https://example.com/hook");
    const body = String(init.body);
    expect(JSON.parse(body)).toMatchObject({
      event: "incident-update",
      subject: "Acme: API down",
      at: 99,
    });
    const headers = init.headers as Record<string, string>;
    expect(headers["x-statoss-signature"]).toBe(
      signSubscriberWebhook(row?.secret ?? "", body),
    );
  });
});

describe("channels", () => {
  it("posts to a Discord channel, and drops it once the webhook is deleted", async () => {
    const { db } = testDb();
    db.insert(subscriber)
      .values({
        id: "d1",
        pageId: "p1",
        kind: "discord",
        email: "https://discord.com/api/webhooks/1/tok",
        label: "Status on Discord",
        token: "tok-d1",
        confirmedAt: 1,
      })
      .run();
    const message = {
      subject: "Acme: API down",
      heading: "API down",
      paragraphs: ["Looking into it."],
      url: page.url,
    };
    let status = 204;
    const fetchFn = vi.fn(
      async () => new Response(null, { status }),
    ) as unknown as typeof fetch;
    const sent = await mailSubscribers(page, message, { fetch: fetchFn, db });
    expect(sent).toBe(1);
    const [, init] = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock
      .calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as {
      embeds: Array<{ title: string; description: string }>;
    };
    expect(body.embeds[0].title).toBe("API down");
    expect(body.embeds[0].description).toContain("[Stop these updates](http");
    status = 404;
    expect(await mailSubscribers(page, message, { fetch: fetchFn, db })).toBe(
      0,
    );
    expect(db.select().from(subscriber).all()).toEqual([]);
  });
});

describe("housekeeping", () => {
  it("counts only confirmed addresses against the cap and forgets stale sign-ups", () => {
    const { db } = testDb();
    const DAY = 24 * 60 * 60_000;
    const a = addSubscriber(db, "p1", "a@example.com", 0);
    addSubscriber(db, "p1", "b@example.com", 0);
    if (a.status !== "confirm") throw new Error("unreachable");
    confirmSubscriber(db, a.token, 1000);
    expect(pruneUnconfirmedSubscribers(db, 6 * DAY)).toBe(0);
    expect(pruneUnconfirmedSubscribers(db, 8 * DAY)).toBe(1);
    expect(
      db
        .select()
        .from(subscriber)
        .all()
        .map((r) => r.email),
    ).toEqual(["a@example.com"]);
  });
});
