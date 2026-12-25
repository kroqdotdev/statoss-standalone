import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import { incident, monitor, statusPage, user } from "@/db/schema";
import type { Caller } from "./api";
import type { PageWithMonitors } from "./status-data";

// Subscriber mail is counted, not sent.
const mailSubscribers = vi.fn(() => Promise.resolve(0));
vi.mock("./subscribers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./subscribers")>()),
  mailSubscribers: () => mailSubscribers(),
}));

const { accountTools, publicTools } = await import("./mcp-tools");
const { annotationsOf } = await import("./mcp");

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
const NOW = Date.now();

const caller: Caller = {
  key: {
    id: "k1",
    userId: "u1",
    name: "agent",
    keyHash: "x",
    prefix: "x",
    access: "write",
    pageId: null,
    lastUsedAt: null,
    createdAt: new Date(0),
    createdBy: null,
    oauthGrantId: null,
    oauthApp: null,
  },
  userId: "u1",
  write: true,
};

function run(name: string, args: Record<string, unknown>) {
  const tool = accountTools(caller).find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool.run(args) as Record<string, unknown>;
}

beforeEach(() => {
  mailSubscribers.mockClear();
  const handle = openDb(":memory:");
  globals.__statossDb = handle;
  handle.db
    .insert(user)
    .values({ id: "u1", name: "Owner", email: "owner@example.com" })
    .run();
  handle.db
    .insert(statusPage)
    .values({ id: "p1", userId: "u1", name: "Acme", slug: "acme" })
    .run();
  handle.db
    .insert(monitor)
    .values([
      { id: "m1", pageId: "p1", name: "API", url: "https://a.example" },
      { id: "m2", pageId: "p1", name: "Web", url: "https://b.example" },
    ])
    .run();
});

describe("the MCP incident tools", () => {
  it("open an incident with a state per monitor, backdated, without telling anyone", () => {
    const started = new Date(NOW - 30 * 60_000).toISOString();
    const result = run("open_incident", {
      pageId: "p1",
      title: "Slow API",
      monitors: [
        { id: "m1", impact: "degraded" },
        { id: "m2", impact: "major" },
      ],
      startedAt: started,
      notify: false,
    });
    expect(result).toMatchObject({
      impact: "major",
      startedAt: started,
      monitors: [
        { id: "m1", impact: "degraded" },
        { id: "m2", impact: "major" },
      ],
    });
    expect(mailSubscribers).not.toHaveBeenCalled();
  });

  it("file one that is already over", () => {
    const result = run("open_incident", {
      pageId: "p1",
      title: "Outage last night",
      startedAt: new Date(NOW - 10 * 3600_000).toISOString(),
      resolvedAt: new Date(NOW - 9 * 3600_000).toISOString(),
    });
    expect(result.resolvedAt).not.toBeNull();
    expect(mailSubscribers).not.toHaveBeenCalled();
  });

  it("plan a quiet window with the reminders asked for, and post an update without mail", () => {
    const window = run("schedule_maintenance", {
      pageId: "p1",
      title: "Upgrade",
      startsAt: new Date(NOW + 48 * 3600_000).toISOString(),
      endsAt: new Date(NOW + 49 * 3600_000).toISOString(),
      remind: ["day"],
      notify: false,
    });
    expect(window.remind).toEqual(["day"]);
    const row = globals.__statossDb!.db.select().from(incident).get();
    expect(row).toMatchObject({
      quiet: true,
      remindDay: true,
      remindHour: false,
    });
    const opened = run("open_incident", { pageId: "p1", title: "Errors" });
    mailSubscribers.mockClear();
    run("post_update", {
      pageId: "p1",
      incidentId: opened.id,
      message: "Looking.",
      notify: false,
    });
    expect(mailSubscribers).not.toHaveBeenCalled();
  });

  it("plan a window that repeats, in its zone, and show the repeat", () => {
    const window = run("schedule_maintenance", {
      pageId: "p1",
      title: "Backup",
      startsAt: new Date(NOW + 48 * 3600_000).toISOString(),
      endsAt: new Date(NOW + 49 * 3600_000).toISOString(),
      repeat: "weekly",
      timezone: "Europe/Copenhagen",
    });
    expect(window.repeat).toMatchObject({
      every: "weekly",
      timezone: "Europe/Copenhagen",
      stoppedAt: null,
    });
    expect(() =>
      run("schedule_maintenance", {
        pageId: "p1",
        title: "x",
        startsAt: new Date(NOW + 3600_000).toISOString(),
        endsAt: new Date(NOW + 7200_000).toISOString(),
        repeat: "daily",
      }),
    ).toThrow(/weekly or monthly/);
  });

  it("refuse arguments that do not read", () => {
    expect(() =>
      run("open_incident", { pageId: "p1", title: "x", notify: "no" }),
    ).toThrow("Pass true or false.");
    expect(() =>
      run("schedule_maintenance", {
        pageId: "p1",
        title: "x",
        startsAt: new Date(NOW + 3600_000).toISOString(),
        endsAt: new Date(NOW + 7200_000).toISOString(),
        remind: ["week"],
      }),
    ).toThrow(/remind/);
  });
});

describe("the tools' annotations", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("are read-only for every reading tool, destructive for changes in place, and open for what reaches people", () => {
    const tools = [
      ...accountTools(caller),
      ...publicTools({ name: "Acme" } as PageWithMonitors),
    ];
    expect(tools.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        "list_alerts",
        "list_apps",
        "apply_schema_change",
      ]),
    );
    const destructive = [
      "apply_schema_change",
      "undo_schema_change",
      "update_app",
      "update_project",
      "remove_app",
      "revoke_app_key",
      "update_alert_rule",
      "remove_alert_rule",
      "apply_dashboard_change",
      "acknowledge_alert",
      "resolve_alert",
      "snooze_alert",
      "update_issue",
      "update_issues",
      "merge_issues",
      "remove_view",
      "update_log_alert",
      "remove_log_alert",
      "update_page",
      "set_custom_domain",
      "remove_custom_domain",
      "delete_page",
      "update_page_access",
      "update_monitor",
      "delete_monitor",
      "update_incident",
      "delete_incident",
      "update_alert_destination",
      "remove_alert_destination",
      "update_alert_settings",
      "remove_subscriber",
      "cancel_invitation",
      "change_member_role",
      "remove_member",
      "revoke_api_key",
    ];
    const open = [
      "check_custom_domain",
      "check_monitor",
      "set_custom_domain",
      "update_page_access",
      "update_incident",
      "create_monitor",
      "open_incident",
      "schedule_maintenance",
      "post_update",
      "record_deploy",
      "acknowledge_alert",
      "resolve_alert",
      "snooze_alert",
      "update_issue",
      "update_issues",
      "merge_issues",
      "add_alert_destination",
      "resend_destination_link",
      "test_alert_destination",
      "test_page_alerts",
      "add_subscriber",
      "invite_member",
    ];
    for (const t of tools) {
      const hints = annotationsOf(t);
      expect(hints.openWorldHint, t.name).toBe(open.includes(t.name));
      expect(hints.readOnlyHint, t.name).toBe(!t.write);
      expect(hints.destructiveHint, t.name).toBe(
        t.write ? destructive.includes(t.name) : undefined,
      );
    }
  });
});
