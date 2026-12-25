import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import {
  alertDestination,
  invitation,
  member,
  statusPage,
  subscriber,
  user,
} from "@/db/schema";
import type { Caller } from "./api";
import { resetMailGuard } from "./mail-guard";
import { ensureOwnTeam } from "./teams";
import { testDb } from "./test-db";

// Mail is caught, not sent.
const sent = vi.hoisted(() => ({ mail: vi.fn(), subscriberMail: vi.fn() }));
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

const { accountTools, callableTools } = await import("./mcp-tools");

afterEach(() => {
  vi.unstubAllEnvs();
});

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
let db: ReturnType<typeof testDb>["db"];

const caller = (over: Partial<Caller["key"]> = {}, write = true): Caller => ({
  key: {
    id: "k1",
    userId: "u1",
    name: "agent",
    keyHash: "x",
    prefix: "sk_abcdef",
    access: write ? "write" : "read",
    pageId: null,
    lastUsedAt: null,
    createdAt: new Date(0),
    createdBy: null,
    oauthGrantId: null,
    oauthApp: null,
    ...over,
  },
  userId: "u1",
  write,
});

function tool(c: Caller, name: string) {
  const found = accountTools(c, null).find((t) => t.name === name);
  if (!found) throw new Error(`no tool ${name}`);
  return found;
}

const run = async (c: Caller, name: string, args: Record<string, unknown>) =>
  (await tool(c, name).run(args)) as Record<string, unknown>;

const ACCOUNT_TOOLS = [
  "list_alert_destinations",
  "add_alert_destination",
  "update_alert_destination",
  "remove_alert_destination",
  "resend_destination_link",
  "test_alert_destination",
  "get_alert_settings",
  "update_alert_settings",
  "test_page_alerts",
  "list_subscribers",
  "add_subscriber",
  "remove_subscriber",
  "get_team",
  "invite_member",
  "cancel_invitation",
  "change_member_role",
  "remove_member",
  "list_api_keys",
  "create_api_key",
  "revoke_api_key",
];
const READING = [
  "list_alert_destinations",
  "get_alert_settings",
  "list_subscribers",
  "get_team",
  "list_api_keys",
];

beforeEach(() => {
  sent.mail.mockClear();
  sent.subscriberMail.mockClear();
  resetMailGuard();
  const handle = testDb();
  globals.__statossDb = handle;
  db = handle.db;
  ensureOwnTeam(db, { id: "u1", name: "Owner" });
  db.insert(user)
    .values({ id: "mem", name: "Mo", email: "mo@example.com" })
    .run();
  db.insert(member)
    .values({
      id: "mb-mem",
      organizationId: "u1",
      userId: "mem",
      role: "member",
      createdAt: new Date(1),
    })
    .run();
});

