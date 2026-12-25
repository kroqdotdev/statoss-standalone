import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { openDb } from "@/db";
import { statusPage, subscriber, user } from "@/db/schema";
import type { PageWithMonitors } from "./status-data";

// Mail is caught rather than sent.
const sendSubscriberMail = vi.fn();
vi.mock("./mail", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./mail")>()),
  sendSubscriberMail: (mail: unknown) => sendSubscriberMail(mail),
}));

// Add to Discord is set up, and goes nowhere real.
vi.mock("./discord-subscribe", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./discord-subscribe")>()),
  discordSubscribeEnabled: () => true,
  signDiscordState: () => "state",
  discordAuthorizeUrl: (state: string) =>
    `https://discord.test/authorize?state=${state}`,
}));

const {
  OAUTH_TRIPS,
  SIGNUPS_PER_VISITOR,
  SIGNUPS_PER_VISITOR_ALL,
  channelSubscribeResponse,
  confirmResponse,
  discordStartResponse,
  subscribeResponse,
} = await import("./page-routes");

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
const BASE = "https://example.example.net";

/** A fresh page for each test, so the limiter's buckets do not carry over. */
let pageId = 0;
function newPage(): PageWithMonitors {
  const id = `page-${++pageId}`;
  const db = globals.__statossDb!.db;
  db.insert(statusPage)
    .values({ id, userId: "u1", name: "Example", slug: id })
    .run();
  const row = db.select().from(statusPage).where(eq(statusPage.id, id)).get()!;
  return { ...row, monitors: [] };
}

function signUp(
  page: PageWithMonitors,
  email: string,
  ip: string,
  turnstile?: string,
) {
  const form = new FormData();
  form.set("email", email);
  if (turnstile !== undefined) form.set("turnstile", turnstile);
  return subscribeResponse(
    { page, base: BASE },
    new Request(`${BASE}/subscribe`, {
      method: "POST",
      body: form,
      headers: { "x-forwarded-for": ip },
    }),
  );
}

/** The notice the redirect carries back to the page. */
async function notice(response: Promise<Response>): Promise<string | null> {
  const location = (await response).headers.get("location") ?? "";
  return new URL(location).searchParams.get("subscribe");
}

function addresses(page: PageWithMonitors): number {
  return globals
    .__statossDb!.db.select()
    .from(subscriber)
    .where(eq(subscriber.pageId, page.id))
    .all().length;
}

