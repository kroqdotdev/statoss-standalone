import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import {
  alertSource,
  escalationPolicy,
  member,
  schedule,
  user,
} from "@/db/schema";
import { createSource, sourceKeyHash } from "../on-call";
import { shiftsBetween, type Layer } from "../schedules";
import { ensureOwnTeam } from "../teams";
import { testDb } from "../test-db";
import { applyPlan } from "./apply";
import { readOpsgenie } from "./opsgenie";
import { readPagerDuty, turnUnit } from "./pagerduty";
import type { ImportPlan } from "./types";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const NOW = Date.UTC(2026, 9, 6, 10);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MONDAY = "2026-09-28T07:00:00Z"; // 09:00 in Copenhagen
const KEY_V2 = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
const KEY_V1 = "B2C3D4E5F60718293A4B5C6D7E8F90A1";
const TEAM = [
  { userId: "u1", email: "owner@example.com" },
  { userId: "u2", email: "two@example.com" },
];

/** A fetch that answers from a table of paths, and keeps what it was asked. */
function fakeFetch(routes: Record<string, unknown>) {
  const asked: Array<{ path: string; headers: Record<string, string> }> = [];
  const fn = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const path = u.pathname;
    asked.push({
      path: path + u.search,
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    const body = routes[path];
    if (body === undefined) return new Response("{}", { status: 404 });
    return new Response(
      JSON.stringify(typeof body === "function" ? body(u) : body),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      },
    );
  });
  return { fetch: fn as unknown as typeof fetch, asked };
}

const pdLayers = {
  weekly: {
    id: "L1",
    name: "Weekly",
    start: MONDAY,
    end: null,
    rotation_virtual_start: MONDAY,
    rotation_turn_length_seconds: 7 * 86400,
    users: [
      { user: { id: "PU1" } },
      { user: { id: "PU3" } },
      { user: { id: "PU2" } },
    ],
    restrictions: [],
  },
  office: {
    id: "L2",
    name: "Office",
    start: MONDAY,
    end: null,
    rotation_virtual_start: MONDAY,
    rotation_turn_length_seconds: 86400,
    users: [{ user: { id: "PU2" } }],
    restrictions: [1, 2, 3, 4, 5].map((d) => ({
      type: "weekly_restriction",
      start_day_of_week: d,
      start_time_of_day: "09:00:00",
      duration_seconds: 3 * 3600,
    })),
  },
};

/** PagerDuty's own view of who is on call, from layers in its order. */
function finalEntries(order: Array<"weekly" | "office">) {
  // Dana, not in the team, holds her own turn in PagerDuty's view.
  const toUs: Record<string, string> = { PU1: "u1", PU2: "u2", PU3: "x3" };
  const back: Record<string, string> = { u1: "PU1", u2: "PU2", x3: "PU3" };
  const layers: Layer[] = order.map((k, position) => {
    const l = pdLayers[k];
    const members = l.users.map((x) => toUs[x.user.id]).filter(Boolean);
    return {
      id: k,
      position,
      name: l.name,
      unit: k === "weekly" ? "week" : "day",
      length: 1,
      startsAt: Date.parse(MONDAY),
      endsAt: null,
      members,
      restriction:
        k === "office"
          ? { days: [1, 2, 3, 4, 5], start: "09:00", end: "12:00" }
          : null,
    };
  });
  return shiftsBetween(
    layers,
    [],
    NOW,
    NOW + 14 * DAY,
    "Europe/Copenhagen",
  ).map((s) => ({
    start: new Date(s.start).toISOString(),
    end: new Date(s.end).toISOString(),
    user: { id: back[s.userId] },
  }));
}

