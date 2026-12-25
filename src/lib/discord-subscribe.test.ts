import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import { statusPage, subscriber, user } from "@/db/schema";

process.env.BETTER_AUTH_SECRET ??= "test-secret";
process.env.DISCORD_CLIENT_ID = "client-1";
process.env.DISCORD_CLIENT_SECRET = "secret-1";

const {
  addDiscordSubscriber,
  discordAuthorizeUrl,
  exchangeDiscordCode,
  readDiscordState,
  signDiscordState,
} = await import("./discord-subscribe");

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
const NOW = Date.UTC(2026, 8, 30, 12);
const HOOK = "https://discord.com/api/webhooks/555/tok";

function db() {
  return globals.__statossDb!.db;
}

function tokenAnswer(webhook: Record<string, unknown> | null, status = 200) {
  return vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(
    async () =>
      new Response(
        JSON.stringify(webhook ? { webhook } : { error: "invalid_grant" }),
        { status },
      ),
  );
}

afterEach(() => {
  vi.unstubAllEnvs();
});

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

describe("Add to Discord", () => {
  it("asks Discord for one channel's webhook, and the state comes back signed", () => {
    const state = signDiscordState({ pageId: "p1", monitorIds: ["m1"] }, NOW);
    const url = new URL(discordAuthorizeUrl(state));
    expect(url.origin + url.pathname).toBe(
      "https://discord.com/oauth2/authorize",
    );
    expect(url.searchParams.get("scope")).toBe("webhook.incoming");
    expect(url.searchParams.get("client_id")).toBe("client-1");
    expect(readDiscordState(state, NOW + 60_000)).toMatchObject({
      pageId: "p1",
      monitorIds: ["m1"],
    });
    expect(readDiscordState(state, NOW + 16 * 60_000)).toBeNull();
    expect(readDiscordState(`${state}x`, NOW)).toBeNull();
  });

  it("trades the code for the webhook, and takes nothing that is not Discord's", async () => {
    const fetchFn = tokenAnswer({ url: HOOK, guild_id: "9", channel_id: "7" });
    const install = await exchangeDiscordCode(
      "code-1",
      fetchFn as typeof fetch,
    );
    expect(install).toEqual({
      webhookUrl: HOOK,
      facts: { label: "A Discord channel", key: "9:7" },
    });
    const [, init] = fetchFn.mock.calls[0];
    expect((init?.headers as Record<string, string>).authorization).toBe(
      `Basic ${Buffer.from("client-1:secret-1").toString("base64")}`,
    );
    expect(String(init?.body)).toContain("grant_type=authorization_code");
    expect(
      await exchangeDiscordCode(
        "code-1",
        tokenAnswer({
          url: "https://evil.test/api/webhooks/1/x",
        }) as typeof fetch,
      ),
    ).toBeNull();
    expect(
      await exchangeDiscordCode("bad", tokenAnswer(null, 400) as typeof fetch),
    ).toBeNull();
  });

  it("records the channel confirmed, keeps one row for it, and stops at a full page", async () => {
    const install = {
      webhookUrl: HOOK,
      facts: { label: "A Discord channel", key: "9:7" },
    };
    const first = await addDiscordSubscriber(db(), "p1", install, [], NOW);
    expect(first.result).toBe("added");
    expect(db().select().from(subscriber).get()).toMatchObject({
      kind: "discord",
      confirmedAt: NOW,
      externalId: "9:7",
    });
    const again = await addDiscordSubscriber(
      db(),
      "p1",
      { ...install, webhookUrl: "https://discord.com/api/webhooks/556/tok2" },
      ["m1"],
      NOW,
    );
    expect(again.result).toBe("already");
    const rows = db().select().from(subscriber).all();
    expect(rows).toHaveLength(1);
    expect(rows[0].email).toBe("https://discord.com/api/webhooks/556/tok2");
    vi.stubEnv("MAX_SUBSCRIBERS", "1");
    const full = await addDiscordSubscriber(
      db(),
      "p1",
      {
        webhookUrl: "https://discord.com/api/webhooks/9/t",
        facts: { label: "x", key: "1:2" },
      },
      [],
      NOW,
    );
    expect(full).toEqual({ result: "full", token: null });
    expect(db().select().from(subscriber).all()).toHaveLength(1);
  });
});