beforeEach(() => {
  // Email subscribers need a server that sends mail.
  vi.stubEnv("SMTP_HOST", "smtp.example.com");
  const handle = openDb(":memory:");
  globals.__statossDb = handle;
  handle.db
    .insert(user)
    .values({ id: "u1", name: "Owner", email: "owner@example.com" })
    .run();
  sendSubscriberMail.mockReset();
  sendSubscriberMail.mockResolvedValue(undefined);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-09-24T12:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("subscribe limits", () => {
  it("sends one visitor five confirmations in ten minutes, then none", async () => {
    const page = newPage();
    for (let i = 0; i < SIGNUPS_PER_VISITOR.limit; i++)
      expect(
        await notice(signUp(page, `a${i}@example.com`, "203.0.113.5")),
      ).toBe("sent");
    expect(sendSubscriberMail).toHaveBeenCalledTimes(5);
    expect(await notice(signUp(page, "extra@example.com", "203.0.113.5"))).toBe(
      "wait",
    );
    expect(sendSubscriberMail).toHaveBeenCalledTimes(5);
    expect(addresses(page)).toBe(5);
    // Another visitor is not held up.
    expect(await notice(signUp(page, "b@example.com", "198.51.100.7"))).toBe(
      "sent",
    );
    // Ten minutes on, the first visitor may sign up again.
    vi.setSystemTime(Date.now() + SIGNUPS_PER_VISITOR.windowMs);
    expect(await notice(signUp(page, "extra@example.com", "203.0.113.5"))).toBe(
      "sent",
    );
    expect(sendSubscriberMail).toHaveBeenCalledTimes(7);
  });

  it("takes as many visitors as come on one page, each held to their own limit", async () => {
    const page = newPage();
    // One visitor tries ten times; five get through, five are held up.
    for (let i = 0; i < 10; i++)
      await signUp(page, `busy${i}@example.com`, "203.0.113.50");
    // Two hundred others in the same hour all get their confirmation.
    for (let i = 0; i < 200; i++)
      expect(
        await notice(
          signUp(page, `v${i}@example.com`, `10.0.${i >> 7}.${i & 127}`),
        ),
      ).toBe("sent");
    expect(sendSubscriberMail).toHaveBeenCalledTimes(205);
  });

  it("counts an IPv6 visitor by their /64", async () => {
    const page = newPage();
    for (let i = 1; i <= SIGNUPS_PER_VISITOR.limit; i++)
      expect(
        await notice(signUp(page, `six${i}@example.com`, `2001:db8:1:2::${i}`)),
      ).toBe("sent");
    expect(
      await notice(signUp(page, "six@example.com", "2001:db8:1:2:ffff::9")),
    ).toBe("wait");
    expect(
      await notice(signUp(page, "six@example.com", "2001:db8:1:3::1")),
    ).toBe("sent");
  });

  it("holds one visitor to ten sign-ups an hour across every page", async () => {
    for (let i = 0; i < SIGNUPS_PER_VISITOR_ALL.limit; i++)
      expect(
        await notice(signUp(newPage(), `all${i}@example.com`, "192.0.2.44")),
      ).toBe("sent");
    expect(
      await notice(signUp(newPage(), "more@example.com", "192.0.2.44")),
    ).toBe("wait");
  });

  it("sends one address three confirmations an hour, whatever the page or visitor", async () => {
    for (let i = 0; i < 4; i++)
      expect(
        await notice(
          signUp(newPage(), "target@example.com", `192.0.2.${60 + i}`),
        ),
      ).toBe("sent");
    expect(sendSubscriberMail).toHaveBeenCalledTimes(3);
    vi.setSystemTime(Date.now() + 60 * 60_000);
    await notice(signUp(newPage(), "Target@Example.com", "192.0.2.70"));
    expect(sendSubscriberMail).toHaveBeenCalledTimes(4);
  });

  it("has no ceiling across all pages", async () => {
    // A day of its own, clear of the other tests' sign-ups.
    vi.setSystemTime(new Date("2026-10-01T12:00:00Z"));
    const pages = [newPage(), newPage(), newPage()];
    for (let i = 0; i < 150; i++)
      expect(
        await notice(
          signUp(
            pages[i % 3],
            `day${i}@example.com`,
            `10.1.${i >> 8}.${i & 255}`,
          ),
        ),
      ).toBe("sent");
  });

  it("does not count a malformed address", async () => {
    const page = newPage();
    for (let i = 0; i < 10; i++)
      expect(await notice(signUp(page, "not an address", "203.0.113.9"))).toBe(
        "address",
      );
    expect(await notice(signUp(page, "real@example.com", "203.0.113.9"))).toBe(
      "sent",
    );
  });
});

describe("the browser check on the subscribe box", () => {
  beforeEach(() => {
    process.env.TURNSTILE_SITE_KEY = "site";
    process.env.TURNSTILE_SECRET_KEY = "secret";
  });
  afterEach(() => {
    delete process.env.TURNSTILE_SITE_KEY;
    delete process.env.TURNSTILE_SECRET_KEY;
    vi.unstubAllGlobals();
  });

  it("turns away a sign-up without a good token, and lets one through with it", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const token = new URLSearchParams(String(init?.body)).get("response");
        return Response.json({ success: token === "good" });
      }),
    );
    expect(
      await notice(signUp(newPage(), "c1@example.com", "192.0.2.80")),
    ).toBe("check");
    expect(
      await notice(signUp(newPage(), "c2@example.com", "192.0.2.81", "bad")),
    ).toBe("check");
    expect(
      await notice(signUp(newPage(), "c3@example.com", "192.0.2.82", "good")),
    ).toBe("sent");
    expect(sendSubscriberMail).toHaveBeenCalledTimes(1);
  });

  it("lets sign-ups through while Cloudflare cannot be asked", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    expect(
      await notice(signUp(newPage(), "c4@example.com", "192.0.2.83", "any")),
    ).toBe("sent");
  });
});