function pagerDutyRoutes(entries: unknown[]) {
  return {
    "/users": {
      users: [
        { id: "PU1", name: "Anna", email: "Owner@Example.com" },
        { id: "PU2", name: "Ines", email: "two@example.com" },
        { id: "PU3", name: "Dana", email: "dana@elsewhere.example" },
      ],
      more: false,
    },
    "/schedules": { schedules: [{ id: "PS1" }], more: false },
    "/schedules/PS1": {
      schedule: {
        id: "PS1",
        name: "Primary",
        time_zone: "Europe/Copenhagen",
        // Listed highest first; the check against final_schedule finds that.
        schedule_layers: [pdLayers.office, pdLayers.weekly],
        final_schedule: { rendered_schedule_entries: entries },
      },
    },
    "/schedules/PS1/overrides": {
      overrides: [
        {
          start: new Date(NOW + DAY).toISOString(),
          end: new Date(NOW + DAY + 8 * HOUR).toISOString(),
          user: { id: "PU2" },
        },
        {
          start: new Date(NOW + DAY).toISOString(),
          end: new Date(NOW + DAY + 8 * HOUR).toISOString(),
          user: { id: "PU3" },
        },
      ],
    },
    "/escalation_policies": {
      escalation_policies: [
        {
          id: "PE1",
          name: "Production",
          num_loops: 2,
          escalation_rules: [
            {
              escalation_delay_in_minutes: 30,
              targets: [{ id: "PS1", type: "schedule_reference" }],
            },
            {
              escalation_delay_in_minutes: 25,
              targets: [
                { id: "PU1", type: "user_reference" },
                { id: "PU3", type: "user_reference" },
              ],
            },
          ],
        },
      ],
      more: false,
    },
    "/services": {
      services: [
        {
          id: "PSV1",
          name: "Payments",
          escalation_policy: { id: "PE1" },
          integrations: [
            {
              id: "PI1",
              type: "events_api_v2_inbound_integration",
              summary: "Grafana",
              integration_key: KEY_V2,
            },
            {
              id: "PI2",
              type: "generic_events_api_inbound_integration",
              summary: "Zabbix",
            },
            {
              id: "PI3",
              type: "generic_email_inbound_integration",
              summary: "Email",
            },
          ],
        },
      ],
      more: false,
    },
    "/services/PSV1/integrations/PI2": {
      integration: { integration_key: KEY_V1 },
    },
  };
}

function readPd(entries: unknown[] = finalEntries(["weekly", "office"])) {
  const f = fakeFetch(pagerDutyRoutes(entries));
  return {
    asked: f.asked,
    plan: readPagerDuty({
      key: "pd-read-only",
      eu: false,
      team: TEAM,
      now: NOW,
      fetch: f.fetch,
      base: "https://api.pagerduty.com",
    }),
  };
}

describe("reading PagerDuty", () => {
  it("matches people by email and sends the key as PagerDuty asks", async () => {
    const { plan, asked } = readPd();
    const p = await plan;
    expect(p.people).toEqual({
      matched: 2,
      missing: ["dana@elsewhere.example"],
    });
    expect(asked[0].headers.authorization).toBe("Token token=pd-read-only");
  });

  it("maps layers, limits and overrides, and keeps the order PagerDuty's own view agrees with", async () => {
    const p = await readPd().plan;
    const [s] = p.schedules;
    expect(s).toMatchObject({
      ref: "PS1",
      name: "Primary",
      timeZone: "Europe/Copenhagen",
    });
    // Lowest priority first: Weekly under Office.
    expect(s.layers.map((l) => l.name)).toEqual(["Weekly", "Office"]);
    // Dana's turn goes to the next person, so the cycle keeps its weeks.
    expect(s.layers[0]).toMatchObject({
      unit: "week",
      length: 1,
      members: ["u1", "u2", "u2"],
      restriction: null,
    });
    expect(s.layers[1].restriction).toEqual({
      days: [1, 2, 3, 4, 5],
      start: "09:00",
      end: "12:00",
    });
    expect(s.overrides).toEqual([
      { userId: "u2", startsAt: NOW + DAY, endsAt: NOW + DAY + 8 * HOUR },
    ]);
    expect(p.notes.join("\n")).toContain(
      "dana@elsewhere.example is not in the team",
    );
    expect(p.notes.join("\n")).not.toContain("differs from PagerDuty");
  });

  it("says so when no layer order agrees with PagerDuty", async () => {
    const p = await readPd([
      {
        start: new Date(NOW).toISOString(),
        end: new Date(NOW + 14 * DAY).toISOString(),
        user: { id: "PU1" },
      },
    ]).plan;
    expect(p.notes.join("\n")).toContain("differs from PagerDuty");
  });

  it("maps policies, snapping waits, and services to sources that keep their keys", async () => {
    const p = await readPd().plan;
    expect(p.policies).toEqual([
      {
        ref: "PE1",
        name: "Production",
        repeat: 2,
        levels: [
          { delayMinutes: 30, targets: [{ kind: "schedule", ref: "PS1" }] },
          { delayMinutes: 20, targets: [{ kind: "user", id: "u1" }] },
        ],
      },
    ]);
    expect(p.sources).toEqual([
      {
        ref: "PI1",
        name: "Payments, Grafana",
        key: KEY_V2,
        via: "pagerduty",
        from: "Payments, Events API v2",
        policyRef: "PE1",
      },
      {
        ref: "PI2",
        name: "Payments, Zabbix",
        key: KEY_V1.toLowerCase(),
        via: "pagerduty-v1",
        from: "Payments, Events API v1",
        policyRef: "PE1",
      },
    ]);
    const notes = p.notes.join("\n");
    expect(notes).toContain("waits 20 minutes, not 25");
    expect(notes).toContain("Email sends in a format of its own");
  });

  it("reads turns in whole hours, days and weeks only", () => {
    expect(turnUnit(7 * 86400)).toEqual({ unit: "week", length: 1 });
    expect(turnUnit(2 * 86400)).toEqual({ unit: "day", length: 2 });
    expect(turnUnit(12 * 3600)).toEqual({ unit: "hour", length: 12 });
    expect(turnUnit(90 * 60)).toBeNull();
  });

  it("names a refused key", async () => {
    const fn = vi.fn(async () => new Response("{}", { status: 401 }));
    await expect(
      readPagerDuty({
        key: "bad",
        eu: false,
        team: TEAM,
        now: NOW,
        fetch: fn as unknown as typeof fetch,
        base: "https://x",
      }),
    ).rejects.toThrow("PagerDuty refused the key");
  });
});

