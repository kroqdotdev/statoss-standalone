import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import { auditEvent, monitor, statusPage, user } from "@/db/schema";
import { eq } from "drizzle-orm";
import { ensureOwnTeam } from "@/lib/teams";
import {
  addDestination,
  pageTicked,
  setPageTicks,
} from "@/lib/alert-destinations";

// The actions read the signed-in user from better-auth and touch Next's
// cache and navigation. All three are replaced so the server's limits and
// the database writes can be tested on their own.

// The signed-in person is in u1's team, not its owner, so a check left on
// the person rather than the team finds nothing. Their role in it is
// "owner" unless a test says otherwise.
const who = vi.hoisted(() => ({
  role: "owner" as "owner" | "admin" | "member",
}));
vi.mock("@/lib/session", () => {
  const session = {
    user: { id: "m1", email: "member@example.com", name: "Member" },
    session: { activeOrganizationId: "u1" },
  };
  const team = () => ({
    id: "u1",
    name: "Owner",
    role: who.role,
    ownerEmail: "owner@example.com",
  });
  return {
    requireSession: () => Promise.resolve(session),
    requireTeam: () => Promise.resolve({ session, team: team() }),
  };
});
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
}));
// Test alerts are caught: each channel given is answered as sent.
const sendAlerts = vi.fn();
vi.mock("@/lib/alerts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/alerts")>()),
  sendAlerts: (channels: unknown, event: unknown) =>
    sendAlerts(channels, event),
}));

const {
  addMonitor,
  addMonitors,
  clearCustomDomain,
  createPage,
  deletePage,
  updatePage,
  sendTestAlert,
  setCustomDomain,
  updateAlertSettings,
} = await import("./actions");

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [k, v] of Object.entries(fields)) data.set(k, v);
  return data;
}

function db() {
  return globals.__statossDb!.db;
}

function addPage(
  id: string,
  extra: Partial<typeof statusPage.$inferInsert> = {},
) {
  db()
    .insert(statusPage)
    .values({ id, userId: "u1", name: id, slug: id, ...extra })
    .run();
}

afterEach(() => {
  vi.unstubAllEnvs();
});

beforeEach(() => {
  who.role = "owner";
  const handle = openDb(":memory:");
  globals.__statossDb = handle;
  handle.db
    .insert(user)
    .values([
      { id: "u1", name: "Owner", email: "owner@example.com" },
      { id: "m1", name: "Member", email: "member@example.com" },
    ])
    .run();
  // The team the audit log is kept under, as sign-up makes it.
  ensureOwnTeam(handle.db, { id: "u1", name: "Owner" });
  sendAlerts.mockReset();
  sendAlerts.mockImplementation(
    (destinations: Array<{ id: string; kind: string }>) =>
      Promise.resolve(
        destinations.map((d) => ({
          destinationId: d.id,
          channel: d.kind,
          ok: true,
        })),
      ),
  );
});

describe("sendTestAlert", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends a page five test emails an hour", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-24T08:00:00Z"));
    addPage("p1");
    for (let i = 0; i < 5; i++)
      expect(await sendTestAlert({}, form({ pageId: "p1" }))).toEqual({
        ok: true,
        message: "Sent to email to owner@example.com.",
      });
    expect(await sendTestAlert({}, form({ pageId: "p1" }))).toEqual({
      error: "Too many test emails. Try again in an hour.",
    });
    expect(sendAlerts).toHaveBeenCalledTimes(5);
    vi.setSystemTime(new Date("2026-09-24T09:00:00Z"));
    expect(await sendTestAlert({}, form({ pageId: "p1" }))).toMatchObject({
      ok: true,
    });
    expect(sendAlerts).toHaveBeenCalledTimes(6);
  });

  it("still tries the other channels once the page's test emails are used up", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-24T14:00:00Z"));
    addPage("p1");
    addPage("p2");
    const slack = addDestination(
      db(),
      "u1",
      {
        kind: "slack",
        target: "https://hooks.slack.com/services/T/B/x",
        label: "#ops in Acme",
      },
      1,
    ).row;
    setPageTicks(db(), "u1", "p1", [slack.id]);
    for (let i = 0; i < 5; i++) await sendTestAlert({}, form({ pageId: "p1" }));
    expect(await sendTestAlert({}, form({ pageId: "p1" }))).toEqual({
      ok: true,
      message:
        "Sent to Slack #ops in Acme. Email skipped: too many test emails this hour.",
    });
    expect(sendAlerts.mock.calls.at(-1)?.[0]).toEqual([
      {
        id: slack.id,
        name: "#ops in Acme",
        kind: "slack",
        url: "https://hooks.slack.com/services/T/B/x",
      },
    ]);
    // Each page has its own five.
    expect(await sendTestAlert({}, form({ pageId: "p2" }))).toEqual({
      ok: true,
      message: "Sent to email to owner@example.com.",
    });
  });
});

