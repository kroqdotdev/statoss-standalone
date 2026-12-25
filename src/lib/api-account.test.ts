import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GET as destinationsRoute,
  POST as addDestinationRoute,
} from "@/app/api/v1/alert-destinations/route";
import {
  DELETE as removeDestinationRoute,
  PATCH as changeDestinationRoute,
} from "@/app/api/v1/alert-destinations/[destinationId]/route";
import { POST as resendRoute } from "@/app/api/v1/alert-destinations/[destinationId]/resend/route";
import { POST as testDestinationRoute } from "@/app/api/v1/alert-destinations/[destinationId]/test/route";
import {
  GET as settingsRoute,
  PATCH as changeSettingsRoute,
} from "@/app/api/v1/pages/[pageId]/alert-settings/route";
import { POST as testPageRoute } from "@/app/api/v1/pages/[pageId]/alert-settings/test/route";
import {
  GET as subscribersRoute,
  POST as addSubscriberRoute,
} from "@/app/api/v1/pages/[pageId]/subscribers/route";
import { DELETE as removeSubscriberRoute } from "@/app/api/v1/pages/[pageId]/subscribers/[subscriberId]/route";
import { GET as teamRoute } from "@/app/api/v1/team/route";
import { POST as inviteRoute } from "@/app/api/v1/team/invitations/route";
import { DELETE as cancelInvitationRoute } from "@/app/api/v1/team/invitations/[invitationId]/route";
import {
  DELETE as removeMemberRoute,
  PATCH as changeRoleRoute,
} from "@/app/api/v1/team/members/[memberId]/route";
import {
  GET as keysRoute,
  POST as makeKeyRoute,
} from "@/app/api/v1/keys/route";
import { DELETE as revokeKeyRoute } from "@/app/api/v1/keys/[keyId]/route";
import { openDb } from "@/db";
import {
  alertDestination,
  apiKey,
  auditEvent,
  invitation,
  member,
  oauthClient,
  oauthGrant,
  organization,
  pageAlertDestination,
  statusPage,
  subscriber,
  user,
} from "@/db/schema";
import { confirmAlertAddress } from "./alert-address";
import type { Caller } from "./api";
import { createKeyFor, listKeys } from "./api-account";
import { createApiKey, findApiKey, hashKey } from "./api-keys";
import { mayMail, resetMailGuard } from "./mail-guard";
import { ensureOwnTeam } from "./teams";
import { testDb } from "./test-db";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

// Mail is caught, not sent; so are the test alerts.
const sent = vi.hoisted(() => ({
  mail: vi.fn(),
  subscriberMail: vi.fn(),
  alerts: vi.fn(),
  refuse: false,
}));
vi.mock("./mail", async (original) => ({
  ...(await original<typeof import("./mail")>()),
  sendMail: (mail: unknown) => {
    sent.mail(mail);
    return Promise.resolve();
  },
  sendSubscriberMail: (mail: unknown) => {
    sent.subscriberMail(mail);
    return Promise.resolve();
  },
}));
vi.mock("./alerts", async (original) => ({
  ...(await original<typeof import("./alerts")>()),
  sendAlerts: (destinations: Array<{ id: string; kind: string }>) => {
    sent.alerts(destinations);
    return Promise.resolve(
      destinations.map((d) => ({
        destinationId: d.id,
        channel: d.kind,
        ok: !sent.refuse,
        ...(sent.refuse ? { error: "hooks.example.test answered 404" } : {}),
      })),
    );
  },
}));

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
const T = Date.UTC(2026, 9, 12, 12);

let db: ReturnType<typeof testDb>["db"];
/** Secrets of the keys made in beforeEach, by who made them and what they reach. */
const keys = {
  owner: "",
  ownerRead: "",
  admin: "",
  adminRead: "",
  member: "",
  page: "",
  pageRead: "",
  other: "",
};
let ownerKeyId = "";

function key(
  userId: string,
  name: string,
  access: "read" | "write",
  pageId: string | null,
  createdBy: string | null,
): { id: string; secret: string } {
  const made = createApiKey(db, { userId, name, access, pageId, createdBy }, T);
  if ("error" in made) throw new Error(made.error);
  return { id: made.row.id, secret: made.secret };
}