function opsgenieRoutes() {
  return {
    "/v2/users": {
      data: [
        { id: "OU1", username: "owner@example.com" },
        { id: "OU2", username: "two@example.com" },
      ],
      paging: {},
    },
    "/v2/schedules": {
      data: [
        {
          id: "OS1",
          name: "Ops",
          timezone: "Europe/Copenhagen",
          enabled: true,
          rotations: [
            {
              id: "OR1",
              name: "Days",
              startDate: MONDAY,
              type: "weekly",
              length: 1,
              participants: [
                { type: "user", username: "owner@example.com" },
                { type: "user", username: "two@example.com" },
              ],
              timeRestriction: {
                type: "time-of-day",
                restriction: {
                  startHour: 8,
                  startMin: 0,
                  endHour: 20,
                  endMin: 0,
                },
              },
            },
            {
              id: "OR2",
              name: "Nights",
              startDate: MONDAY,
              type: "daily",
              length: 1,
              participants: [{ type: "user", id: "OU2" }],
              timeRestriction: {
                type: "time-of-day",
                restriction: {
                  startHour: 20,
                  startMin: 0,
                  endHour: 8,
                  endMin: 0,
                },
              },
            },
          ],
        },
      ],
    },
    "/v2/schedules/OS1/overrides": {
      data: [
        {
          user: { type: "user", username: "two@example.com" },
          startDate: new Date(NOW + DAY).toISOString(),
          endDate: new Date(NOW + DAY + 4 * HOUR).toISOString(),
          rotations: [{ id: "OR1" }],
        },
      ],
    },
    "/v2/escalations": {
      data: [
        {
          id: "OE1",
          name: "Main",
          rules: [
            {
              condition: "if-not-acked",
              notifyType: "default",
              delay: { timeAmount: 10 },
              recipient: { type: "user", username: "owner@example.com" },
            },
            {
              condition: "if-not-acked",
              notifyType: "default",
              delay: { timeAmount: 0 },
              recipient: { type: "schedule", id: "OS1", name: "Ops" },
            },
            {
              condition: "if-not-acked",
              notifyType: "default",
              delay: { timeAmount: 10 },
              recipient: { type: "team", name: "SRE" },
            },
          ],
          repeat: { waitInterval: 20, count: 1 },
        },
      ],
    },
    "/v2/integrations": {
      data: [
        {
          id: "OI1",
          name: "Prometheus prod",
          type: "Prometheus",
          enabled: true,
        },
        { id: "OI2", name: "Datadog", type: "Datadog", enabled: true },
      ],
    },
  };
}

