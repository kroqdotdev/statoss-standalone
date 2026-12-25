import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { openDb } from "@/db";
import {
  member,
  organization,
  pageViewer,
  statusPage,
  subscriber,
  user,
} from "@/db/schema";
import type { PageWithMonitors } from "./status-data";

process.env.BETTER_AUTH_SECRET ??= "test-secret";

// Mail is caught rather than sent.
const sendSubscriberMail = vi.fn();
vi.mock("./mail", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./mail")>()),
  sendSubscriberMail: (mail: unknown) => sendSubscriberMail(mail),
}));

const viewers = await import("./page-viewers");
const {
  mayView,
  mintViewerToken,
  newViewerSecret,
  parseDomains,
  parseNetworks,
  inNetworks,
  takeViewerToken,
  viewerCookieName,
  viewerCookieValue,
  viewerOf,
  NETWORK,
} = viewers;
const routes = await import("./page-routes");
const { mailSubscribers } = await import("./subscribers");

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
const BASE = "https://acme.example.net";
const NOW = Date.UTC(2026, 8, 29, 12);

function db() {
  return globals.__statossDb!.db;
}

let n = 0;
/** A fresh private page, so the limiter's buckets do not carry over. */
function privatePage(
  set: Partial<typeof statusPage.$inferInsert> = {},
): PageWithMonitors {
  const id = `page-${++n}`;
  db()
    .insert(statusPage)
    .values({
      id,
      userId: "owner",
      name: "Acme",
      slug: id,
      isPrivate: true,
      viewerSecret: newViewerSecret(),
      viewerDomains: ["acme.test"],
      ...set,
    })
    .run();
  db()
    .insert(pageViewer)
    .values({
      id: `${id}-v`,
      pageId: id,
      email: "guest@else.test",
      createdAt: new Date(NOW),
    })
    .run();
  return fresh(id);
}

function fresh(id: string): PageWithMonitors {
  const row = db()
    .select()
    .from(statusPage)
    .where(eq(statusPage.id, id))
    .get()!;
  return { ...row, monitors: [] };
}

function cookieFor(page: PageWithMonitors, who: string, until = NOW + 60_000) {
  return `${viewerCookieName(page.id)}=${viewerCookieValue(page, who, until)}`;
}

function post(
  page: PageWithMonitors,
  path: string,
  fields: Record<string, string>,
  headers: Record<string, string> = {},
) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  return new Request(`${BASE}${path}`, {
    method: "POST",
    body: form,
    headers: { "x-forwarded-for": "203.0.113.5", ...headers },
  });
}

function where(res: Response): string {
  return res.headers.get("location") ?? "";
}