beforeEach(() => {
  // Email subscribers need a server that sends mail.
  vi.stubEnv("SMTP_HOST", "smtp.example.com");
  sent.refuse = false;
  sent.mail.mockClear();
  sent.subscriberMail.mockClear();
  sent.alerts.mockClear();
  resetMailGuard();
  const handle = testDb();
  globals.__statossDb = handle;
  db = handle.db;
  ensureOwnTeam(db, { id: "u1", name: "Owner" });
  db.insert(user)
    .values([
      { id: "adm", name: "Ada Admin", email: "ada@example.com" },
      { id: "mem", name: "Mo Member", email: "mo@example.com" },
      { id: "u2", name: "Two", email: "two@example.com" },
    ])
    .run();
  ensureOwnTeam(db, { id: "u2", name: "Two" });
  db.insert(member)
    .values([
      {
        id: "mb-adm",
        organizationId: "u1",
        userId: "adm",
        role: "admin",
        createdAt: new Date(T),
      },
      {
        id: "mb-mem",
        organizationId: "u1",
        userId: "mem",
        role: "member",
        createdAt: new Date(T + 1),
      },
    ])
    .run();
  db.insert(statusPage)
    .values([
      { id: "p2", userId: "u1", name: "Shop", slug: "shop" },
      { id: "p9", userId: "u2", name: "Theirs", slug: "theirs" },
    ])
    .run();
  const owner = key("u1", "CI", "write", null, null);
  ownerKeyId = owner.id;
  keys.owner = owner.secret;
  keys.ownerRead = key("u1", "Read", "read", null, null).secret;
  keys.admin = key("u1", "Ada", "write", null, "adm").secret;
  keys.adminRead = key("u1", "Ada read", "read", null, "adm").secret;
  keys.member = key("u1", "Mo", "write", null, "mem").secret;
  keys.page = key("u1", "Page CI", "write", "p1", "u1").secret;
  keys.pageRead = key("u1", "Page read", "read", "p1", "u1").secret;
  keys.other = key("u2", "Theirs", "write", null, null).secret;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

type Body = Record<string, unknown> & {
  error?: { code: string; message: string };
};
type Route = (request: Request, ctx: never) => Promise<Response>;

/** Calls a route with a key, as a request from outside would. */
async function call(
  route: Route,
  secret: string,
  opts: {
    method?: string;
    params?: Record<string, string>;
    body?: unknown;
    query?: string;
  } = {},
): Promise<{ status: number; body: Body; headers: Headers }> {
  const method = opts.method ?? (opts.body === undefined ? "GET" : "POST");
  const res = await route(
    new Request(`https://statoss.test/api/v1/x${opts.query ?? ""}`, {
      method,
      headers: {
        authorization: `Bearer ${secret}`,
        "content-type": "application/json",
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    }),
    { params: Promise.resolve(opts.params ?? {}) } as never,
  );
  const text = await res.text();
  return {
    status: res.status,
    body: text ? (JSON.parse(text) as Body) : {},
    headers: res.headers,
  };
}

const actions = () =>
  db
    .select({ action: auditEvent.action })
    .from(auditEvent)
    .all()
    .map((e) => e.action);

const mailTo = (spy: ReturnType<typeof vi.fn>, to: string) =>
  spy.mock.calls.find(([mail]) => (mail as { to: string }).to === to)?.[0] as
    { to: string; subject: string; text?: string; html?: string } | undefined;

describe("alert destinations", () => {
  it("adds an email address that waits for its link, lists it, and uses it once it is confirmed", async () => {
    const added = await call(addDestinationRoute, keys.owner, {
      body: { kind: "email", target: "ops@example.com", pageIds: ["p1"] },
    });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    expect(added.body).toMatchObject({
      created: true,
      confirmationSent: true,
      destination: {
        kind: "email",
        target: "ops@example.com",
        confirmed: false,
        available: true,
        pageIds: ["p1"],
      },
    });
    // The link went by mail, and nothing is sent to the address meanwhile.
    expect(mailTo(sent.mail, "ops@example.com")).toBeTruthy();
    const destination = added.body.destination as { id: string };
    const early = await call(testDestinationRoute, keys.owner, {
      method: "POST",
      params: { destinationId: destination.id },
    });
    expect(early.status).toBe(409);
    expect(sent.alerts).not.toHaveBeenCalled();
    // Opened from the mailbox, it takes alerts.
    const row = db
      .select()
      .from(alertDestination)
      .where(eq(alertDestination.id, destination.id))
      .get()!;
    expect(confirmAlertAddress(db, row.token!, T)).toBeTruthy();
    const test = await call(testDestinationRoute, keys.owner, {
      method: "POST",
      params: { destinationId: destination.id },
    });
    expect(test).toMatchObject({
      status: 200,
      body: { sent: true, error: null },
    });
    expect(sent.alerts).toHaveBeenCalledTimes(1);
    const list = await call(destinationsRoute, keys.owner);
    expect(list.body.destinations).toEqual([
      expect.objectContaining({ id: destination.id, confirmed: true }),
    ]);
    expect(actions()).toEqual(["destination.added"]);
  });

  it("resends the link, answers a refusing destination with why, changes, and removes", async () => {
    const mail = await call(addDestinationRoute, keys.owner, {
      body: { kind: "email", target: "ops@example.com" },
    });
    const email = (mail.body.destination as { id: string }).id;
    sent.mail.mockClear();
    const again = await call(resendRoute, keys.owner, {
      method: "POST",
      params: { destinationId: email },
    });
    expect(again).toMatchObject({
      status: 200,
      body: { sent: true, confirmed: false },
    });
    expect(mailTo(sent.mail, "ops@example.com")).toBeTruthy();

    const hook = await call(addDestinationRoute, keys.owner, {
      body: {
        kind: "webhook",
        target: "https://hooks.example.test/in",
        pageIds: ["p1", "p2"],
      },
    });
    expect(hook.status).toBe(201);
    const webhook = hook.body.destination as {
      id: string;
      secret: string;
      pageIds: string[];
    };
    // A signing secret was made, and a read key does not see it or the URL.
    expect(webhook.secret).toMatch(/\S{20,}/);
    expect(webhook.pageIds.sort()).toEqual(["p1", "p2"]);
    const readList = await call(destinationsRoute, keys.ownerRead);
    expect(readList.status).toBe(200);
    expect(JSON.stringify(readList.body)).not.toContain(webhook.secret);
    expect(JSON.stringify(readList.body)).not.toContain(
      "hooks.example.test/in",
    );
    expect(
      (readList.body.destinations as Array<{ target: string | null }>).filter(
        (d) => d.target === null,
      ),
    ).toHaveLength(1);

    sent.refuse = true;
    const refused = await call(testDestinationRoute, keys.owner, {
      method: "POST",
      params: { destinationId: webhook.id },
    });
    expect(refused.status).toBe(200);
    expect(refused.body).toMatchObject({ sent: false });
    expect(String(refused.body.error)).toMatch(/404/);

    const moved = await call(changeDestinationRoute, keys.owner, {
      method: "PATCH",
      params: { destinationId: webhook.id },
      body: { target: "https://hooks.example.test/other", pageIds: ["p2"] },
    });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(moved.body.destination).toMatchObject({
      target: "https://hooks.example.test/other",
      pageIds: ["p2"],
    });
    // An email address is not retyped.
    const retyped = await call(changeDestinationRoute, keys.owner, {
      method: "PATCH",
      params: { destinationId: email },
      body: { target: "else@example.com" },
    });
    expect(retyped.status).toBe(400);

    const removed = await call(removeDestinationRoute, keys.owner, {
      method: "DELETE",
      params: { destinationId: webhook.id },
    });
    expect(removed.status).toBe(204);
    expect(
      db
        .select()
        .from(pageAlertDestination)
        .where(eq(pageAlertDestination.destinationId, webhook.id))
        .all(),
    ).toEqual([]);
    expect(actions()).toEqual(
      expect.arrayContaining([
        "destination.added",
        "destination.changed",
        "destination.removed",
      ]),
    );
  });

  it("refuses the account's own address, which has its own switch", async () => {
    const own = await call(addDestinationRoute, keys.owner, {
      body: { kind: "email", target: "owner@example.com" },
    });
    expect(own.status).toBe(400);
    expect(String(own.body.error?.message)).toMatch(/own address/);
  });

  it("keeps a saved bot token without checking it again when a change leaves it out", async () => {
    // A token saved before the checks were as strict as they are now.
    db.insert(alertDestination)
      .values({
        id: "tg1",
        userId: "u1",
        kind: "telegram",
        target: "-1001234567890",
        secret: "saved-before-the-check",
        confirmedAt: new Date(T),
      })
      .run();
    const pagesOnly = await call(changeDestinationRoute, keys.owner, {
      method: "PATCH",
      params: { destinationId: "tg1" },
      body: { pageIds: ["p1"] },
    });
    expect(pagesOnly.status, JSON.stringify(pagesOnly.body)).toBe(200);
    expect(pagesOnly.body.destination).toMatchObject({ pageIds: ["p1"] });
    const stored = () =>
      db
        .select()
        .from(alertDestination)
        .where(eq(alertDestination.id, "tg1"))
        .get()!;
    expect(stored().secret).toBe("saved-before-the-check");
    // A token that is sent is checked, and the saved one stays when it fails.
    const wrong = await call(changeDestinationRoute, keys.owner, {
      method: "PATCH",
      params: { destinationId: "tg1" },
      body: { secret: "not a bot token" },
    });
    expect(wrong.status).toBe(400);
    expect(stored().secret).toBe("saved-before-the-check");
    const right = await call(changeDestinationRoute, keys.owner, {
      method: "PATCH",
      params: { destinationId: "tg1" },
      body: { secret: "110201543:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw" },
    });
    expect(right.status, JSON.stringify(right.body)).toBe(200);
    expect(stored().secret).toBe(
      "110201543:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw",
    );
  });

  it("refuses a read key, a one-page key and another team's key", async () => {
    const body = { kind: "email", target: "ops@example.com" };
    const read = await call(addDestinationRoute, keys.ownerRead, { body });
    expect(read).toMatchObject({
      status: 403,
      body: { error: { code: "read_only" } },
    });
    // A key held to one page does not reach the account's destinations.
    for (const secret of [keys.page, keys.pageRead]) {
      const list = await call(destinationsRoute, secret);
      expect(list).toMatchObject({
        status: 403,
        body: { error: { code: "out_of_reach" } },
      });
    }
    const page = await call(addDestinationRoute, keys.page, { body });
    expect(page.status).toBe(403);
    expect(db.select().from(alertDestination).all()).toEqual([]);
  });
});

describe("a page's alert settings", () => {
  it("reads them, changes them with the destinations and people they go to, and tests them", async () => {
    const hook = await call(addDestinationRoute, keys.owner, {
      body: { kind: "webhook", target: "https://hooks.example.test/in" },
    });
    const id = (hook.body.destination as { id: string }).id;
    const read = await call(settingsRoute, keys.ownerRead, {
      params: { pageId: "p1" },
    });
    expect(read.body.settings).toMatchObject({
      pageId: "p1",
      alertsEnabled: true,
      destinationIds: [],
    });
    const changed = await call(changeSettingsRoute, keys.owner, {
      method: "PATCH",
      params: { pageId: "p1" },
      body: {
        repeatAlertMinutes: 30,
        alertOwnerEmail: false,
        destinationIds: [id],
        memberIds: ["adm"],
        ackTimeoutMinutes: 60,
        subscriberOutageMinutes: -1,
        regionHoldMinutes: 10,
        monthlyReport: true,
      },
    });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(changed.body.settings).toMatchObject({
      repeatAlertMinutes: 30,
      alertOwnerEmail: false,
      destinationIds: [id],
      memberIds: ["adm"],
      ackTimeoutMinutes: 60,
      subscriberOutageMinutes: -1,
      regionHoldMinutes: 10,
      monthlyReport: true,
    });
    expect(actions()).toContain("page.changed");
    expect(actions()).toContain("paging.changed");

    const test = await call(testPageRoute, keys.owner, {
      method: "POST",
      params: { pageId: "p1" },
    });
    expect(test.status, JSON.stringify(test.body)).toBe(200);
    expect(test.body).toMatchObject({ sent: true, emailSkipped: false });
    expect(test.body.results).toEqual([
      expect.objectContaining({ destinationId: id, sent: true }),
      expect.objectContaining({ destinationId: "member:adm", sent: true }),
    ]);

    sent.refuse = true;
    const refused = await call(testPageRoute, keys.owner, {
      method: "POST",
      params: { pageId: "p1" },
    });
    expect(refused.body).toMatchObject({ sent: false });

    const off = await call(changeSettingsRoute, keys.owner, {
      method: "PATCH",
      params: { pageId: "p1" },
      body: { alertsEnabled: false },
    });
    expect(off.status).toBe(200);
    const none = await call(testPageRoute, keys.owner, {
      method: "POST",
      params: { pageId: "p1" },
    });
    expect(none.status).toBe(409);
  });

  it("checks everything before saving", async () => {
    const before = db.select().from(statusPage).all();
    for (const body of [
      { destinationIds: ["nope"] },
      { memberIds: ["u2"] },
      { repeatAlertMinutes: 5000 },
      { regionHoldMinutes: 61 },
      { regionHoldMinutes: -1 },
      { ackTimeoutMinutes: 7 },
      { alertsEnabled: "yes" },
      {},
    ]) {
      const res = await call(changeSettingsRoute, keys.owner, {
        method: "PATCH",
        params: { pageId: "p1" },
        body,
      });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(db.select().from(statusPage).all()).toEqual(before);
    // More than 20 destinations on a page is the dashboard's limit too.
    const many = Array.from({ length: 21 }, (_, i) => `d${i}`);
    db.insert(alertDestination)
      .values(
        many.map((id) => ({
          id,
          userId: "u1",
          kind: "email" as const,
          target: `${id}@example.com`,
          confirmedAt: new Date(T),
          createdAt: new Date(T),
        })),
      )
      .run();
    const tooMany = await call(changeSettingsRoute, keys.owner, {
      method: "PATCH",
      params: { pageId: "p1" },
      body: { destinationIds: many },
    });
    expect(tooMany.status).toBe(422);
  });

  it("leaves who is paged to the owner and admins, refuses a read key, and holds a one-page key to its page", async () => {
    const asMember = await call(changeSettingsRoute, keys.member, {
      method: "PATCH",
      params: { pageId: "p1" },
      body: { ackTimeoutMinutes: 60 },
    });
    expect(asMember.status).toBe(403);
    const asAdmin = await call(changeSettingsRoute, keys.admin, {
      method: "PATCH",
      params: { pageId: "p1" },
      body: { ackTimeoutMinutes: 60 },
    });
    expect(asAdmin.status).toBe(200);
    // Anyone with a key that writes may change the rest, as the dashboard lets a member.
    const rest = await call(changeSettingsRoute, keys.member, {
      method: "PATCH",
      params: { pageId: "p1" },
      body: { repeatAlertMinutes: 10 },
    });
    expect(rest.status).toBe(200);

    const read = await call(changeSettingsRoute, keys.ownerRead, {
      method: "PATCH",
      params: { pageId: "p1" },
      body: { repeatAlertMinutes: 20 },
    });
    expect(read.status).toBe(403);
    const readTest = await call(testPageRoute, keys.ownerRead, {
      method: "POST",
      params: { pageId: "p1" },
    });
    expect(readTest.status).toBe(403);

    // The one-page key changes its own page and sees no other.
    const own = await call(changeSettingsRoute, keys.page, {
      method: "PATCH",
      params: { pageId: "p1" },
      body: { repeatAlertMinutes: 15 },
    });
    expect(own.status).toBe(200);
    for (const route of [settingsRoute, changeSettingsRoute, testPageRoute]) {
      const res = await call(route, keys.page, {
        method: route === settingsRoute ? "GET" : "POST",
        params: { pageId: "p2" },
        body:
          route === changeSettingsRoute ? { repeatAlertMinutes: 1 } : undefined,
      });
      expect(res.status).toBe(404);
    }
    const theirs = await call(settingsRoute, keys.owner, {
      params: { pageId: "p9" },
    });
    expect(theirs.status).toBe(404);
  });
});

describe("a page's subscribers", () => {
  it("adds an address that gets the confirmation mail and stays unconfirmed", async () => {
    vi.stubEnv("MAX_SUBSCRIBERS", "1000");
    const added = await call(addSubscriberRoute, keys.owner, {
      params: { pageId: "p1" },
      body: { email: "Ana@Example.com" },
    });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    expect(added.body).toMatchObject({
      created: true,
      confirmationSent: true,
      subscriber: {
        kind: "email",
        target: "ana@example.com",
        confirmed: false,
        confirmedAt: null,
        monitorIds: null,
      },
    });
    const row = db.select().from(subscriber).get()!;
    expect(row.confirmedAt).toBeNull();
    // The mail is the public form's: the page's name and a link to confirm.
    const mail = mailTo(sent.subscriberMail, "Ana@Example.com");
    expect(mail).toBeTruthy();
    expect(`${mail!.text}${mail!.html}`).toContain(
      `/confirm?token=${row.token}`,
    );
    expect(actions()).toEqual(["subscriber.added"]);

    // The list counts it as unconfirmed, and it is not on the allowance yet.
    const list = await call(subscribersRoute, keys.ownerRead, {
      params: { pageId: "p1" },
    });
    expect(list.body).toMatchObject({
      counts: { total: 1, confirmed: 0, unconfirmed: 1 },
      allowance: { cap: 1000, confirmed: 0 },
      cursor: null,
    });
    // Asked again a moment later, it is not mailed again.
    sent.subscriberMail.mockClear();
    const twice = await call(addSubscriberRoute, keys.owner, {
      params: { pageId: "p1" },
      body: { email: "ana@example.com" },
    });
    expect(twice).toMatchObject({
      status: 200,
      body: { created: false, confirmationSent: false },
    });
    expect(sent.subscriberMail).not.toHaveBeenCalled();
    // Once confirmed, it is told so.
    db.update(subscriber).set({ confirmedAt: T }).run();
    const confirmed = await call(addSubscriberRoute, keys.owner, {
      params: { pageId: "p1" },
      body: { email: "ana@example.com" },
    });
    expect(confirmed.status).toBe(409);
  });

  it("holds the mail back as the public form does, and still lists the address as waiting", async () => {
    for (let i = 0; i < 3; i++) mayMail("subscription", "ana@example.com");
    const added = await call(addSubscriberRoute, keys.owner, {
      params: { pageId: "p1" },
      body: { email: "ana@example.com" },
    });
    expect(added.status).toBe(201);
    expect(added.body).toMatchObject({
      created: true,
      confirmationSent: false,
      subscriber: { confirmed: false },
    });
    expect(sent.subscriberMail).not.toHaveBeenCalled();
  });

  it("adds a webhook confirmed at once with its secret, lists pages of them, and removes one", async () => {
    const hook = await call(addSubscriberRoute, keys.owner, {
      params: { pageId: "p1" },
      body: { url: "https://hooks.example.test/updates" },
    });
    expect(hook.status, JSON.stringify(hook.body)).toBe(201);
    expect(hook.body).toMatchObject({
      created: true,
      confirmationSent: null,
      subscriber: {
        kind: "webhook",
        target: "hooks.example.test",
        confirmed: true,
      },
    });
    const webhook = hook.body.subscriber as { id: string; secret: string };
    expect(webhook.secret).toMatch(/\S{20,}/);
    expect(actions()).toEqual(["webhook.added"]);
    // A read key sees neither the secret nor the URL.
    const read = await call(subscribersRoute, keys.ownerRead, {
      params: { pageId: "p1" },
    });
    expect(JSON.stringify(read.body)).not.toContain(webhook.secret);

    for (let i = 0; i < 4; i++)
      db.insert(subscriber)
        .values({
          id: `s${i}`,
          pageId: "p1",
          email: `reader${i}@example.com`,
          token: `tok${i}`,
          createdAt: new Date(T + i * 1000),
        })
        .run();
    const first = await call(subscribersRoute, keys.owner, {
      params: { pageId: "p1" },
      query: "?limit=2",
    });
    expect((first.body.subscribers as unknown[]).length).toBe(2);
    expect(first.body.cursor).toEqual(expect.any(String));
    expect(first.body.counts).toMatchObject({
      total: 5,
      confirmed: 1,
      unconfirmed: 4,
      byKind: { email: 4, webhook: 1 },
    });
    const seen: string[] = [];
    let cursor = "";
    do {
      const page = await call(subscribersRoute, keys.owner, {
        params: { pageId: "p1" },
        query: `?limit=2${cursor ? `&cursor=${cursor}` : ""}`,
      });
      for (const s of page.body.subscribers as Array<{ id: string }>)
        seen.push(s.id);
      cursor = (page.body.cursor as string | null) ?? "";
    } while (cursor);
    expect(seen.length).toBe(5);
    expect(new Set(seen).size).toBe(5);
    const waiting = await call(subscribersRoute, keys.owner, {
      params: { pageId: "p1" },
      query: "?status=unconfirmed&kind=email",
    });
    expect((waiting.body.subscribers as unknown[]).length).toBe(4);
    const bad = await call(subscribersRoute, keys.owner, {
      params: { pageId: "p1" },
      query: "?kind=sms",
    });
    expect(bad.status).toBe(400);

    const removed = await call(removeSubscriberRoute, keys.owner, {
      method: "DELETE",
      params: { pageId: "p1", subscriberId: webhook.id },
    });
    expect(removed.status).toBe(204);
    expect(actions()).toContain("subscriber.removed");
    const gone = await call(removeSubscriberRoute, keys.owner, {
      method: "DELETE",
      params: { pageId: "p1", subscriberId: webhook.id },
    });
    expect(gone.status).toBe(404);
  });

  it("respects the server's limit and a private page's viewers", async () => {
    vi.stubEnv("MAX_SUBSCRIBERS", "0");
    const off = await call(addSubscriberRoute, keys.owner, {
      params: { pageId: "p1" },
      body: { email: "ana@example.com" },
    });
    expect(off).toMatchObject({
      status: 422,
      body: { error: { code: "limit_reached" } },
    });
    vi.stubEnv("MAX_SUBSCRIBERS", "20");
    // A full list takes no more.
    db.insert(subscriber)
      .values(
        Array.from({ length: 20 }, (_, i) => ({
          id: `f${i}`,
          pageId: "p2",
          email: `full${i}@example.com`,
          token: `ftok${i}`,
          confirmedAt: T,
        })),
      )
      .run();
    const full = await call(addSubscriberRoute, keys.owner, {
      params: { pageId: "p2" },
      body: { email: "late@example.com" },
    });
    expect(full).toMatchObject({
      status: 422,
      body: { error: { code: "limit_reached" } },
    });
    const wrong = await call(addSubscriberRoute, keys.owner, {
      params: { pageId: "p1" },
      body: { email: "not an address" },
    });
    expect(wrong.status).toBe(400);
    const both = await call(addSubscriberRoute, keys.owner, {
      params: { pageId: "p1" },
      body: { email: "ana@example.com", url: "https://hooks.example.test/x" },
    });
    expect(both.status).toBe(400);
    db.update(statusPage)
      .set({ isPrivate: true })
      .where(eq(statusPage.id, "p1"))
      .run();
    const outsider = await call(addSubscriberRoute, keys.owner, {
      params: { pageId: "p1" },
      body: { email: "stranger@elsewhere.test" },
    });
    expect(outsider.status).toBe(400);
    // A team member may see the page, so may subscribe.
    const mate = await call(addSubscriberRoute, keys.owner, {
      params: { pageId: "p1" },
      body: { email: "mo@example.com" },
    });
    expect(mate.status).toBe(201);
  });

  it("holds a team to 100 email confirmations an hour and 200 a day through the API", async () => {
    // Its own team: the counts live in memory for the whole file.
    db.insert(user)
      .values({ id: "u3", name: "Three", email: "three@example.com" })
      .run();
    ensureOwnTeam(db, { id: "u3", name: "Three" });
    db.insert(statusPage)
      .values({ id: "p3", userId: "u3", name: "Three", slug: "three" })
      .run();
    const secret = key("u3", "CI", "write", null, null).secret;
    let n = 0;
    const add = () =>
      call(addSubscriberRoute, secret, {
        params: { pageId: "p3" },
        body: { email: `reader${n++}@example.com` },
      });
    const base = Date.UTC(2031, 0, 1);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(base);
      for (let i = 0; i < 100; i++)
        expect((await add()).status, `add ${i}`).toBe(201);
      // The hour is full: an hour's wait, and the day is not charged for it.
      const hour = await add();
      expect(hour.status).toBe(429);
      expect(hour.body.error?.code).toBe("rate_limited");
      expect(hour.body.error?.message).toMatch(/100 subscribers.*an hour/);
      expect(hour.headers.get("retry-after")).toBe("3600");

      vi.setSystemTime(base + 61 * 60_000);
      for (let i = 0; i < 100; i++)
        expect((await add()).status, `add ${100 + i}`).toBe(201);

      // A fresh hour, but 200 went today: the wait is for the day to end.
      vi.setSystemTime(base + 122 * 60_000);
      const day = await add();
      expect(day.status).toBe(429);
      expect(day.body.error?.code).toBe("rate_limited");
      expect(day.body.error?.message).toMatch(/200 subscribers.*a day/);
      const wait = Number(day.headers.get("retry-after"));
      expect(wait).toBe(24 * 3600 - 122 * 60);
      // Nothing was mailed for the refused ones.
      expect(sent.subscriberMail).toHaveBeenCalledTimes(200);

      vi.setSystemTime(base + 25 * 3600_000);
      expect((await add()).status).toBe(201);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a read key and holds a one-page key to its page", async () => {
    const body = { email: "ana@example.com" };
    const read = await call(addSubscriberRoute, keys.ownerRead, {
      params: { pageId: "p1" },
      body,
    });
    expect(read.status).toBe(403);
    const own = await call(addSubscriberRoute, keys.page, {
      params: { pageId: "p1" },
      body,
    });
    expect(own.status).toBe(201);
    const other = await call(addSubscriberRoute, keys.page, {
      params: { pageId: "p2" },
      body,
    });
    expect(other.status).toBe(404);
    const list = await call(subscribersRoute, keys.pageRead, {
      params: { pageId: "p2" },
    });
    expect(list.status).toBe(404);
    const row = db.select().from(subscriber).get()!;
    const wrongPage = await call(removeSubscriberRoute, keys.owner, {
      method: "DELETE",
      params: { pageId: "p2", subscriberId: row.id },
    });
    expect(wrongPage.status).toBe(404);
    const readRemove = await call(removeSubscriberRoute, keys.ownerRead, {
      method: "DELETE",
      params: { pageId: "p1", subscriberId: row.id },
    });
    expect(readRemove.status).toBe(403);
    expect(db.select().from(subscriber).all()).toHaveLength(1);
  });
});

describe("the team", () => {
  it("lists the people and the open invitations for the owner and admins", async () => {
    vi.stubEnv("MAX_TEAM", "4");
    const owner = await call(teamRoute, keys.owner);
    expect(owner.status).toBe(200);
    expect(owner.body).toMatchObject({
      team: {
        id: "u1",
        name: "Owner",
        ownerEmail: "owner@example.com",
        seats: { used: 3, max: 4 },
      },
      invitations: [],
    });
    expect(
      (owner.body.members as Array<{ email: string; role: string }>).map(
        (m) => [m.email, m.role],
      ),
    ).toEqual([
      ["owner@example.com", "owner"],
      ["ada@example.com", "admin"],
      ["mo@example.com", "member"],
    ]);
    // A read key of the owner's or an admin's reads it too.
    for (const secret of [keys.ownerRead, keys.admin, keys.adminRead])
      expect((await call(teamRoute, secret)).status).toBe(200);
  });

  it("refuses a member, a one-page key and another team's key", async () => {
    const asMember = await call(teamRoute, keys.member);
    expect(asMember).toMatchObject({
      status: 403,
      body: { error: { code: "forbidden" } },
    });
    for (const secret of [keys.page, keys.pageRead]) {
      expect(await call(teamRoute, secret)).toMatchObject({
        status: 403,
        body: { error: { code: "out_of_reach" } },
      });
    }
    // Another team's key sees that team, not this one.
    const other = await call(teamRoute, keys.other);
    expect((other.body.team as { id: string }).id).toBe("u2");
    for (const [route, opts] of [
      [inviteRoute, { body: { email: "x@example.com", role: "member" } }],
      [
        changeRoleRoute,
        {
          method: "PATCH",
          params: { memberId: "mb-adm" },
          body: { role: "member" },
        },
      ],
      [removeMemberRoute, { method: "DELETE", params: { memberId: "mb-mem" } }],
    ] as const) {
      const res = await call(route as Route, keys.member, opts);
      expect(res.status).toBe(403);
    }
    expect(db.select().from(invitation).all()).toEqual([]);
    expect(db.select().from(member).all()).toHaveLength(4);
  });

  describe("a key whose maker the dashboard would not let into the team", () => {
    /** The status of the team, the keys, and making a key. */
    const manages = async (secret: string) => [
      (await call(teamRoute, secret)).status,
      (await call(keysRoute, secret)).status,
      (await call(makeKeyRoute, secret, { body: { name: "Probe" } })).status,
    ];
    const OPEN = [200, 200, 201];
    const SHUT = [403, 403, 403];

    it("is refused when the team requires two-factor sign-in and the maker has none", async () => {
      expect(await manages(keys.admin)).toEqual(OPEN);
      db.update(organization)
        .set({ requireTwoFactor: true })
        .where(eq(organization.id, "u1"))
        .run();
      expect(await manages(keys.admin)).toEqual(SHUT);
      expect((await call(teamRoute, keys.adminRead)).status).toBe(403);
      const refused = await call(teamRoute, keys.admin);
      expect(refused.body.error).toMatchObject({ code: "forbidden" });
      // The owner's keys, and an admin who has set up two-factor, go on.
      expect(await manages(keys.owner)).toEqual(OPEN);
      db.update(user)
        .set({ twoFactorEnabled: true })
        .where(eq(user.id, "adm"))
        .run();
      expect(await manages(keys.admin)).toEqual(OPEN);
    });

    it("is refused once the maker is a member, or off the team", async () => {
      db.update(member)
        .set({ role: "member" })
        .where(eq(member.id, "mb-adm"))
        .run();
      expect(await manages(keys.admin)).toEqual(SHUT);
      db.update(member)
        .set({ role: "admin" })
        .where(eq(member.id, "mb-adm"))
        .run();
      expect(await manages(keys.admin)).toEqual(OPEN);
      db.delete(member).where(eq(member.id, "mb-adm")).run();
      expect(await manages(keys.admin)).toEqual(SHUT);
    });
  });

  it("invites with the dashboard's mail, renews, replaces and cancels an invitation", async () => {
    vi.stubEnv("SMTP_HOST", "smtp.example.net");
    const invited = await call(inviteRoute, keys.owner, {
      body: { email: "Dee@Example.com", role: "member" },
    });
    expect(invited.status, JSON.stringify(invited.body)).toBe(201);
    expect(invited.body).toMatchObject({
      renewed: false,
      invitation: { email: "dee@example.com", role: "member", mailed: true },
    });
    const id = (invited.body.invitation as { id: string }).id;
    const row = db.select().from(invitation).get()!;
    expect(row).toMatchObject({
      id,
      organizationId: "u1",
      status: "pending",
      inviterId: "u1",
    });
    expect(row.expiresAt.getTime()).toBeGreaterThan(
      Date.now() + 6 * 86_400_000,
    );
    const mail = mailTo(sent.mail, "dee@example.com");
    expect(mail).toBeTruthy();
    expect(`${mail!.text}${mail!.html}`).toContain(`/invite/${id}`);
    expect(actions()).toEqual(["person.invited"]);

    // The same role is a reminder; another role is a new invitation.
    const again = await call(inviteRoute, keys.admin, {
      body: { email: "dee@example.com", role: "member" },
    });
    expect(again).toMatchObject({
      status: 200,
      body: { renewed: true, invitation: { id } },
    });
    const other = await call(inviteRoute, keys.owner, {
      body: { email: "dee@example.com", role: "admin" },
    });
    expect(other.status).toBe(201);
    const rows = db.select().from(invitation).all();
    expect(rows.filter((r) => r.status === "pending")).toHaveLength(1);
    expect(rows.find((r) => r.id === id)?.status).toBe("canceled");

    const listed = await call(teamRoute, keys.owner);
    expect(listed.body.invitations).toEqual([
      expect.objectContaining({ email: "dee@example.com", role: "admin" }),
    ]);
    const newest = (other.body.invitation as { id: string }).id;
    const cancelled = await call(cancelInvitationRoute, keys.owner, {
      method: "DELETE",
      params: { invitationId: newest },
    });
    expect(cancelled.status).toBe(204);
    expect(actions()).toContain("invitation.cancelled");
    const gone = await call(cancelInvitationRoute, keys.owner, {
      method: "DELETE",
      params: { invitationId: newest },
    });
    expect(gone.status).toBe(404);
  });

  it("refuses an owner role, a person already on the team, and one more than the server allows", async () => {
    for (const body of [
      { email: "dee@example.com", role: "owner" },
      { email: "not an address", role: "member" },
      { email: "dee@example.com" },
    ]) {
      const res = await call(inviteRoute, keys.owner, { body });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    const member = await call(inviteRoute, keys.owner, {
      body: { email: "mo@example.com", role: "member" },
    });
    expect(member.status).toBe(409);
    // Three people sit on the team, and an open invitation holds the fourth place.
    vi.stubEnv("MAX_TEAM", "4");
    const fourth = await call(inviteRoute, keys.admin, {
      body: { email: "dee@example.com", role: "member" },
    });
    expect(fourth.status).toBe(201);
    const fifth = await call(inviteRoute, keys.owner, {
      body: { email: "eve@example.com", role: "member" },
    });
    expect(fifth).toMatchObject({
      status: 422,
      body: { error: { code: "limit_reached" } },
    });
    expect(db.select().from(invitation).all()).toHaveLength(1);
  });

  it("changes a role, cancels the invitations of an admin made a member, and never touches the owner", async () => {
    await call(inviteRoute, keys.admin, {
      body: { email: "dee@example.com", role: "member" },
    }).then(() => undefined);
    db.insert(invitation)
      .values({
        id: "inv-by-ada",
        organizationId: "u1",
        email: "fay@example.com",
        role: "member",
        status: "pending",
        expiresAt: new Date(Date.now() + 86_400_000),
        createdAt: new Date(T),
        inviterId: "adm",
      })
      .run();
    const promoted = await call(changeRoleRoute, keys.owner, {
      method: "PATCH",
      params: { memberId: "mb-mem" },
      body: { role: "admin" },
    });
    expect(promoted).toMatchObject({
      status: 200,
      body: { member: { email: "mo@example.com", role: "admin" } },
    });
    expect(actions()).toContain("role.changed");
    const demoted = await call(changeRoleRoute, keys.owner, {
      method: "PATCH",
      params: { memberId: "mb-adm" },
      body: { role: "member" },
    });
    expect(demoted.status).toBe(200);
    expect(
      db.select().from(invitation).where(eq(invitation.id, "inv-by-ada")).get()
        ?.status,
    ).toBe("canceled");
    const bad = await call(changeRoleRoute, keys.owner, {
      method: "PATCH",
      params: { memberId: "mb-mem" },
      body: { role: "owner" },
    });
    expect(bad.status).toBe(400);
    // The owner's row is member id u1's: no key, not even the owner's, changes or removes it.
    const ownerRow = db
      .select()
      .from(member)
      .where(and(eq(member.organizationId, "u1"), eq(member.userId, "u1")))
      .get()!;
    for (const secret of [keys.owner, keys.admin]) {
      const role = await call(changeRoleRoute, secret, {
        method: "PATCH",
        params: { memberId: ownerRow.id },
        body: { role: "member" },
      });
      expect(role).toMatchObject({ status: 403 });
      expect(String(role.body.error?.message)).toMatch(/owner/);
      const removal = await call(removeMemberRoute, secret, {
        method: "DELETE",
        params: { memberId: ownerRow.id },
      });
      expect(removal.status).toBe(403);
    }
    expect(
      db.select().from(member).where(eq(member.id, ownerRow.id)).get()?.role,
    ).toBe("owner");
    expect(
      (
        await call(changeRoleRoute, keys.owner, {
          method: "PATCH",
          params: { memberId: "nope" },
          body: { role: "admin" },
        })
      ).status,
    ).toBe(404);
  });

  it("removes a person, with the keys they made and the invitations they sent, and says so in the log", async () => {
    const made = key("u1", "Mo's", "write", null, "mem");
    db.insert(invitation)
      .values({
        id: "inv-by-mo",
        organizationId: "u1",
        email: "gus@example.com",
        role: "member",
        status: "pending",
        expiresAt: new Date(Date.now() + 86_400_000),
        createdAt: new Date(T),
        inviterId: "mem",
      })
      .run();
    const removed = await call(removeMemberRoute, keys.admin, {
      method: "DELETE",
      params: { memberId: "mb-mem" },
    });
    expect(removed.status).toBe(204);
    expect(
      db.select().from(member).where(eq(member.id, "mb-mem")).get(),
    ).toBeUndefined();
    expect(findApiKey(made.secret, db)).toBeUndefined();
    expect(findApiKey(keys.member, db)).toBeUndefined();
    expect(
      db.select().from(invitation).where(eq(invitation.id, "inv-by-mo")).get()
        ?.status,
    ).toBe("canceled");
    expect(actions()).toEqual(
      expect.arrayContaining([
        "person.removed",
        "invitation.cancelled",
        "api-key.revoked",
      ]),
    );
    // A read key does not remove anyone.
    const read = await call(removeMemberRoute, keys.adminRead, {
      method: "DELETE",
      params: { memberId: "mb-adm" },
    });
    expect(read.status).toBe(403);
  });
});

describe("API keys", () => {
  it("lists them with their prefix and use, and never the key or its hash", async () => {
    const list = await call(keysRoute, keys.owner);
    expect(list.status).toBe(200);
    const listed = list.body.keys as Array<Record<string, unknown>>;
    expect(listed.length).toBe(7);
    expect(listed.find((k) => k.name === "Read")).toEqual({
      id: expect.any(String),
      name: expect.any(String),
      prefix: expect.stringMatching(/^sk_/),
      access: expect.stringMatching(/^(read|write)$/),
      pageId: null,
      madeBy: null,
      createdAt: expect.any(String),
      lastUsedAt: null,
    });
    const text = JSON.stringify(list.body);
    expect(text).not.toContain("keyHash");
    expect(text).not.toContain(hashKey(keys.owner));
    expect(text).not.toContain(keys.owner);
    // The owner's key was used by this very call.
    const again = await call(keysRoute, keys.owner);
    const used = (again.body.keys as Array<{ id: string; lastUsedAt: string }>)
      .filter((k) => k.id === ownerKeyId)
      .map((k) => k.lastUsedAt);
    expect(used[0]).toEqual(expect.any(String));
    for (const secret of [keys.ownerRead, keys.admin, keys.adminRead])
      expect((await call(keysRoute, secret)).status).toBe(200);
  });

  it("makes a key that works, shows its secret once, and revokes it", async () => {
    const made = await call(makeKeyRoute, keys.owner, {
      body: { name: "Deploys", access: "write", pageId: "p2" },
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const secret = made.body.secret as string;
    expect(secret).toMatch(/^sk_/);
    expect(made.body.key).toMatchObject({
      name: "Deploys",
      access: "write",
      pageId: "p2",
      prefix: secret.slice(0, 9),
    });
    const row = findApiKey(secret, db)!;
    expect(row).toMatchObject({ userId: "u1", access: "write", pageId: "p2" });
    expect(actions()).toEqual(["api-key.created"]);
    // The list never shows the secret again.
    const list = await call(keysRoute, keys.owner);
    expect(JSON.stringify(list.body)).not.toContain(secret);

    const revoked = await call(revokeKeyRoute, keys.admin, {
      method: "DELETE",
      params: { keyId: row.id },
    });
    expect(revoked.status).toBe(204);
    expect(findApiKey(secret, db)).toBeUndefined();
    expect(actions()).toContain("api-key.revoked");
    const gone = await call(revokeKeyRoute, keys.admin, {
      method: "DELETE",
      params: { keyId: row.id },
    });
    expect(gone.status).toBe(404);
    // An admin's key makes keys that go with the admin.
    const byAdmin = await call(makeKeyRoute, keys.admin, {
      body: { name: "Ada's CI" },
    });
    expect(byAdmin.status).toBe(201);
    expect(
      db.select().from(apiKey).where(eq(apiKey.name, "Ada's CI")).get(),
    ).toMatchObject({ createdBy: "adm", access: "read", pageId: null });
  });

  it("makes no key broader than the one making it", async () => {
    // A key that only reads makes none, and does not revoke one.
    for (const body of [
      { name: "Sneaky", access: "write" },
      { name: "Sneaky", access: "read" },
    ]) {
      const res = await call(makeKeyRoute, keys.ownerRead, { body });
      expect(res).toMatchObject({
        status: 403,
        body: { error: { code: "read_only" } },
      });
    }
    // A key held to one page makes keys for that page only.
    const own = await call(makeKeyRoute, keys.page, {
      body: { name: "Same page", access: "write", pageId: "p1" },
    });
    expect(own.status, JSON.stringify(own.body)).toBe(201);
    expect(own.body.key).toMatchObject({ pageId: "p1", access: "write" });
    const left = await call(makeKeyRoute, keys.page, {
      body: { name: "Defaults to its page" },
    });
    expect(left.body.key).toMatchObject({ pageId: "p1", access: "read" });
    for (const body of [
      { name: "Other page", pageId: "p2" },
      { name: "Every page", pageId: null },
      { name: "Their page", pageId: "p9" },
    ]) {
      const res = await call(makeKeyRoute, keys.page, { body });
      expect(res.status, JSON.stringify(body)).toBe(403);
      expect(res.body.error?.code).toBe("out_of_reach");
    }
    // It lists and revokes the keys held to its page, and no others.
    const list = await call(keysRoute, keys.page);
    expect(
      (list.body.keys as Array<{ pageId: string | null }>).every(
        (k) => k.pageId === "p1",
      ),
    ).toBe(true);
    const keyOfOwner = db
      .select()
      .from(apiKey)
      .where(eq(apiKey.name, "CI"))
      .get()!;
    const revoke = await call(revokeKeyRoute, keys.page, {
      method: "DELETE",
      params: { keyId: keyOfOwner.id },
    });
    expect(revoke.status).toBe(404);
    expect(
      db.select().from(apiKey).where(eq(apiKey.id, keyOfOwner.id)).get(),
    ).toBeTruthy();
    // A member's key makes none, and another team's key makes one for its own team.
    expect(
      (await call(makeKeyRoute, keys.member, { body: { name: "Mo" } })).status,
    ).toBe(403);
    const theirs = await call(makeKeyRoute, keys.other, {
      body: { name: "Theirs", pageId: "p1" },
    });
    expect(theirs.status).toBe(400);
    for (const body of [
      { access: "write" },
      { name: "", access: "write" },
      { name: "x".repeat(61) },
      { name: "Odd", access: "admin" },
    ]) {
      const res = await call(makeKeyRoute, keys.owner, { body });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  it("follows an access token's person and scope, and ties the keys it makes to the connection", () => {
    // The grant the token stands for, which the keys it makes name.
    db.insert(oauthClient)
      .values({
        id: "c1",
        kind: "registered",
        name: "Claude",
        redirectUris: "[]",
        applicationType: "native",
        createdAt: T,
      })
      .run();
    db.insert(oauthGrant)
      .values({
        id: "g1",
        clientId: "c1",
        userId: "adm",
        teamId: "u1",
        scope: "read write",
        resource: "https://statoss.test/api/v1",
        createdAt: T,
        expiresAt: T + 30 * 86_400_000,
      })
      .run();
    const token = (
      personId: string,
      write: boolean,
      extra: { appId?: string | null } = {},
    ): Caller => ({
      key: {
        id: "oauth_g1",
        userId: "u1",
        name: "Claude",
        keyHash: "",
        prefix: "oauth",
        access: write ? "write" : "read",
        pageId: null,
        lastUsedAt: null,
        createdAt: new Date(T),
        createdBy: personId,
        oauthGrantId: null,
        oauthApp: null,
      },
      userId: "u1",
      write,
      oauth: {
        grantId: "g1",
        clientId: "c1",
        clientName: "Claude",
        personId,
        personEmail: `${personId}@example.com`,
        scope: write ? "read write" : "read",
        appId: extra.appId ?? null,
        path: "/api/v1/keys",
      },
    });
    // An admin's token with write makes keys that belong to the admin.
    const made = createKeyFor(
      db,
      token("adm", true),
      null,
      { name: "From a token", access: "write" },
      T,
    );
    expect(made.key).toMatchObject({
      name: "From a token",
      access: "write",
      madeBy: "Claude",
    });
    expect(
      db.select().from(apiKey).where(eq(apiKey.id, made.key.id)).get(),
    ).toMatchObject({ createdBy: "adm", oauthGrantId: "g1" });
    // The list names the app that made it, and no one for the others.
    const listed = listKeys(db, token("adm", false)).keys;
    expect(listed.find((k) => k.id === made.key.id)?.madeBy).toBe("Claude");
    expect(listed.filter((k) => k.madeBy !== null)).toHaveLength(1);
    expect(
      db.select().from(apiKey).where(eq(apiKey.id, made.key.id)).get(),
    ).toMatchObject({ oauthApp: "Claude" });
    // It works while the grant does, and after the grant has run out.
    expect(findApiKey(made.secret, db)).toBeTruthy();
    expect(findApiKey(made.secret, db)).toBeTruthy();
    // A token that only reads, a member's token and a token held to one app make none.
    for (const caller of [
      token("adm", false),
      token("mem", false),
      token("mem", true),
      token("adm", true, { appId: "ap1" }),
    ])
      expect(() => createKeyFor(db, caller, null, { name: "No" }, T)).toThrow();
    expect(() => listKeys(db, token("mem", false))).toThrow(/owner and admins/);
    expect(() => listKeys(db, token("adm", false, { appId: "ap1" }))).toThrow(
      /one app/,
    );
  });

  it("keeps an account to 25 keys", async () => {
    const have = db.select().from(apiKey).where(eq(apiKey.userId, "u1")).all();
    for (let i = have.length; i < 25; i++)
      key("u1", `k${i}`, "read", null, null);
    const res = await call(makeKeyRoute, keys.owner, {
      body: { name: "26th" },
    });
    expect(res).toMatchObject({
      status: 422,
      body: { error: { code: "limit_reached" } },
    });
    expect(String(res.body.error?.message)).toMatch(/25 keys/);
  });
});