describe("reading Opsgenie", () => {
  async function read() {
    const f = fakeFetch(opsgenieRoutes());
    const plan = await readOpsgenie({
      key: "og-key",
      eu: true,
      team: TEAM,
      now: NOW,
      fetch: f.fetch,
      base: "https://api.eu.opsgenie.com",
    });
    return { plan, asked: f.asked };
  }

  it("makes each rotation a schedule, since Opsgenie pages them all at once", async () => {
    const { plan, asked } = await read();
    expect(asked[0].headers.authorization).toBe("GenieKey og-key");
    expect(plan.schedules.map((s) => [s.ref, s.name])).toEqual([
      ["OS1:OR1", "Ops, Days"],
      ["OS1:OR2", "Ops, Nights"],
    ]);
    expect(plan.schedules[0].layers[0]).toMatchObject({
      unit: "week",
      members: ["u1", "u2"],
      restriction: {
        days: [1, 2, 3, 4, 5, 6, 7],
        start: "08:00",
        end: "20:00",
      },
    });
    expect(plan.schedules[1].layers[0].restriction).toEqual({
      days: [1, 2, 3, 4, 5, 6, 7],
      start: "20:00",
      end: "08:00",
    });
    expect(plan.schedules[0].overrides).toHaveLength(1);
    expect(plan.schedules[1].overrides).toHaveLength(0);
  });

  it("turns delays from the alert's start into waits between levels", async () => {
    const { plan } = await read();
    expect(plan.policies[0]).toEqual({
      ref: "OE1",
      name: "Main",
      repeat: 1,
      levels: [
        {
          delayMinutes: 10,
          targets: [
            { kind: "schedule", ref: "OS1:OR1" },
            { kind: "schedule", ref: "OS1:OR2" },
          ],
        },
        { delayMinutes: 20, targets: [{ kind: "user", id: "u1" }] },
      ],
    });
    expect(plan.notes.join("\n")).toContain("a rule for a team is left out");
  });

  it("makes Alert API integrations sources with new keys", async () => {
    const { plan } = await read();
    expect(plan.sources).toEqual([
      {
        ref: "OI1",
        name: "Prometheus prod",
        key: null,
        via: "opsgenie",
        from: "Prometheus prod, Prometheus",
        policyRef: null,
      },
    ]);
    expect(plan.notes.join("\n")).toContain(
      "Datadog (Datadog) sends in a format of its own",
    );
  });
});

// ---------------------------------------------------------------------------
// Making it.

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
function db() {
  return globals.__statossDb!.db;
}