describe("the confirm link", () => {
  it("shows a button on GET and confirms only when it is pressed", async () => {
    const page = newPage();
    await signUp(page, "reader@example.com", "203.0.113.9");
    const row = globals.__statossDb!.db.select().from(subscriber).get()!;
    const url = `${BASE}/confirm?token=${row.token}`;
    const shown = await confirmResponse({ page, base: BASE }, new Request(url));
    expect(shown.status).toBe(200);
    const html = await shown.text();
    expect(html).toContain("Get updates from Example?");
    expect(html).toContain("reader@example.com will get an email");
    expect(html).toContain('<form method="post">');
    expect(
      globals.__statossDb!.db.select().from(subscriber).get()?.confirmedAt,
    ).toBeNull();
    expect(
      await notice(
        confirmResponse(
          { page, base: BASE },
          new Request(url, { method: "POST" }),
        ),
      ),
    ).toBe("confirmed");
    expect(
      globals.__statossDb!.db.select().from(subscriber).get()?.confirmedAt,
    ).not.toBeNull();
  });

  it("never shows a Slack channel's webhook", async () => {
    const page = newPage();
    globals
      .__statossDb!.db.insert(subscriber)
      .values({
        id: "slack1",
        pageId: page.id,
        kind: "slack",
        email: "https://hooks.slack.com/services/T/B/secret",
        token: "tok-slack",
        confirmedAt: 1,
      })
      .run();
    const response = await confirmResponse(
      { page, base: BASE },
      new Request(`${BASE}/confirm?token=tok-slack`),
    );
    expect(response.status).toBe(303);
    expect(
      new URL(response.headers.get("location") ?? "").searchParams.get(
        "subscribe",
      ),
    ).toBe("invalid");
  });

  it("confirms nothing for a token of another page", async () => {
    const a = newPage();
    const b = newPage();
    await signUp(a, "other@example.com", "203.0.113.30");
    const row = globals.__statossDb!.db.select().from(subscriber).get()!;
    expect(
      await notice(
        confirmResponse(
          { page: b, base: BASE },
          new Request(`${BASE}/confirm?token=${row.token}`, { method: "POST" }),
        ),
      ),
    ).toBe("invalid");
    expect(
      globals.__statossDb!.db.select().from(subscriber).get()?.confirmedAt,
    ).toBeNull();
  });

  it("sends a stranger's token back to the page as not valid", async () => {
    const page = newPage();
    expect(
      await notice(
        confirmResponse(
          { page, base: BASE },
          new Request(`${BASE}/confirm?token=nope`),
        ),
      ),
    ).toBe("invalid");
  });
});

describe("Add to Discord", () => {
  it("sends one visitor to Discord ten times in ten minutes, then asks them to wait", async () => {
    const page = newPage();
    const start = (ip: string) =>
      discordStartResponse(
        { page, base: BASE },
        new Request(`${BASE}/subscribe/discord`, {
          method: "POST",
          body: new FormData(),
          headers: { "x-forwarded-for": ip },
        }),
      );
    for (let i = 0; i < OAUTH_TRIPS.limit; i++)
      expect((await start("203.0.113.5")).headers.get("location")).toContain(
        "discord.test",
      );
    expect(await notice(start("203.0.113.5"))).toBe("wait");
    expect((await start("198.51.100.7")).headers.get("location")).toContain(
      "discord.test",
    );
  });
});