describe("updateAlertSettings", () => {
  function multi(fields: Array<[string, string]>): FormData {
    const data = new FormData();
    for (const [k, v] of fields) data.append(k, v);
    return data;
  }

  it("ticks the account's destinations and adds a new one, ticked here", async () => {
    addPage("p1");
    const pager = addDestination(
      db(),
      "u1",
      { kind: "pagerduty", target: "pd-1" },
      1,
    ).row;
    expect(
      await updateAlertSettings(
        {},
        multi([
          ["pageId", "p1"],
          ["alertsEnabled", "on"],
          ["destination", pager.id],
          ["kind", "slack"],
          ["target", "https://hooks.slack.com/services/T/B/x"],
        ]),
      ),
    ).toEqual({ ok: true });
    const page = db()
      .select()
      .from(statusPage)
      .where(eq(statusPage.id, "p1"))
      .get()!;
    expect(page.alertOwnerEmail).toBe(false);
    expect(pageTicked(db(), "p1").map((d) => d.kind)).toEqual([
      "pagerduty",
      "slack",
    ]);
  });

  it("leaves a stranger's address waiting and takes the account's own as the box", async () => {
    addPage("p1");
    await updateAlertSettings(
      {},
      multi([
        ["pageId", "p1"],
        ["alertsEnabled", "on"],
        ["kind", "email"],
        ["target", "ops@example.com"],
      ]),
    );
    const [ops] = pageTicked(db(), "p1");
    expect(ops).toMatchObject({ target: "ops@example.com", confirmedAt: null });
    await updateAlertSettings(
      {},
      multi([
        ["pageId", "p1"],
        ["alertsEnabled", "on"],
        ["destination", ops.id],
        ["kind", "email"],
        ["target", "Owner@Example.com"],
      ]),
    );
    expect(pageTicked(db(), "p1")).toHaveLength(1);
    expect(
      db().select().from(statusPage).where(eq(statusPage.id, "p1")).get()
        ?.alertOwnerEmail,
    ).toBe(true);
  });

  it("stops at the most destinations a page sends to", async () => {
    addPage("p1");
    const ids = Array.from(
      { length: 20 },
      (_, i) =>
        addDestination(db(), "u1", { kind: "pagerduty", target: `key-${i}` }, 1)
          .row.id,
    );
    const fields: Array<[string, string]> = [
      ["pageId", "p1"],
      ...ids.map((id): [string, string] => ["destination", id]),
    ];
    expect(await updateAlertSettings({}, multi(fields))).toEqual({ ok: true });
    expect(
      await updateAlertSettings(
        {},
        multi([...fields, ["kind", "pagerduty"], ["target", "key-new"]]),
      ),
    ).toEqual({ error: "A page sends to at most 20 destinations." });
    expect(pageTicked(db(), "p1")).toHaveLength(20);
  });
});

