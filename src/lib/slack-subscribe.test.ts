import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { subscriber } from "@/db/schema";
import {
  addSlackSubscriber,
  exchangeSlackCode,
  readSlackState,
  signSlackState,
  slackAuthorizeUrl,
  slackSubscriberPayload,
} from "./slack-subscribe";
import { mailSubscribers } from "./subscribers";
import { testDb } from "./test-db";

const NOW = Date.UTC(2026, 8, 21, 12);
const INSTALL = {
  webhookUrl: "https://hooks.slack.com/services/T1/B1/secret",
  label: "#status in Acme",
  channelKey: "T1:C1",
};
const MESSAGE = {
  subject: "Example: API is down",
  heading: "API is down",
  paragraphs: ["Investigating. <b>5xx</b> from the API & the dashboard."],
  url: "https://example.example.net",
};

beforeEach(() => {
  process.env.BETTER_AUTH_SECRET = "test-secret";
  process.env.SLACK_CLIENT_ID = "id";
  process.env.SLACK_CLIENT_SECRET = "secret";
  process.env.NEXT_PUBLIC_APP_URL = "https://statoss.test";
});
afterEach(() => {
  delete process.env.SLACK_CLIENT_ID;
  delete process.env.SLACK_CLIENT_SECRET;
  delete process.env.NEXT_PUBLIC_APP_URL;
});

describe("the round trip to Slack", () => {
  it("signs the state, and refuses one that was changed or has run out", () => {
    const state = signSlackState({ pageId: "p1", monitorIds: ["m1"] }, NOW);
    expect(readSlackState(state, NOW + 60_000)).toMatchObject({
      pageId: "p1",
      monitorIds: ["m1"],
    });
    expect(readSlackState(state, NOW + 16 * 60_000)).toBeNull();
    const [payload, mac] = state.split(".");
    const forged = Buffer.from(
      JSON.stringify({ pageId: "p2", monitorIds: [], exp: NOW + 60_000 }),
    ).toString("base64url");
    expect(readSlackState(`${forged}.${mac}`, NOW)).toBeNull();
    expect(readSlackState(payload, NOW)).toBeNull();
  });

  it("carries an owner's Connect Slack for alerts, signed the same way", () => {
    const state = signSlackState(
      { purpose: "alerts", userId: "u1", pageId: null },
      NOW,
    );
    expect(readSlackState(state, NOW)).toMatchObject({
      purpose: "alerts",
      userId: "u1",
      pageId: null,
    });
    const [, mac] = state.split(".");
    const forged = Buffer.from(
      JSON.stringify({
        purpose: "alerts",
        userId: "u2",
        pageId: null,
        exp: NOW + 60_000,
      }),
    ).toString("base64url");
    expect(readSlackState(`${forged}.${mac}`, NOW)).toBeNull();
  });

  it("asks Slack for one incoming webhook and nothing else", () => {
    const url = new URL(slackAuthorizeUrl("abc"));
    expect(url.origin + url.pathname).toBe(
      "https://slack.com/oauth/v2/authorize",
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "id",
      scope: "incoming-webhook",
      redirect_uri: "https://statoss.test/api/slack/callback",
      state: "abc",
    });
  });

  it("trades the code for the channel's webhook", async () => {
    const fetchFn = vi.fn(async () =>
      Response.json({
        ok: true,
        team: { id: "T1", name: "Acme" },
        incoming_webhook: {
          url: INSTALL.webhookUrl,
          channel: "#status",
          channel_id: "C1",
        },
      }),
    );
    await expect(exchangeSlackCode("code", fetchFn)).resolves.toEqual(INSTALL);
    const refused = vi.fn(async () =>
      Response.json({ ok: false, error: "invalid_code" }),
    );
    await expect(exchangeSlackCode("code", refused)).resolves.toBeNull();
  });
});

describe("a channel as a subscriber", () => {
  it("is confirmed at once, once, and only while the page has room", async () => {
    const { db } = testDb();
    await expect(
      addSlackSubscriber(db, "p1", INSTALL, ["m1"], NOW),
    ).resolves.toBe("added");
    await expect(addSlackSubscriber(db, "p1", INSTALL, [], NOW)).resolves.toBe(
      "already",
    );
    // Slack gives the same channel a new webhook on every install.
    const again = { ...INSTALL, webhookUrl: `${INSTALL.webhookUrl}-new` };
    await expect(
      addSlackSubscriber(db, "p1", again, ["m1"], NOW),
    ).resolves.toBe("already");
    const rows = db.select().from(subscriber).all();
    expect(rows).toHaveLength(1);
    expect(rows[0].email).toBe(again.webhookUrl);
    expect(rows[0]).toMatchObject({
      kind: "slack",
      label: "#status in Acme",
      confirmedAt: NOW,
      monitorIds: '["m1"]',
    });
    vi.stubEnv("MAX_SUBSCRIBERS", "1");
    await expect(
      addSlackSubscriber(
        db,
        "p1",
        {
          ...INSTALL,
          webhookUrl: `${INSTALL.webhookUrl}2`,
          channelKey: "T1:C2",
        },
        [],
        NOW,
      ),
    ).resolves.toBe("full");
    expect(db.select().from(subscriber).all()).toHaveLength(1);
  });

  it("gets incident updates as a Slack message, and is dropped once the app is removed", async () => {
    const { db } = testDb();
    await addSlackSubscriber(db, "p1", INSTALL, [], NOW);
    const page = { id: "p1", name: "Example", url: MESSAGE.url };
    const fetchFn = vi.fn(async () => new Response("ok"));
    const send = vi.fn();
    await expect(
      mailSubscribers(page, MESSAGE, { db, fetch: fetchFn, send, now: NOW }),
    ).resolves.toBe(1);
    expect(send).not.toHaveBeenCalled();
    const [url, init] = fetchFn.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe(INSTALL.webhookUrl);
    expect(JSON.parse(String(init.body))).toEqual(
      slackSubscriberPayload(MESSAGE),
    );
    expect(slackSubscriberPayload(MESSAGE).text).toBe(
      "*API is down*\nInvestigating. &lt;b&gt;5xx&lt;/b&gt; from the API &amp; the dashboard.\n<https://example.example.net|Status page>",
    );
    const gone = vi.fn(async () => new Response("no_service", { status: 404 }));
    await mailSubscribers(page, MESSAGE, { db, fetch: gone, send, now: NOW });
    expect(db.select().from(subscriber).all()).toHaveLength(0);
  });
});
