import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import {
  member,
  schedule,
  scheduleOverride,
  slackMember,
  user,
  type Schedule,
} from "@/db/schema";
import { addDestination } from "./alert-destinations";
import {
  cancelCover,
  openCoverRequests,
  requestCover,
  takeCover,
} from "./cover";
import type { Mail } from "./mail";
import {
  tellCoverAsked,
  tellCoverTaken,
  tellHandoff,
  type NoticeDeps,
} from "./on-call-notices";
import { tendSchedules } from "./schedule-jobs";
import { addLayer, createSchedule, teamSchedule } from "./schedules";
import {
  linkGroup,
  readHandle,
  saveWorkspace,
  slackProblem,
  syncGroup,
} from "./slack-groups";
import { ensureOwnTeam } from "./teams";
import { testDb } from "./test-db";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };

const T = Date.UTC(2026, 9, 6, 12);
const HOUR = 60 * 60_000;
const CPH = "Europe/Copenhagen";

beforeEach(() => {
  vi.stubEnv("SLACK_API_URL", "https://slack.test");
  const handle = testDb();
  globals.__statossDb = handle;
  handle.db
    .insert(user)
    .values([
      { id: "ana", name: "Ana", email: "ana@example.com" },
      { id: "bo", name: "Bo", email: "bo@example.com" },
    ])
    .run();
  ensureOwnTeam(handle.db, { id: "u1", name: "Owner" });
  handle.db
    .insert(member)
    .values(
      ["ana", "bo"].map((id) => ({
        id: `m-${id}`,
        organizationId: "u1",
        userId: id,
        role: "member",
        createdAt: new Date(T),
      })),
    )
    .run();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function db() {
  return globals.__statossDb!.db;
}

/** A schedule with Ana on call all day, every day, and Bo the week after. */
function made(): Schedule {
  const r = createSchedule(db(), "u1", { name: "Primary", timeZone: CPH }, T);
  if ("error" in r) throw new Error(r.error);
  const layer = addLayer(db(), r.schedule, {
    name: "Weekly",
    unit: "week",
    length: 1,
    startsAt: T - HOUR,
    endsAt: null,
    members: ["ana", "bo"],
    restriction: null,
  });
  if ("error" in layer) throw new Error(layer.error);
  return teamSchedule(db(), "u1", r.schedule.id)!;
}

function fakeDeps() {
  const mails: Mail[] = [];
  const posts: Array<{ url: string; body: string }> = [];
  const deps: NoticeDeps = {
    mail: async (m) => {
      mails.push(m);
    },
    fetch: (async (url: string | URL, init?: RequestInit) => {
      posts.push({ url: String(url), body: String(init?.body ?? "") });
      return new Response("ok", { status: 200 });
    }) as typeof fetch,
  };
  return { deps, mails, posts };
}

function slackChannel(s: Schedule) {
  const row = addDestination(
    db(),
    "u1",
    { kind: "slack", target: "https://hooks.slack.com/services/x" },
    T,
  ).row;
  db()
    .update(schedule)
    .set({ slackDestinationId: row.id })
    .where(eq(schedule.id, s.id))
    .run();
  return teamSchedule(db(), "u1", s.id)!;
}

describe("cover requests", () => {
  it("are taken by the first to press, who gets an override", () => {
    const s = made();
    const asked = requestCover(
      db(),
      s,
      "ana",
      { startsAt: T + HOUR, endsAt: T + 5 * HOUR, note: "Dentist" },
      T,
    );
    if ("error" in asked) throw new Error(asked.error);
    expect(openCoverRequests(db(), s.id, T)).toHaveLength(1);
    const taken = takeCover(db(), s, asked.request.id, "bo", T + 1000);
    if ("error" in taken) throw new Error(taken.error);
    expect(taken.request).toMatchObject({ takenBy: "bo", takenAt: T + 1000 });
    const override = db().select().from(scheduleOverride).get();
    expect(override).toMatchObject({
      userId: "bo",
      startsAt: T + HOUR,
      endsAt: T + 5 * HOUR,
      id: taken.request.overrideId,
    });
    expect(takeCover(db(), s, asked.request.id, "u1", T + 2000)).toEqual({
      error: "Someone took it already.",
    });
    expect(openCoverRequests(db(), s.id, T)).toHaveLength(0);
  });

  it("cover only what is left of a stretch that began", () => {
    const s = made();
    const asked = requestCover(
      db(),
      s,
      "ana",
      { startsAt: T, endsAt: T + 4 * HOUR },
      T - HOUR,
    );
    if ("error" in asked) throw new Error(asked.error);
    takeCover(db(), s, asked.request.id, "bo", T + HOUR);
    expect(db().select().from(scheduleOverride).get()?.startsAt).toBe(T + HOUR);
  });

  it("refuse the asker taking their own, and people outside the team", () => {
    const s = made();
    db()
      .insert(user)
      .values({ id: "eve", name: "Eve", email: "eve@example.com" })
      .run();
    const asked = requestCover(
      db(),
      s,
      "ana",
      { startsAt: T + HOUR, endsAt: T + 2 * HOUR },
      T,
    );
    if ("error" in asked) throw new Error(asked.error);
    expect(takeCover(db(), s, asked.request.id, "ana", T)).toMatchObject({
      error: expect.stringContaining("Withdraw it"),
    });
    expect(takeCover(db(), s, asked.request.id, "eve", T)).toMatchObject({
      error: expect.stringContaining("team"),
    });
    expect(
      requestCover(db(), s, "eve", { startsAt: T, endsAt: T + HOUR }, T),
    ).toMatchObject({ error: expect.stringContaining("team") });
    expect(
      requestCover(db(), s, "ana", { startsAt: T, endsAt: T - HOUR }, T),
    ).toEqual({ error: "It has to end after it starts." });
  });

  it("are withdrawn by the asker or a manager, not by others", () => {
    const s = made();
    const asked = requestCover(
      db(),
      s,
      "ana",
      { startsAt: T + HOUR, endsAt: T + 2 * HOUR },
      T,
    );
    if ("error" in asked) throw new Error(asked.error);
    expect(
      cancelCover(
        db(),
        s,
        asked.request.id,
        { userId: "bo", manager: false },
        T,
      ),
    ).toBe("Only the person who asked can withdraw it.");
    expect(
      cancelCover(
        db(),
        s,
        asked.request.id,
        { userId: "ana", manager: false },
        T,
      ),
    ).toBeNull();
    expect(takeCover(db(), s, asked.request.id, "bo", T)).toEqual({
      error: "That request was withdrawn.",
    });
  });

  it("mail the rotation's other people and post in the channel", async () => {
    const s = slackChannel(made());
    const asked = requestCover(
      db(),
      s,
      "ana",
      { startsAt: T + HOUR, endsAt: T + 5 * HOUR, note: "Dentist" },
      T,
    );
    if ("error" in asked) throw new Error(asked.error);
    const { deps, mails, posts } = fakeDeps();
    await tellCoverAsked(db(), s, asked.request, T, deps);
    expect(mails.map((m) => m.to)).toEqual(["bo@example.com"]);
    expect(mails[0].subject).toBe("Ana asks for cover on Primary");
    expect(mails[0].text).toContain(
      "today, 15:00 to 19:00 (Europe/Copenhagen).",
    );
    expect(mails[0].text).toContain("Dentist");
    expect(mails[0].text).toContain(`/app/on-call/schedules/${s.id}#cover`);
    expect(posts).toHaveLength(1);
    expect(JSON.parse(posts[0].body).text).toContain(
      "*Ana asks for cover on Primary*",
    );
    const taken = takeCover(db(), s, asked.request.id, "bo", T);
    if ("error" in taken) throw new Error(taken.error);
    await tellCoverTaken(db(), s, taken.request, T, deps);
    expect(mails.at(-1)).toMatchObject({
      to: "ana@example.com",
      subject: "Bo takes your shift on Primary",
    });
    expect(JSON.parse(posts.at(-1)!.body).text).toBe(
      "Bo takes Ana's shift on Primary: today, 15:00 to 19:00 (Europe/Copenhagen).",
    );
  });
});

describe("handoffs", () => {
  it("are told in the schedule's channel when who is on call changes", async () => {
    const s = slackChannel(made());
    const { deps, posts } = fakeDeps();
    // The first look only notes who it is.
    expect(await tendSchedules(db(), T, deps)).toBe(0);
    expect(posts).toEqual([]);
    expect(teamSchedule(db(), "u1", s.id)?.onCallNow).toBe("ana");
    expect(await tendSchedules(db(), T + HOUR, deps)).toBe(0);
    // A week on, Bo takes over.
    expect(await tendSchedules(db(), T + 7 * 24 * HOUR, deps)).toBe(1);
    expect(JSON.parse(posts[0].body).text).toMatch(
      /^Bo is on call for Primary now, until .* \(Europe\/Copenhagen\)\.$/,
    );
  });

  it("say when nobody is on call", async () => {
    const s = slackChannel(made());
    const { deps, posts } = fakeDeps();
    await tellHandoff(db(), s, null, T, deps);
    expect(JSON.parse(posts[0].body).text).toBe(
      "Nobody is on call for Primary now.",
    );
  });

  it("stay quiet without a channel", async () => {
    made();
    const { deps, posts } = fakeDeps();
    await tendSchedules(db(), T, deps);
    await tendSchedules(db(), T + 7 * 24 * HOUR, deps);
    expect(posts).toEqual([]);
  });
});

describe("Slack user groups", () => {
  /** A stand-in for Slack's Web API, answering by method. */
  function slack(answers: Record<string, unknown>) {
    const calls: Array<{ method: string; params: URLSearchParams }> = [];
    const fetchFn = (async (url: string | URL, init?: RequestInit) => {
      const method = String(url).split("/api/")[1];
      const params = new URLSearchParams(String(init?.body ?? ""));
      calls.push({ method, params });
      const answer = answers[method] ?? { ok: false, error: "unknown_method" };
      return Response.json(
        typeof answer === "function" ? answer(params) : answer,
      );
    }) as typeof fetch;
    return { fetchFn, calls };
  }

  function workspace() {
    return saveWorkspace(
      db(),
      "u1",
      { slackTeamId: "T1", name: "Acme", botToken: "xoxb-1" },
      T,
    );
  }

  it("reads handles as Slack takes them", () => {
    expect(readHandle(" @OnCall-Web ")).toBe("oncall-web");
    expect(readHandle("on call")).toBeNull();
    expect(readHandle("x".repeat(22))).toBeNull();
  });

  it("keeps a workspace once, with its newest token", () => {
    const a = workspace();
    const b = saveWorkspace(
      db(),
      "u1",
      { slackTeamId: "T1", name: "Acme Inc", botToken: "xoxb-2" },
      T + 1,
    );
    expect(b.id).toBe(a.id);
    expect(b).toMatchObject({ name: "Acme Inc", botToken: "xoxb-2" });
  });

  it("makes a group, and puts whoever is on call in it", async () => {
    const s = made();
    const ws = workspace();
    const { fetchFn, calls } = slack({
      "usergroups.list": { ok: true, usergroups: [] },
      "usergroups.create": { ok: true, usergroup: { id: "S1" } },
      "users.lookupByEmail": { ok: true, user: { id: "UANA" } },
      "usergroups.users.update": { ok: true },
    });
    expect(await linkGroup(db(), s, ws, "oncall-web", fetchFn)).toBeNull();
    const linked = teamSchedule(db(), "u1", s.id)!;
    expect(linked).toMatchObject({
      slackGroupId: "S1",
      slackGroupHandle: "oncall-web",
    });
    await syncGroup(db(), linked, "ana", T, fetchFn);
    expect(calls.at(-1)).toMatchObject({ method: "usergroups.users.update" });
    expect(calls.at(-1)!.params.get("users")).toBe("UANA");
    expect(teamSchedule(db(), "u1", s.id)).toMatchObject({
      slackGroupMembers: "UANA",
      slackGroupError: null,
      slackGroupSyncedAt: T,
    });
    // In step: nothing is asked again until hours later.
    const before = calls.length;
    await syncGroup(
      db(),
      teamSchedule(db(), "u1", s.id)!,
      "ana",
      T + 60_000,
      fetchFn,
    );
    expect(calls.length).toBe(before);
  });

  it("turns an old group with the handle back on rather than making one", async () => {
    const s = made();
    const ws = workspace();
    const { fetchFn, calls } = slack({
      "usergroups.list": {
        ok: true,
        usergroups: [
          {
            id: "S9",
            handle: "oncall-web",
            description: "Whoever is on call for Primary, kept by StatOSS.",
            date_delete: 1,
          },
        ],
      },
      "usergroups.enable": { ok: true },
    });
    expect(await linkGroup(db(), s, ws, "oncall-web", fetchFn)).toBeNull();
    expect(calls.map((c) => c.method)).toEqual([
      "usergroups.list",
      "usergroups.enable",
    ]);
    expect(teamSchedule(db(), "u1", s.id)?.slackGroupId).toBe("S9");
  });

  it("refuses a group someone made in Slack, and one another schedule keeps", async () => {
    const s = made();
    const ws = workspace();
    const { fetchFn, calls } = slack({
      "usergroups.list": {
        ok: true,
        usergroups: [
          { id: "S5", handle: "engineering", description: "Everyone" },
        ],
      },
      "usergroups.create": { ok: true, usergroup: { id: "S6" } },
    });
    expect(await linkGroup(db(), s, ws, "engineering", fetchFn)).toBe(
      "Slack has a group @engineering already. Pick a new handle.",
    );
    expect(calls.map((c) => c.method)).toEqual(["usergroups.list"]);
    expect(await linkGroup(db(), s, ws, "oncall-web", fetchFn)).toBeNull();
    const r = createSchedule(db(), "u1", { name: "Second", timeZone: CPH }, T);
    if ("error" in r) throw new Error(r.error);
    expect(await linkGroup(db(), r.schedule, ws, "oncall-web", fetchFn)).toBe(
      "Primary keeps @oncall-web already. Pick another handle.",
    );
  });

  it("says plainly when Slack's plan or settings refuse", async () => {
    const s = made();
    const ws = workspace();
    const { fetchFn } = slack({
      "usergroups.list": { ok: false, error: "paid_teams_only" },
    });
    expect(await linkGroup(db(), s, ws, "oncall-web", fetchFn)).toBe(
      "User groups need a paid Slack plan.",
    );
    expect(slackProblem("permission_denied")).toContain("Slack admin");
  });

  it("notes someone Slack does not know, and asks again a day later", async () => {
    const s = made();
    const ws = workspace();
    const { fetchFn, calls } = slack({
      "users.lookupByEmail": { ok: false, error: "users_not_found" },
    });
    db()
      .update(schedule)
      .set({ slackWorkspaceId: ws.id, slackGroupId: "S1" })
      .where(eq(schedule.id, s.id))
      .run();
    await syncGroup(db(), teamSchedule(db(), "u1", s.id)!, "ana", T, fetchFn);
    expect(teamSchedule(db(), "u1", s.id)?.slackGroupError).toBe(
      "Nobody in Acme has the address ana@example.com.",
    );
    expect(db().select().from(slackMember).get()).toMatchObject({
      slackUserId: null,
    });
    const n = calls.length;
    // Retried after 15 minutes, but the lookup is remembered for a day.
    await syncGroup(
      db(),
      teamSchedule(db(), "u1", s.id)!,
      "ana",
      T + 20 * 60_000,
      fetchFn,
    );
    expect(calls.length).toBe(n);
  });
});