describe("a Discord or Teams channel pasted on the page", () => {
  const HOOK = "https://discord.com/api/webhooks/42/tok";
  /** Discord as far as these tests go: a webhook named Status, posts taken. */
  function discord(post = 204) {
    const posts: Array<{
      embeds: Array<{ title: string; description: string }>;
    }> = [];
    const fn = vi.fn(async (url: string, init?: RequestInit) => {
      // Each webhook id is a channel of its own.
      if ((init?.method ?? "GET") === "GET")
        return Response.json({
          name: "Status",
          guild_id: "1",
          channel_id: /webhooks\/(\d+)/.exec(url)?.[1],
        });
      posts.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: post });
    });
    vi.stubGlobal("fetch", fn);
    return posts;
  }

  function paste(page: PageWithMonitors, url: string, ip = "203.0.113.50") {
    const form = new FormData();
    form.set("channelUrl", url);
    return channelSubscribeResponse(
      { page, base: BASE },
      new Request(`${BASE}/subscribe/channel`, {
        method: "POST",
        body: form,
        headers: { "x-forwarded-for": ip },
      }),
    );
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("posts the link to confirm in the channel, and counts it once confirmed", async () => {
    const posts = discord();
    const page = newPage();
    expect(await notice(paste(page, HOOK))).toBe("channel");
    const row = globals.__statossDb!.db.select().from(subscriber).get()!;
    expect(row).toMatchObject({
      kind: "discord",
      label: "Status on Discord",
      confirmedAt: null,
    });
    expect(posts[0].embeds[0].description).toContain(
      `/confirm?token=${row.token}`,
    );
    const url = `${BASE}/confirm?token=${row.token}`;
    const shown = await (
      await confirmResponse({ page, base: BASE }, new Request(url))
    ).text();
    expect(shown).toContain("Status on Discord will get a message");
    expect(shown).not.toContain("discord.com/api");
    expect(
      await notice(
        confirmResponse(
          { page, base: BASE },
          new Request(url, { method: "POST" }),
        ),
      ),
    ).toBe("channel-on");
    expect(
      globals.__statossDb!.db.select().from(subscriber).get()?.confirmedAt,
    ).not.toBeNull();
    expect(posts[1].embeds[0].title).toBe("Updates from Example");
    // The same channel again is told it is on the list, and nothing is posted.
    expect(await notice(paste(page, HOOK, "203.0.113.51"))).toBe(
      "channel-already",
    );
    expect(posts).toHaveLength(2);
  });

  it("refuses any other URL without posting, and keeps nothing a channel refused", async () => {
    const posts = discord(404);
    const page = newPage();
    expect(await notice(paste(page, "https://example.com/hook"))).toBe(
      "channel-url",
    );
    expect(await notice(paste(page, HOOK))).toBe("channel-refused");
    expect(addresses(page)).toBe(0);
    expect(posts).toHaveLength(1);
  });

  it("asks one channel three times an hour at most, whatever the page", async () => {
    const posts = discord();
    const hook = "https://discord.com/api/webhooks/77/tok";
    for (let i = 0; i < 3; i++)
      expect(await notice(paste(newPage(), hook, `203.0.113.${60 + i}`))).toBe(
        "channel",
      );
    expect(await notice(paste(newPage(), hook, "203.0.113.70"))).toBe("wait");
    expect(posts).toHaveLength(3);
  });

  it("counts a Teams workflow by its path, whatever its query says", async () => {
    const posts = discord(202);
    const flow =
      "https://prod-1.westeurope.logic.azure.com:443/workflows/abc/triggers/manual/paths/invoke?sig=1";
    for (let i = 0; i < 3; i++)
      expect(
        await notice(paste(newPage(), `${flow}&n=${i}`, `203.0.113.${80 + i}`)),
      ).toBe("channel");
    expect(await notice(paste(newPage(), `${flow}&n=9`, "203.0.113.90"))).toBe(
      "wait",
    );
    expect(posts).toHaveLength(3);
  });

  it("lets nobody without a workflow's signature use up its asks or drop its waiting paste", async () => {
    const flow =
      "https://prod-2.westeurope.logic.azure.com:443/workflows/def/triggers/manual/paths/invoke";
    const page = newPage();
    // The real address is pasted and waits for its link.
    discord(202);
    expect(await notice(paste(page, `${flow}?sig=real`))).toBe("channel");
    const waiting = globals.__statossDb!.db.select().from(subscriber).get()!;
    // Someone who knows the path, not the signature: Teams refuses each.
    const refused = discord(401);
    for (let i = 0; i < 4; i++)
      expect(
        await notice(
          paste(page, `${flow}?sig=guess${i}`, `203.0.113.${100 + i}`),
        ),
      ).toBe("channel-refused");
    expect(refused).toHaveLength(4);
    expect(
      globals
        .__statossDb!.db.select()
        .from(subscriber)
        .all()
        .map((r) => r.id),
    ).toEqual([waiting.id]);
    // The real one can still be asked on another page.
    discord(202);
    expect(
      await notice(paste(newPage(), `${flow}?sig=real`, "203.0.113.110")),
    ).toBe("channel");
    // The same wrong address is not tried without end: ten times an hour.
    discord(401);
    for (let i = 0; i < 10; i++)
      expect(
        await notice(
          paste(newPage(), `${flow}?sig=wrong`, `203.0.113.${120 + i}`),
        ),
      ).toBe("channel-refused");
    expect(
      await notice(paste(newPage(), `${flow}?sig=wrong`, "203.0.113.140")),
    ).toBe("wait");
    // And that locked nobody else out: the real one is still asked.
    discord(202);
    expect(
      await notice(paste(newPage(), `${flow}?sig=real`, "203.0.113.141")),
    ).toBe("channel");
  });

  it("is not offered on a private page", async () => {
    discord();
    const page = { ...newPage(), isPrivate: true };
    expect((await paste(page, HOOK)).status).toBe(404);
  });
});