describe("deletePage", () => {
  it("leaves the page in place for a member and sends them back to its settings", async () => {
    addPage("p1");
    who.role = "member";
    await expect(deletePage(form({ pageId: "p1" }))).rejects.toThrow(
      "redirect:/app/p1/settings",
    );
    expect(
      db().select().from(statusPage).where(eq(statusPage.id, "p1")).get(),
    ).toBeDefined();
  });

  it("deletes the page for an admin and for the owner", async () => {
    for (const role of ["admin", "owner"] as const) {
      addPage("p1");
      who.role = role;
      await expect(deletePage(form({ pageId: "p1" }))).rejects.toThrow(
        /^redirect:\/app$/,
      );
      expect(
        db().select().from(statusPage).where(eq(statusPage.id, "p1")).get(),
      ).toBeUndefined();
    }
  });
});

describe("updatePage", () => {
  it("logs an address change with the old and new address", async () => {
    addPage("p1");
    expect(
      await updatePage(
        {},
        form({ pageId: "p1", name: "Acme", slug: "acme-status" }),
      ),
    ).toMatchObject({ ok: true });
    expect(db().select().from(auditEvent).get()).toMatchObject({
      action: "page.changed",
      targetLabel: "Acme",
      detail: "settings, was p1, address p1 to acme-status",
    });
  });
});

describe("createPage", () => {
  it("creates the page with an assigned address and sends the owner to the monitors", async () => {
    await expect(createPage({}, form({ name: "Northwind" }))).rejects.toThrow(
      /^redirect:\/app\/[A-Za-z0-9_-]+\/monitors\?setup=1$/,
    );
    const pages = db().select().from(statusPage).all();
    expect(pages).toHaveLength(1);
    expect(pages[0].slug).toMatch(/^northwind-[a-z0-9]{4}$/);
  });

  it("starts from one address: named after the site, with it as the first monitor", async () => {
    await expect(
      createPage({}, form({ url: "api.northwind.com/health" })),
    ).rejects.toThrow(/^redirect:/);
    const [page] = db().select().from(statusPage).all();
    expect(page.name).toBe("Northwind");
    expect(
      db()
        .select({ name: monitor.name, url: monitor.url, type: monitor.type })
        .from(monitor)
        .where(eq(monitor.pageId, page.id))
        .all(),
    ).toEqual([
      {
        name: "api.northwind.com",
        url: "https://api.northwind.com/health",
        type: "http",
      },
    ]);
  });

  it("makes nothing when the address does not read", async () => {
    expect(
      await createPage({}, form({ name: "X", url: "ftp://example.com" })),
    ).toMatchObject({ error: expect.any(String) });
    expect(db().select().from(statusPage).all()).toHaveLength(0);
  });

  it("stops at the server's page count", async () => {
    vi.stubEnv("MAX_PAGES", "1");
    addPage("first");
    expect(await createPage({}, form({ name: "Second" }))).toEqual({
      error: "This server allows a team 1 status page.",
    });
    expect(db().select().from(statusPage).all()).toHaveLength(1);
  });

  it("takes the typed address and refuses one that is taken", async () => {
    await expect(
      createPage({}, form({ name: "Northwind", slug: "Northwind" })),
    ).rejects.toThrow(/^redirect:/);
    expect(db().select().from(statusPage).get()?.slug).toBe("northwind");
    expect(
      await createPage({}, form({ name: "Other", slug: "northwind" })),
    ).toEqual({ error: "That address is taken. Pick another." });
  });
});