describe("the account's setup tools", () => {
  it("are all there for a key that writes, and only the reading ones for a key that does not", () => {
    const names = accountTools(caller()).map((t) => t.name);
    for (const name of ACCOUNT_TOOLS) expect(names).toContain(name);
    const reading = accountTools(caller({}, false)).map((t) => t.name);
    expect(ACCOUNT_TOOLS.filter((n) => reading.includes(n))).toEqual(READING);
    // A call to one that writes is refused, not unknown.
    const call = callableTools(caller({}, false)).find(
      (t) => t.name === "create_api_key",
    )!;
    expect(() => call.run({ name: "x" })).toThrow("This key can only read.");
  });

  it("add a subscriber that gets the confirmation mail and is not confirmed, and remove it", async () => {
    await expect(
      Promise.resolve().then(() =>
        run(caller(), "add_subscriber", {
          pageId: "p1",
          email: "ana@example.com",
        }),
      ),
    ).rejects.toThrow(/sends no email/);
    vi.stubEnv("SMTP_HOST", "smtp.example.com");
    const added = await run(caller(), "add_subscriber", {
      pageId: "p1",
      email: "ana@example.com",
    });
    expect(added).toMatchObject({
      created: true,
      confirmationSent: true,
      subscriber: { target: "ana@example.com", confirmed: false },
    });
    expect(sent.subscriberMail).toHaveBeenCalledTimes(1);
    expect(db.select().from(subscriber).get()?.confirmedAt).toBeNull();
    const listed = await run(caller(), "list_subscribers", {
      pageId: "p1",
      status: "unconfirmed",
    });
    expect(listed.subscribers).toHaveLength(1);
    const id = (added.subscriber as { id: string }).id;
    expect(
      await run(caller(), "remove_subscriber", {
        pageId: "p1",
        subscriberId: id,
      }),
    ).toEqual({ removed: id });
    expect(db.select().from(subscriber).all()).toEqual([]);
  });

  it("add a destination, point a page at it and test it", async () => {
    const added = await run(caller(), "add_alert_destination", {
      kind: "email",
      target: "ops@example.com",
      pageIds: ["p1"],
    });
    expect(added).toMatchObject({
      created: true,
      destination: { confirmed: false, pageIds: ["p1"] },
    });
    expect(sent.mail).toHaveBeenCalledTimes(1);
    const id = (added.destination as { id: string }).id;
    const settings = await run(caller(), "get_alert_settings", {
      pageId: "p1",
    });
    expect(settings.settings).toMatchObject({ destinationIds: [id] });
    // Not confirmed: the page's test sends to the account's address only.
    const test = (await run(caller(), "test_page_alerts", {
      pageId: "p1",
    })) as { results: Array<{ destinationId: string }> };
    expect(test.results.map((r) => r.destinationId)).toEqual(["account"]);
    expect(
      await run(caller(), "remove_alert_destination", { destinationId: id }),
    ).toEqual({ removed: id });
    expect(db.select().from(alertDestination).all()).toEqual([]);
  });

  it("keep the team to its owner and admins, and the owner out of reach", async () => {
    vi.stubEnv("SMTP_HOST", "smtp.example.com");
    const owner = caller();
    const invited = await run(owner, "invite_member", {
      email: "dee@example.com",
      role: "admin",
    });
    expect(invited).toMatchObject({ invitation: { mailed: true } });
    expect(db.select().from(invitation).all()).toHaveLength(1);
    const team = (await run(owner, "get_team", {})) as {
      members: Array<{ id: string; userId: string }>;
    };
    const ownerRow = team.members.find((m) => m.userId === "u1")!;
    await expect(
      Promise.resolve().then(() =>
        run(owner, "change_member_role", {
          memberId: ownerRow.id,
          role: "member",
        }),
      ),
    ).rejects.toThrow(/owner/);
    await expect(
      Promise.resolve().then(() =>
        run(owner, "remove_member", { memberId: ownerRow.id }),
      ),
    ).rejects.toThrow(/owner/);
    // A key a member made does none of it.
    const mine = caller({ createdBy: "mem" });
    for (const [name, args] of [
      ["get_team", {}],
      ["invite_member", { email: "x@example.com", role: "member" }],
      ["list_api_keys", {}],
      ["create_api_key", { name: "x" }],
    ] as const)
      await expect(
        Promise.resolve().then(() => run(mine, name, args)),
      ).rejects.toThrow(/owner and admins/);
    expect(
      db.select().from(member).where(eq(member.userId, "u1")).all(),
    ).toHaveLength(1);
  });

  it("make a key once and revoke it, and hold a one-page key to its page", async () => {
    db.insert(statusPage)
      .values({ id: "p2", userId: "u1", name: "Shop", slug: "shop" })
      .run();
    const owner = caller();
    const made = (await run(owner, "create_api_key", {
      name: "CI",
      access: "write",
      pageId: "p2",
    })) as { key: { id: string }; secret: string };
    expect(made.secret).toMatch(/^sk_/);
    const listed = JSON.stringify(await run(owner, "list_api_keys", {}));
    expect(listed).toContain(made.key.id);
    expect(listed).not.toContain(made.secret);
    // A key held to p2 makes keys for p2, and none broader.
    const onePage = caller({ pageId: "p2" });
    await expect(
      Promise.resolve().then(() =>
        run(onePage, "create_api_key", { name: "Wide", pageId: "p1" }),
      ),
    ).rejects.toThrow(/one page/);
    await expect(
      Promise.resolve().then(() => run(onePage, "list_alert_destinations", {})),
    ).rejects.toThrow(/one page/);
    expect(await run(owner, "revoke_api_key", { keyId: made.key.id })).toEqual({
      revoked: made.key.id,
    });
  });
});