beforeEach(() => {
  // Email subscribers need a server that sends mail.
  vi.stubEnv("SMTP_HOST", "smtp.example.com");
  const handle = openDb(":memory:");
  globals.__statossDb = handle;
  handle.db
    .insert(user)
    .values([
      { id: "owner", name: "Owner", email: "owner@acme.test" },
      { id: "mia", name: "Mia", email: "Mia@Team.test" },
    ])
    .run();
  handle.db
    .insert(organization)
    .values({ id: "owner", name: "Acme", slug: "owner", createdAt: new Date() })
    .run();
  handle.db
    .insert(member)
    .values({
      id: "m1",
      organizationId: "owner",
      userId: "mia",
      role: "member",
      createdAt: new Date(),
    })
    .run();
  sendSubscriberMail.mockReset();
  sendSubscriberMail.mockResolvedValue(undefined);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("who may see a private page", () => {
  it("lets in its list, its domains and the team, and nobody else", () => {
    const page = privatePage();
    expect(mayView(db(), page, "Guest@else.test")).toBe(true);
    expect(mayView(db(), page, "anyone@acme.test")).toBe(true);
    expect(mayView(db(), page, "mia@team.test")).toBe(true);
    expect(mayView(db(), page, "someone@else.test")).toBe(false);
    expect(mayView(db(), page, "x@sub.acme.test")).toBe(false);
    expect(mayView(db(), page, "not an address")).toBe(false);
  });

  it("answers the same for many addresses at once", () => {
    const page = privatePage();
    const matches = viewers.viewerMatcher(db(), page);
    for (const email of [
      "Guest@else.test",
      "anyone@acme.test",
      "mia@team.test",
      "someone@else.test",
      "x@sub.acme.test",
      "not an address",
    ])
      expect(matches(email)).toBe(mayView(db(), page, email));
  });

  it("takes domains a company owns, not ones anyone can have", () => {
    expect(parseDomains("@Acme.com\nacme.com, eu.acme.com")).toEqual({
      domains: ["acme.com", "eu.acme.com"],
    });
    expect(parseDomains("gmail.com")).toHaveProperty("error");
    expect(parseDomains("not a domain")).toHaveProperty("error");
    expect(parseDomains("")).toEqual({ domains: [] });
  });

  it("takes networks an office has, not a provider's", () => {
    expect(parseNetworks("203.0.113.0/24\n2001:db8::/48 198.51.100.7")).toEqual(
      { networks: ["203.0.113.0/24", "2001:db8::/48", "198.51.100.7"] },
    );
    expect(parseNetworks("10.0.0.0/8")).toHaveProperty("error");
    expect(parseNetworks("2001:db8::/16")).toHaveProperty("error");
    expect(parseNetworks("203.0.113.0/33")).toHaveProperty("error");
    expect(parseNetworks("example.com")).toHaveProperty("error");
    const list = ["203.0.113.0/24", "2001:db8::/48"];
    expect(inNetworks(list, "203.0.113.200")).toBe(true);
    expect(inNetworks(list, "::ffff:203.0.113.9")).toBe(true);
    expect(inNetworks(list, "2001:db8:0:1::5")).toBe(true);
    expect(inNetworks(list, "198.51.100.1")).toBe(false);
    expect(inNetworks(list, null)).toBe(false);
    // IPv4 written as IPv6 is held to IPv4's limits, and the space around
    // it is refused, so no entry opens the page to every IPv4 address.
    expect(parseNetworks("::ffff:203.0.113.0/120")).toEqual({
      networks: ["203.0.113.0/24"],
    });
    expect(parseNetworks("::ffff:cb00:7109")).toEqual({
      networks: ["203.0.113.9"],
    });
    for (const wide of ["::ffff:0:0/96", "::/32", "::/96", "::1"])
      expect(parseNetworks(wide)).toHaveProperty("error");
    expect(parseNetworks("0:0:0:1::/64")).toEqual({
      networks: ["0:0:0:1::/64"],
    });
  });
});

describe("a viewer's cookie", () => {
  it("opens only its own page, until it runs out", () => {
    const page = privatePage();
    const other = privatePage();
    const value = viewerCookieValue(page, "guest@else.test", NOW + 60_000);
    expect(viewerOf(page, value, null)).toBe("guest@else.test");
    expect(viewerOf(other, value, null)).toBeNull();
    expect(
      viewerOf(page, viewerCookieValue(page, "guest@else.test", NOW - 1), null),
    ).toBeNull();
    expect(viewerOf(page, value.replace(/.$/, "x"), null)).toBeNull();
    expect(viewerOf(page, "garbage", null)).toBeNull();
  });

  it("stops working when its address is taken off, or everyone is signed out", () => {
    const page = privatePage();
    const value = viewerCookieValue(page, "guest@else.test", NOW + 60_000);
    db().delete(pageViewer).where(eq(pageViewer.pageId, page.id)).run();
    expect(viewerOf(page, value, null)).toBeNull();
    const domain = viewerCookieValue(page, "a@acme.test", NOW + 60_000);
    expect(viewerOf(page, domain, null)).toBe("a@acme.test");
    db()
      .update(statusPage)
      .set({ viewerSecret: newViewerSecret() })
      .where(eq(statusPage.id, page.id))
      .run();
    expect(viewerOf(fresh(page.id), domain, null)).toBeNull();
  });

  it("from a network, holds only from there", () => {
    const page = privatePage({ viewerNetworks: ["203.0.113.0/24"] });
    const value = viewerCookieValue(page, NETWORK, NOW + 60_000);
    expect(viewerOf(page, value, "203.0.113.5")).toBe(NETWORK);
    expect(viewerOf(page, value, "198.51.100.1")).toBeNull();
  });
});

describe("sign-in links", () => {
  it("are not held up by a crowd asking for addresses the page does not allow", async () => {
    const page = privatePage();
    const ctx = { page, base: BASE };
    for (let i = 0; i < 150; i++)
      await routes.unlockResponse(
        ctx,
        post(
          page,
          "/unlock",
          { email: `nobody${i}@else.test` },
          { "x-forwarded-for": `198.51.${Math.floor(i / 250)}.${i % 250}` },
        ),
      );
    expect(sendSubscriberMail).not.toHaveBeenCalled();
    await routes.unlockResponse(
      ctx,
      post(page, "/unlock", { email: "guest@else.test" }),
    );
    expect(sendSubscriberMail).toHaveBeenCalledTimes(1);
  });

  it("go when everyone is signed out", () => {
    const page = privatePage();
    const token = mintViewerToken(db(), page.id, "guest@else.test", NOW);
    viewers.forgetViewerTokens(db(), page.id);
    expect(takeViewerToken(db(), page.id, token, NOW)).toBeNull();
  });

  it("are spent only by a button on the page's own address", async () => {
    const page = privatePage();
    const ctx = { page, base: BASE };
    const token = mintViewerToken(db(), page.id, "guest@else.test", NOW);
    const elsewhere = await routes.unlockResponse(
      ctx,
      post(page, "/unlock", { token }, { "sec-fetch-site": "cross-site" }),
    );
    expect(where(elsewhere)).toBe(`${BASE}/?viewer=expired`);
    expect(elsewhere.headers.get("set-cookie")).toBeNull();
    const own = await routes.unlockResponse(
      ctx,
      post(page, "/unlock", { token }, { "sec-fetch-site": "same-origin" }),
    );
    expect(own.headers.get("set-cookie")).toContain(viewerCookieName(page.id));
  });

  it("work once, on their own page, for 15 minutes", () => {
    const page = privatePage();
    const other = privatePage();
    const token = mintViewerToken(db(), page.id, "guest@else.test", NOW);
    expect(takeViewerToken(db(), other.id, token, NOW)).toBeNull();
    expect(takeViewerToken(db(), page.id, token, NOW)).toBe("guest@else.test");
    expect(takeViewerToken(db(), page.id, token, NOW)).toBeNull();
    const late = mintViewerToken(db(), page.id, "guest@else.test", NOW);
    expect(takeViewerToken(db(), page.id, late, NOW + 15 * 60_000)).toBeNull();
  });

  it("go to addresses the page allows, and the answer is the same for anyone", async () => {
    const page = privatePage();
    const ctx = { page, base: BASE };
    const asked = await routes.unlockResponse(
      ctx,
      post(page, "/unlock", { email: "guest@else.test", next: "/history" }),
    );
    expect(where(asked)).toBe(`${BASE}/history?viewer=sent`);
    expect(sendSubscriberMail).toHaveBeenCalledTimes(1);
    const mail = sendSubscriberMail.mock.calls[0][0] as {
      to: string;
      html: string;
    };
    expect(mail.to).toBe("guest@else.test");
    const link = /href="([^"]*\/unlock\?link=[^"]+)"/
      .exec(mail.html)![1]
      .replaceAll("&amp;", "&");
    expect(link).toContain("next=%2Fhistory");

    const stranger = await routes.unlockResponse(
      ctx,
      post(page, "/unlock", { email: "someone@else.test" }),
    );
    expect(where(stranger)).toBe(`${BASE}/?viewer=sent`);
    expect(sendSubscriberMail).toHaveBeenCalledTimes(1);

    // The link shows a button; pressing it signs in once.
    const shown = await routes.unlockResponse(ctx, new Request(link));
    expect(await shown.text()).toContain("Open the page");
    const token = new URL(link).searchParams.get("link")!;
    const pressed = await routes.unlockResponse(
      ctx,
      new Request(link, {
        method: "POST",
        body: new URLSearchParams({ token }),
      }),
    );
    expect(where(pressed)).toBe(`${BASE}/history`);
    expect(pressed.headers.get("set-cookie")).toContain(
      `${viewerCookieName(page.id)}=`,
    );
    const again = await routes.unlockResponse(
      ctx,
      new Request(link, {
        method: "POST",
        body: new URLSearchParams({ token }),
      }),
    );
    expect(where(again)).toBe(`${BASE}/history?viewer=expired`);
    expect(
      db().select().from(pageViewer).where(eq(pageViewer.pageId, page.id)).get()
        ?.lastSignedInAt,
    ).toEqual(new Date(NOW));
  });

  it("are held to a few per visitor", async () => {
    const page = privatePage();
    const ctx = { page, base: BASE };
    const answers: string[] = [];
    for (let i = 0; i < 6; i++)
      answers.push(
        where(
          await routes.unlockResponse(
            ctx,
            post(page, "/unlock", { email: `p${i}@acme.test` }),
          ),
        ),
      );
    expect(answers.at(-1)).toBe(`${BASE}/?viewer=wait`);
    expect(sendSubscriberMail).toHaveBeenCalledTimes(5);
  });
});

describe("what a private page serves", () => {
  it("answers its feeds only to a viewer or the key", async () => {
    const page = privatePage();
    const ctx = { page, base: BASE };
    const { pageToken } = await import("./page-access");
    const bare = routes.statusJsonResponse(
      ctx,
      new Request(`${BASE}/status.json`),
    );
    expect(bare.status).toBe(403);
    expect(await bare.text()).toBe("This page is private.");
    expect(
      routes.statusJsonResponse(
        ctx,
        new Request(`${BASE}/status.json`, {
          headers: { cookie: cookieFor(page, "a@acme.test") },
        }),
      ).status,
    ).toBe(200);
    expect(
      routes.statusJsonResponse(
        ctx,
        new Request(`${BASE}/status.json?key=${pageToken(page)}`),
      ).status,
    ).toBe(200);
  });

  it("takes subscribers only from signed-in viewers, with an address it allows", async () => {
    const page = privatePage();
    const ctx = { page, base: BASE };
    const signUp = (email: string, cookie?: string) =>
      routes.subscribeResponse(
        ctx,
        post(page, "/subscribe", { email }, cookie ? { cookie } : {}),
      );
    expect((await signUp("a@acme.test")).status).toBe(403);
    const cookie = cookieFor(page, "a@acme.test");
    expect(where(await signUp("someone@else.test", cookie))).toContain(
      "subscribe=private",
    );
    expect(where(await signUp("a@acme.test", cookie))).toContain(
      "subscribe=sent",
    );
    const slack = await routes.slackStartResponse(
      ctx,
      post(page, "/subscribe/slack", {}, { cookie }),
    );
    expect(slack.status).toBe(404);
  });

  it("sends updates only to addresses it still allows, and the owner's webhooks", async () => {
    const page = privatePage();
    const at = new Date(NOW).getTime();
    for (const [id, kind, email] of [
      ["s1", "email", "a@acme.test"],
      ["s2", "email", "gone@else.test"],
      ["s3", "slack", "https://hooks.slack.com/services/x"],
      ["s4", "webhook", "https://hooks.example/in"],
    ] as const)
      db()
        .insert(subscriber)
        .values({
          id,
          pageId: page.id,
          kind,
          email,
          token: `tok-${id}`,
          confirmedAt: at,
        })
        .run();
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () => new Response("ok"),
    );
    await mailSubscribers(
      { id: page.id, name: page.name, url: BASE },
      { subject: "Down", heading: "Down", paragraphs: ["Down."], url: BASE },
      { fetch, send: sendSubscriberMail },
    );
    expect(sendSubscriberMail.mock.calls.map((c) => c[0].to)).toEqual([
      "a@acme.test",
    ]);
    expect(fetch.mock.calls.map((c) => String(c[0]))).toEqual([
      "https://hooks.example/in",
    ]);
  });

  it("opens from a listed network only, and signs out", async () => {
    vi.stubEnv("TRUST_PROXY", "1");
    const page = privatePage({ viewerNetworks: ["203.0.113.0/24"] });
    const ctx = { page, base: BASE };
    const refused = await routes.unlockResponse(
      ctx,
      post(
        page,
        "/unlock",
        { network: "1" },
        { "x-forwarded-for": "198.51.100.1" },
      ),
    );
    expect(where(refused)).toBe(`${BASE}/?viewer=network`);
    const opened = await routes.unlockResponse(
      ctx,
      post(page, "/unlock", { network: "1" }),
    );
    expect(opened.headers.get("set-cookie")).toContain("Max-Age=43200");
    const out = await routes.unlockResponse(
      ctx,
      post(page, "/unlock", { signout: "1" }),
    );
    expect(out.headers.get("set-cookie")).toContain("Max-Age=0");
  });
});