beforeEach(() => {
  vi.stubEnv("STAFF_EMAILS", "owner@example.com");
  const handle = testDb();
  globals.__statossDb = handle;
  ensureOwnTeam(handle.db, { id: "u1", name: "Owner" });
  handle.db
    .insert(user)
    .values({ id: "u2", name: "Two", email: "two@example.com" })
    .run();
  handle.db
    .insert(member)
    .values({
      id: "m2",
      organizationId: "u1",
      userId: "u2",
      role: "member",
      createdAt: new Date(NOW),
    })
    .run();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("applying an import", () => {
  const page = { id: "p1", userId: "u1" };

  it("previews without making anything", async () => {
    const plan = await readPd().plan;
    const out = applyPlan(db(), { id: "u1" }, page, plan, NOW, true);
    expect(out.schedules).toHaveLength(1);
    expect(out.policies).toHaveLength(1);
    expect(out.sources).toHaveLength(2);
    expect(db().select().from(schedule).all()).toEqual([]);
    expect(db().select().from(alertSource).all()).toEqual([]);
  });

  it("makes schedules, policies and sources that keep their keys and page through the policy", async () => {
    const plan = await readPd().plan;
    const out = applyPlan(db(), { id: "u1" }, page, plan, NOW, false);
    expect(out.schedules[0]).toMatchObject({
      name: "Primary",
      rotations: 2,
      overrides: 1,
    });
    expect(db().select().from(schedule).get()?.importedFrom).toBe(
      "pagerduty:PS1",
    );
    const policy = db().select().from(escalationPolicy).get()!;
    expect(policy.importedFrom).toBe("pagerduty:PE1");
    const kept = db()
      .select()
      .from(alertSource)
      .where(eq(alertSource.keyHash, sourceKeyHash(KEY_V2)))
      .get();
    expect(kept).toMatchObject({
      paging: "own",
      escalationPolicyId: policy.id,
    });
    expect(out.sources.every((s) => s.keptKey)).toBe(true);
  });

  it("leaves what was imported before as it is", async () => {
    const plan = await readPd().plan;
    applyPlan(db(), { id: "u1" }, page, plan, NOW, false);
    const again = applyPlan(db(), { id: "u1" }, page, plan, NOW, false);
    expect(again.schedules).toEqual([]);
    expect(again.policies).toEqual([]);
    expect(again.sources).toEqual([]);
    expect(db().select().from(schedule).all()).toHaveLength(1);
    expect(again.notes.join("\n")).toContain("imported before");
  });

  it("gives a new key when another team's source has it", async () => {
    db()
      .insert(user)
      .values({ id: "x1", name: "Other", email: "x@example.com" })
      .run();
    ensureOwnTeam(db(), { id: "x1", name: "Other" });
    const { statusPage } = await import("@/db/schema");
    db()
      .insert(statusPage)
      .values({ id: "px", userId: "x1", name: "Theirs", slug: "theirs" })
      .run();
    const theirs = createSource(
      db(),
      { id: "px", userId: "x1" },
      { name: "Theirs", key: KEY_V2 },
      NOW,
      10,
    );
    expect("source" in theirs).toBe(true);
    const plan: ImportPlan = { ...(await readPd().plan) };
    const out = applyPlan(db(), { id: "u1" }, page, plan, NOW, false);
    const grafana = out.sources.find((s) => s.name === "Payments, Grafana")!;
    expect(grafana.keptKey).toBe(false);
    expect(grafana.key).not.toBe(KEY_V2);
    expect(out.notes.join("\n")).toContain("its key is already in use");
  });
});

describe("after the first review", () => {
  it("keeps a rotation's cycle when someone is left out or holds two turns", async () => {
    const { turnsFor } = await import("./types");
    expect(turnsFor(["a", null, "b", "a"])).toEqual(["a", "b", "b", "a"]);
    expect(turnsFor([null, "a"])).toEqual(["a", "a"]);
    expect(turnsFor([null, null])).toBeNull();
  });

  it("starts a later PagerDuty layer at its first handoff, and carries a dropped level's wait", async () => {
    const routes = pagerDutyRoutes([]);
    const later = new Date(NOW + 30 * DAY).toISOString();
    (
      routes["/schedules/PS1"] as { schedule: { schedule_layers: unknown[] } }
    ).schedule.schedule_layers = [
      pdLayers.weekly,
      { ...pdLayers.office, start: later },
    ];
    (
      routes["/escalation_policies"] as {
        escalation_policies: Array<{ escalation_rules: unknown[] }>;
      }
    ).escalation_policies[0].escalation_rules = [
      {
        escalation_delay_in_minutes: 15,
        targets: [{ id: "PU1", type: "user_reference" }],
      },
      {
        escalation_delay_in_minutes: 15,
        targets: [{ id: "PU3", type: "user_reference" }],
      },
      {
        escalation_delay_in_minutes: 30,
        targets: [{ id: "PU2", type: "user_reference" }],
      },
    ];
    const f = fakeFetch(routes);
    const p = await readPagerDuty({
      key: "k",
      eu: false,
      team: TEAM,
      now: NOW,
      fetch: f.fetch,
      base: "https://x",
    });
    // The later layer starts at its first handoff on or after its start:
    // daily at 09:00 Copenhagen, the day after 11:00 on 5 Nov.
    const office = p.schedules[0].layers.find((l) => l.name === "Office")!;
    expect(office.startsAt).toBe(Date.UTC(2026, 10, 6, 8));
    expect(p.notes.join("\n")).toContain("it starts at its first handoff");
    // Level 2 had nobody in the team: level 3 is still paged at 30 minutes.
    expect(p.policies[0].levels.map((l) => l.delayMinutes)).toEqual([30, 30]);
    expect(f.asked.some((a) => a.path.includes("time_zone"))).toBe(false);
  });

  it("reads Opsgenie's repeat off, and says when a wait is snapped", async () => {
    const routes = opsgenieRoutes();
    (
      routes["/v2/escalations"] as {
        data: Array<{ rules: unknown[]; repeat: unknown }>;
      }
    ).data[0] = {
      ...(routes["/v2/escalations"] as { data: Array<Record<string, unknown>> })
        .data[0],
      rules: [
        {
          delay: { timeAmount: 0 },
          recipient: { type: "user", username: "owner@example.com" },
        },
        {
          delay: { timeAmount: 7 },
          recipient: { type: "user", username: "two@example.com" },
        },
      ],
      repeat: { waitInterval: 0, count: 1 },
    } as never;
    const f = fakeFetch(routes);
    const p = await readOpsgenie({
      key: "k",
      eu: false,
      team: TEAM,
      now: NOW,
      fetch: f.fetch,
      base: "https://x",
    });
    expect(p.policies[0].repeat).toBe(0);
    expect(p.policies[0].levels[0].delayMinutes).toBe(5);
    expect(p.notes.join("\n")).toContain("waits 5 minutes, not 7");
  });

  it("does not make an Opsgenie source again on a second import", async () => {
    const f = fakeFetch(opsgenieRoutes());
    const plan = await readOpsgenie({
      key: "k",
      eu: false,
      team: TEAM,
      now: NOW,
      fetch: f.fetch,
      base: "https://x",
    });
    applyPlan(db(), { id: "u1" }, { id: "p1", userId: "u1" }, plan, NOW, false);
    const again = applyPlan(
      db(),
      { id: "u1" },
      { id: "p1", userId: "u1" },
      plan,
      NOW,
      false,
    );
    expect(again.sources).toEqual([]);
    expect(db().select().from(alertSource).all()).toHaveLength(1);
    expect(db().select().from(alertSource).get()?.importedFrom).toBe(
      "opsgenie:OI1",
    );
  });

  it("gives up on a read that takes too long", async () => {
    const { reader } = await import("./http");
    const slow = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_, reject) =>
          init.signal?.addEventListener("abort", () =>
            reject(new Error("aborted")),
          ),
        ),
    );
    const r = reader(
      slow as unknown as typeof fetch,
      "https://x",
      {},
      "PagerDuty",
      50,
    );
    await expect(r.get("/users")).rejects.toThrow(
      "PagerDuty took too long to read",
    );
  });
});