describe("addMonitors", () => {
  it("adds one monitor per address, and skips what is there or unreadable", async () => {
    addPage("p1");
    expect(
      await addMonitor(
        {},
        form({ pageId: "p1", name: "", url: "https://acme.com" }),
      ),
    ).toEqual({ ok: true });
    const result = await addMonitors(
      {},
      form({
        pageId: "p1",
        urls: "acme.com\nacme.com/api, shop.acme.com\nftp://nope\n\nstatus.acme.com",
        groupName: "Web",
      }),
    );
    expect(result).toMatchObject({ ok: true });
    expect(result.message).toMatch(
      /^Added 3 monitors\. Skipped acme\.com \(already on the page\), ftp:\/\/nope \(/,
    );
    expect(
      db()
        .select({ name: monitor.name, group: monitor.groupName })
        .from(monitor)
        .where(eq(monitor.pageId, "p1"))
        .all()
        .map((m) => `${m.name}|${m.group ?? ""}`),
    ).toEqual([
      "acme.com|",
      "acme.com/api|Web",
      "shop.acme.com|Web",
      "status.acme.com|Web",
    ]);
  });

  it("keeps a comma inside an address", async () => {
    addPage("p1");
    await addMonitors(
      {},
      form({ pageId: "p1", urls: "a.example/q?ids=1,2, b.example;" }),
    );
    expect(
      db()
        .select({ url: monitor.url })
        .from(monitor)
        .all()
        .map((m) => m.url),
    ).toEqual(["https://a.example/q?ids=1,2", "https://b.example"]);
  });

  it("says what was left out at the server's limit", async () => {
    vi.stubEnv("MAX_MONITORS_PER_PAGE", "1");
    addPage("p1");
    const result = await addMonitors(
      {},
      form({ pageId: "p1", urls: "a.example\nb.example\nc.example" }),
    );
    expect(result).toEqual({
      ok: true,
      message:
        "Added one monitor. This server allows 1 monitor on a page. 2 addresses were left out.",
    });
  });
});

describe("addMonitor", () => {
  it("stops at the server's monitor count", async () => {
    vi.stubEnv("MAX_MONITORS_PER_PAGE", "2");
    addPage("p1");
    const fields = { pageId: "p1", name: "API", url: "https://example.com" };
    expect(await addMonitor({}, form(fields))).toEqual({ ok: true });
    expect(await addMonitor({}, form({ ...fields, name: "Second" }))).toEqual({
      ok: true,
    });
    expect(await addMonitor({}, form({ ...fields, name: "Third" }))).toEqual({
      error: "This server allows 2 monitors on a page.",
    });
    expect(
      db().select().from(monitor).where(eq(monitor.pageId, "p1")).all(),
    ).toHaveLength(2);
  });

  it("refuses a page that belongs to someone else", async () => {
    db()
      .insert(user)
      .values({ id: "u2", name: "Other", email: "other@example.com" })
      .run();
    db()
      .insert(statusPage)
      .values({ id: "theirs", userId: "u2", name: "Theirs", slug: "theirs" })
      .run();
    await expect(
      addMonitor(
        {},
        form({ pageId: "theirs", name: "API", url: "https://example.com" }),
      ),
    ).rejects.toThrow("redirect:/app");
  });
});

describe("setCustomDomain", () => {
  it("stores the domain, written plainly, and serves it at once", async () => {
    addPage("p1");
    expect(
      await setCustomDomain(
        {},
        form({ pageId: "p1", domain: " Status.Example.com " }),
      ),
    ).toEqual({ ok: true, message: "status.example.com saved." });
    expect(db().select().from(statusPage).get()?.customDomain).toBe(
      "status.example.com",
    );
  });

  it("refuses an empty field and a domain on another page", async () => {
    addPage("p1");
    addPage("p2", { customDomain: "status.example.com" });
    expect(
      await setCustomDomain({}, form({ pageId: "p1", domain: "" })),
    ).toMatchObject({ error: expect.any(String) });
    expect(
      await setCustomDomain(
        {},
        form({ pageId: "p1", domain: "status.example.com" }),
      ),
    ).toEqual({ error: "That domain is already on another page." });
    expect(
      db().select().from(statusPage).where(eq(statusPage.id, "p1")).get()
        ?.customDomain,
    ).toBeNull();
  });

  it("names the old hostname when a domain is replaced or removed", async () => {
    addPage("p1", { customDomain: "status.example.com" });
    await setCustomDomain(
      {},
      form({ pageId: "p1", domain: "status.example.org" }),
    );
    await clearCustomDomain({}, form({ pageId: "p1" }));
    expect(db().select().from(statusPage).get()?.customDomain).toBeNull();
    expect(
      db()
        .select()
        .from(auditEvent)
        .all()
        .map((e) => e.detail),
    ).toEqual([
      "domain status.example.com to status.example.org",
      "domain status.example.org removed",
    ]);
  });
});
