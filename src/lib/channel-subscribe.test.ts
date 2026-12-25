import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { openDb } from "@/db";
import { statusPage, subscriber, user } from "@/db/schema";

const {
  addOwnerChannel,
  channelConfirmPayload,
  channelFacts,
  channelGone,
  channelKindOf,
  channelLimitKey,
  channelUpdatePayload,
  postToChannel,
  tellChannel,
} = await import("./channel-subscribe");

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
const NOW = Date.UTC(2026, 8, 30, 12);
const DISCORD = "https://discord.com/api/webhooks/123456789/abc-DEF_1";
const TEAMS =
  "https://prod-21.westeurope.logic.azure.com:443/workflows/0a1b/triggers/manual/paths/invoke?api-version=2016-06-01&sig=x";
const PAGE = { id: "p1", name: "Acme", url: "https://status.acme.test" };
const MESSAGE = {
  subject: "Checkout is down",
  heading: "Checkout is down",
  paragraphs: ["Payments fail **for some** cards.", "- We are on it."],
  url: "https://status.acme.test/incidents/i1",
};

function db() {
  return globals.__statossDb!.db;
}

/** A fetch that answers from a table and remembers what it was sent. */
function fakeFetch(answers: { get?: number; post?: number }) {
  const sent: Array<{ method: string; body: unknown }> = [];
  const fn = (async (_url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    sent.push({
      method,
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    if (method === "GET")
      return new Response(
        JSON.stringify({ name: "Status", guild_id: "9", channel_id: "7" }),
        { status: answers.get ?? 200 },
      );
    return new Response(null, { status: answers.post ?? 204 });
  }) as typeof fetch;
  return { fn, sent };
}

beforeEach(() => {
  globals.__statossDb = openDb(":memory:");
  db()
    .insert(user)
    .values({ id: "u1", name: "Owner", email: "owner@example.com" })
    .run();
  db()
    .insert(statusPage)
    .values({ id: "p1", userId: "u1", name: "Acme", slug: "acme" })
    .run();
});

describe("which channel a URL is", () => {
  it("knows Discord's webhooks and Teams' workflows, and nothing else", () => {
    expect(channelKindOf(DISCORD)).toBe("discord");
    expect(
      channelKindOf("https://canary.discordapp.com/api/v10/webhooks/1/tok"),
    ).toBe("discord");
    expect(channelKindOf(TEAMS)).toBe("teams");
    expect(
      channelKindOf(
        "https://default1a2b.03.environment.api.powerplatform.com:443/powerautomate/automations/direct/workflows/abc/triggers/manual/paths/invoke",
      ),
    ).toBe("teams");
    expect(
      channelKindOf("https://acme.webhook.office.com/webhookb2/abc@def/x/y"),
    ).toBe("teams");
    for (const url of [
      "http://discord.com/api/webhooks/1/tok",
      "https://discord.com/channels/1/2",
      "https://evil.com/api/webhooks/1/tok",
      "https://discord.com.evil.com/api/webhooks/1/tok",
      "https://user:pw@discord.com/api/webhooks/1/tok",
      "https://prod-1.logic.azure.com/other",
      "https://hooks.slack.com/services/T/B/x",
      "not a url",
    ])
      expect(channelKindOf(url), url).toBeNull();
  });
});

describe("what says two URLs are one channel", () => {
  it("takes a Teams workflow's signature, hashed, and ignores the rest of its query", async () => {
    const a = await channelFacts("teams", `${TEAMS}&extra=1`);
    const b = await channelFacts("teams", TEAMS);
    const other = await channelFacts("teams", TEAMS.replace("sig=x", "sig=y"));
    expect(a?.key).toBe(b?.key);
    expect(other?.key).not.toBe(b?.key);
    expect(b?.key).toMatch(/^teams:[\w-]{43}$/);
    expect(b?.key).not.toContain("sig=x");
    expect(channelLimitKey("teams", `${TEAMS}&extra=1`, a!)).toBe(
      "teams:prod-21.westeurope.logic.azure.com/workflows/0a1b/triggers/manual/paths/invoke",
    );
    // The same address spelled another way is still the same one.
    const respelled = TEAMS.replace("/workflows/0a1b/", "//Workflows/%30a1b/");
    expect(channelLimitKey("teams", respelled, a!)).toBe(
      channelLimitKey("teams", TEAMS, a!),
    );
    expect((await channelFacts("teams", respelled))?.key).toBe(b?.key);
    // A second signature in the query makes a different key, not a match.
    expect((await channelFacts("teams", `${TEAMS}&sig=other`))?.key).not.toBe(
      b?.key,
    );
  });
});

describe("what a channel is sent", () => {
  it("puts an update in a Discord embed that pings nobody and escapes markup", () => {
    const payload = channelUpdatePayload("discord", MESSAGE, "https://u") as {
      allowed_mentions: unknown;
      embeds: Array<{ title: string; url: string; description: string }>;
    };
    expect(payload.allowed_mentions).toEqual({ parse: [] });
    expect(payload.embeds[0].title).toBe("Checkout is down");
    expect(payload.embeds[0].url).toBe(MESSAGE.url);
    expect(payload.embeds[0].description).toBe(
      [
        "Payments fail \\*\\*for some\\*\\* cards.",
        "\\- We are on it.",
        `[Status page](${MESSAGE.url}) · [Stop these updates](https://u)`,
      ].join("\n\n"),
    );
  });

  it("puts an update in an Adaptive Card for Teams, with its links as buttons", () => {
    const payload = channelUpdatePayload("teams", MESSAGE, "https://u") as {
      attachments: Array<{
        contentType: string;
        content: {
          body: Array<{ type: string; inlines: Array<{ text: string }> }>;
          actions: Array<{ title: string; url: string }>;
        };
      }>;
    };
    const card = payload.attachments[0];
    expect(card.contentType).toBe("application/vnd.microsoft.card.adaptive");
    // Text runs, which show Markdown as written.
    expect(card.content.body.map((b) => b.type)).toEqual([
      "RichTextBlock",
      "RichTextBlock",
      "RichTextBlock",
    ]);
    expect(card.content.body.map((b) => b.inlines[0].text)).toEqual([
      "Checkout is down",
      ...MESSAGE.paragraphs,
    ]);
    expect(card.content.actions).toEqual([
      { type: "Action.OpenUrl", title: "Status page", url: MESSAGE.url },
      { type: "Action.OpenUrl", title: "Stop these updates", url: "https://u" },
    ]);
  });

  it("asks a pasted channel to confirm", () => {
    const payload = channelConfirmPayload("discord", PAGE, "https://c") as {
      embeds: Array<{ title: string; description: string }>;
    };
    expect(payload.embeds[0].title).toBe("Get updates from Acme here?");
    expect(payload.embeds[0].description).toContain("[Confirm](https://c)");
  });
});

describe("posting", () => {
  it("says a deleted webhook or workflow is gone, and anything else may pass", async () => {
    expect(channelGone("discord", 404)).toBe(true);
    expect(channelGone("discord", 401)).toBe(true);
    expect(channelGone("discord", 429)).toBe(false);
    expect(channelGone("teams", 404)).toBe(true);
    expect(channelGone("teams", 400)).toBe(false);
    const gone = await postToChannel(
      "discord",
      DISCORD,
      {},
      fakeFetch({ post: 404 }).fn,
    );
    expect(gone).toMatchObject({ ok: false, gone: true });
    const busy = await postToChannel(
      "discord",
      DISCORD,
      {},
      fakeFetch({ post: 429 }).fn,
    );
    expect(busy).toMatchObject({ ok: false, gone: false });
    const sent = await postToChannel(
      "teams",
      TEAMS,
      {},
      fakeFetch({ post: 202 }).fn,
    );
    expect(sent).toEqual({ ok: true });
  });

  it("tells a channel what changed, and never an address", async () => {
    const line = "This channel gets no more updates from this page.";
    const discord = fakeFetch({});
    await tellChannel(
      { kind: "discord", email: DISCORD },
      PAGE,
      line,
      discord.fn,
    );
    expect(JSON.stringify(discord.sent)).toContain(line);
    const slack = fakeFetch({});
    await tellChannel(
      { kind: "slack", email: "https://hooks.slack.com/services/x" },
      { ...PAGE, name: "Acme <!channel>" },
      line,
      slack.fn,
    );
    expect(slack.sent).toEqual([
      {
        method: "POST",
        body: { text: `*Updates from Acme &lt;!channel&gt;*\n${line}` },
      },
    ]);
    const mail = fakeFetch({});
    await tellChannel(
      { kind: "email", email: "a@b.test" },
      PAGE,
      line,
      mail.fn,
    );
    expect(mail.sent).toEqual([]);
  });
});

describe("the owner adding a channel", () => {
  const add = (
    url: string,
    kind: "discord" | "teams",
    fetchFn: typeof fetch,
    cap = 10,
  ) =>
    addOwnerChannel(
      db(),
      { page: PAGE, kind, url, monitorIds: [], now: NOW, cap, confirmed: 0 },
      fetchFn,
    );

  it("confirms it at once, named after the webhook, and says so in the channel", async () => {
    const { fn, sent } = fakeFetch({});
    const added = await add(DISCORD, "discord", fn);
    expect(added).toMatchObject({ ok: true, label: "Status on Discord" });
    const row = db().select().from(subscriber).get()!;
    expect(row).toMatchObject({
      kind: "discord",
      email: DISCORD,
      label: "Status on Discord",
      externalId: "9:7",
      confirmedAt: NOW,
    });
    expect(sent.map((s) => s.method)).toEqual(["GET", "POST"]);
    expect(await add(DISCORD, "discord", fn)).toEqual({
      error: "That channel is already on the list.",
    });
  });

  it("keeps nothing when the channel does not take the message", async () => {
    const added = await add(TEAMS, "teams", fakeFetch({ post: 400 }).fn);
    expect(added).toEqual({
      error: "Teams did not take the message (answered 400). Check the URL.",
    });
    expect(db().select().from(subscriber).all()).toEqual([]);
  });

  it("refuses a webhook Discord does not know, and a full list", async () => {
    expect(await add(DISCORD, "discord", fakeFetch({ get: 404 }).fn)).toEqual({
      error: "Discord does not know that webhook.",
    });
    expect(await add(DISCORD, "discord", fakeFetch({}).fn, 0)).toMatchObject({
      error: expect.stringContaining("The list is full at 0"),
    });
    expect(
      db().select().from(subscriber).where(eq(subscriber.pageId, "p1")).all(),
    ).toEqual([]);
  });
});