describe("after the second review", () => {
  it("checks a schedule of one layer against PagerDuty's view too", async () => {
    const routes = pagerDutyRoutes([
      {
        start: new Date(NOW).toISOString(),
        end: new Date(NOW + 14 * DAY).toISOString(),
        user: { id: "PU2" },
      },
    ]);
    (
      routes["/schedules/PS1"] as { schedule: { schedule_layers: unknown[] } }
    ).schedule.schedule_layers = [
      { ...pdLayers.weekly, users: [{ user: { id: "PU1" } }] },
    ];
    const f = fakeFetch(routes);
    const p = await readPagerDuty({
      key: "k",
      eu: false,
      team: TEAM,
      now: NOW,
      fetch: f.fetch,
      base: "https://x",
    });
    expect(p.notes.join("\n")).toContain("differs from PagerDuty");
  });

  it("says when a policy imported before no longer names a schedule made again", async () => {
    const plan = await readPd().plan;
    applyPlan(db(), { id: "u1" }, { id: "p1", userId: "u1" }, plan, NOW, false);
    db().delete(schedule).run();
    const again = applyPlan(
      db(),
      { id: "u1" },
      { id: "p1", userId: "u1" },
      plan,
      NOW,
      false,
    );
    expect(again.schedules).toHaveLength(1);
    expect(again.notes.join("\n")).toContain(
      "Policy Production does not name the new schedule Primary",
    );
  });

  it("says when sources that follow the page page nobody", async () => {
    const f = fakeFetch(opsgenieRoutes());
    const plan = await readOpsgenie({
      key: "k",
      eu: false,
      team: TEAM,
      now: NOW,
      fetch: f.fetch,
      base: "https://x",
    });
    const out = applyPlan(
      db(),
      { id: "u1" },
      { id: "p1", userId: "u1" },
      plan,
      NOW,
      false,
    );
    expect(out.notes.join("\n")).toContain(
      "Example has no escalation policy, so sources that follow it page nobody.",
    );
  });
});
