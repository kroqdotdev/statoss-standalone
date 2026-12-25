import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import {
  alertEscalation,
  alertLog,
  alertPage,
  alertSource,
  contactMethod,
  member,
  statusPage,
  user,
} from "@/db/schema";
import {
  acknowledgeAlert,
  resolveAlert,
  triggerAlert,
  unacknowledgeAlert,
  type TriggerInput,
} from "./alert-records";
import {
  alertChanged,
  currentDestinations,
  runEscalations,
  type PagingDeps,
} from "./alert-paging";
import type { AlertDestination, AlertEvent } from "./alerts";
import {
  CLAIM_MS,
  createPolicy,
  deletePolicy,
  dueWork,
  finishPage,
  escalationState,
  policyFor,
  savePolicy,
  setPagePolicy,
  setSourcePaging,
  startEscalation,
  type Target,
} from "./escalation";
import { createSource } from "./on-call";
import { addContactMethod, setNotificationRules } from "./people";
import { addLayer, createSchedule, whoIsOnCall } from "./schedules";
import { ensureOwnTeam } from "./teams";
import { testDb } from "./test-db";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };

const T = Date.UTC(2026, 9, 5, 12);
const MIN = 60_000;

let sourceId = "";

function db() {
  return globals.__statossDb!.db;
}

beforeEach(() => {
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
      createdAt: new Date(T),
    })
    .run();
  // The page's own alerts go nowhere, so only people's pages are seen.
  handle.db
    .update(statusPage)
    .set({ alertOwnerEmail: false })
    .where(eq(statusPage.id, "p1"))
    .run();
  const made = createSource(
    handle.db,
    { id: "p1", userId: "u1" },
    { name: "Grafana" },
    T,
    3,
  );
  if ("error" in made) throw new Error(made.error);
  sourceId = made.source.id;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function open(over: Partial<TriggerInput> = {}) {
  return triggerAlert(db(), {
    pageId: "p1",
    sourceId,
    scope: sourceId,
    dedupKey: "db",
    summary: "Database is down",
    severity: "critical",
    via: "pagerduty",
    by: "Grafana",
    now: T,
    ...over,
  }).alert;
}

function fakeDeps() {
  const sent: Array<{ to: AlertDestination[]; event: AlertEvent }> = [];
  const fetchFn = vi
    .fn()
    .mockResolvedValue(new Response("{}", { status: 200 }));
  const deps: PagingDeps = {
    send: async (to, event) => {
      sent.push({ to, event });
      return to.map((d) => ({
        destinationId: d.id,
        channel: d.kind,
        ok: true,
      }));
    },
    fetch: fetchFn as unknown as typeof fetch,
  };
  /** The pages that went to people: "u2 ntfy", "u1 email". */
  const pages = () =>
    sent
      .filter((s) => s.event.kind === "alert-page")
      .map((s) => `${s.event.person!.userId} ${s.to[0].kind}`);
  return { deps, sent, pages, fetchFn };
}

function policy(
  levels: Array<{ delayMinutes: number; targets: Target[] }>,
  repeat = 0,
) {
  const made = createPolicy(db(), "u1", { name: "Production" }, T);
  if ("error" in made) throw new Error(made.error);
  const problem = savePolicy(db(), made.policy, {
    name: "Production",
    repeat,
    levels,
  });
  if (problem) throw new Error(problem);
  expect(setPagePolicy(db(), { id: "p1", userId: "u1" }, made.policy.id)).toBe(
    null,
  );
  return made.policy;
}

const person = (id: string): Target => ({ kind: "user", id });

function ntfyFor(userId: string) {
  const made = addContactMethod(
    db(),
    userId,
    "ntfy",
    (name) => (name === "target" ? `https://ntfy.sh/${userId}-phone` : null),
    T,
  );
  if ("error" in made) throw new Error(made.error);
  return made.method;
}

describe("an escalation", () => {
  it("pages the first level at once, each person through their rules", async () => {
    const phone = ntfyFor("u2");
    expect(
      setNotificationRules(db(), "u2", [
        { method: phone.id, delayMinutes: 0 },
        { method: "account", delayMinutes: 5 },
      ]),
    ).toBe(null);
    policy([{ delayMinutes: 15, targets: [person("u1"), person("u2")] }]);
    const a = open();
    expect(startEscalation(db(), a, T)).toBe(true);
    const { deps, pages } = fakeDeps();
    await runEscalations(db(), T, deps);
    // u1 has no rules: their account address at once.
    expect(pages().sort()).toEqual(["u1 email", "u2 ntfy"]);
    // Nothing twice.
    await runEscalations(db(), T + 1000, deps);
    expect(pages()).toHaveLength(2);
    // u2's email follows five minutes later.
    await runEscalations(db(), T + 5 * MIN, deps);
    expect(pages().slice(2)).toEqual(["u2 email"]);
    const log = db()
      .select()
      .from(alertLog)
      .where(eq(alertLog.alertId, a.id))
      .all()
      .filter((l) => l.kind === "paged");
    expect(log[0].body).toBe("Level 1 of 1: Owner, Two.");
  });

  it("leaves out a first email to an address the alert's own email went to", async () => {
    db()
      .update(statusPage)
      .set({ alertOwnerEmail: true })
      .where(eq(statusPage.id, "p1"))
      .run();
    policy([{ delayMinutes: 5, targets: [person("u1"), person("u2")] }], 1);
    startEscalation(db(), open(), T);
    const { deps, pages } = fakeDeps();
    await runEscalations(db(), T, deps);
    expect(pages()).toEqual(["u2 email"]);
    // The policy's next run pages the owner too.
    await runEscalations(db(), T + 5 * MIN, deps);
    expect(pages().sort()).toEqual(["u1 email", "u2 email", "u2 email"]);
  });

  it("moves to the next level when nobody acknowledges in time", async () => {
    policy([
      { delayMinutes: 5, targets: [person("u1")] },
      { delayMinutes: 5, targets: [person("u2")] },
    ]);
    const a = open();
    startEscalation(db(), a, T);
    const { deps, pages, sent } = fakeDeps();
    await runEscalations(db(), T, deps);
    await runEscalations(db(), T + 4 * MIN, deps);
    expect(pages()).toEqual(["u1 email"]);
    await runEscalations(db(), T + 5 * MIN, deps);
    expect(pages()).toEqual(["u1 email", "u2 email"]);
    expect(escalationState(db(), a.id)).toMatchObject({
      policy: "Production",
      level: 1,
      levels: 2,
      nextAt: null,
    });
    // The page says which level paged them.
    expect(sent.at(-1)?.event.paging).toEqual({
      policy: "Production",
      level: 2,
      levels: 2,
    });
  });

  it("stops once someone acknowledges, and starts again when put back", async () => {
    const phone = ntfyFor("u1");
    setNotificationRules(db(), "u1", [
      { method: "account", delayMinutes: 0 },
      { method: phone.id, delayMinutes: 2 },
    ]);
    policy([
      { delayMinutes: 5, targets: [person("u1")] },
      { delayMinutes: 5, targets: [person("u2")] },
    ]);
    const a = open();
    const { deps, pages } = fakeDeps();
    await alertChanged(db(), a, "created", T, deps);
    await vi.waitFor(() => expect(pages()).toEqual(["u1 email"]));
    const acked = acknowledgeAlert(db(), a.id, { by: "Owner" }, T + MIN)!;
    await alertChanged(db(), acked, "acknowledged", T + MIN, deps);
    // Neither u1's later rule nor level 2 goes out.
    await runEscalations(db(), T + 10 * MIN, deps);
    expect(pages()).toEqual(["u1 email"]);
    expect(escalationState(db(), a.id)?.nextAt).toBeNull();
    const back = unacknowledgeAlert(db(), a.id, { by: "Owner" }, T + 11 * MIN)!;
    await alertChanged(db(), back, "unacknowledged", T + 11 * MIN, deps);
    expect(pages()).toEqual(["u1 email", "u1 email"]);
    expect(escalationState(db(), a.id)).toMatchObject({ level: 0 });
  });

  it("runs from the top again as many times as the policy says", async () => {
    policy([{ delayMinutes: 5, targets: [person("u1")] }], 1);
    const a = open();
    startEscalation(db(), a, T);
    const { deps, pages } = fakeDeps();
    for (const m of [0, 5, 10, 15, 20])
      await runEscalations(db(), T + m * MIN, deps);
    expect(pages()).toEqual(["u1 email", "u1 email"]);
    expect(escalationState(db(), a.id)?.nextAt).toBeNull();
  });

  it("pages whoever a schedule has on call", async () => {
    const s = createSchedule(
      db(),
      "u1",
      { name: "Primary", timeZone: "UTC" },
      T,
    );
    if ("error" in s) throw new Error(s.error);
    addLayer(db(), s.schedule, {
      name: "Weekly",
      unit: "week",
      length: 1,
      startsAt: T - MIN,
      endsAt: null,
      members: ["u2", "u1"],
      restriction: null,
    });
    policy([
      { delayMinutes: 5, targets: [{ kind: "schedule", id: s.schedule.id }] },
    ]);
    startEscalation(db(), open(), T);
    const { deps, pages } = fakeDeps();
    await runEscalations(db(), T, deps);
    expect(pages()).toEqual(["u2 email"]);
  });

  it("claims each page once, so two runs never send one twice", () => {
    policy([{ delayMinutes: 5, targets: [person("u1"), person("u2")] }]);
    startEscalation(db(), open(), T);
    expect(dueWork(db(), T)).toHaveLength(2);
    expect(dueWork(db(), T)).toHaveLength(0);
  });

  it("cancels the emergency repeats of people it paged once resolved", async () => {
    const made = addContactMethod(
      db(),
      "u1",
      "pushover",
      (name) =>
        name === "target"
          ? "u".repeat(30)
          : name === "secret"
            ? "a".repeat(30)
            : name === "emergency"
              ? "on"
              : null,
      T,
    );
    if ("error" in made) throw new Error(made.error);
    setNotificationRules(db(), "u1", [
      { method: made.method.id, delayMinutes: 0 },
    ]);
    policy([{ delayMinutes: 5, targets: [person("u1")] }]);
    const a = open();
    startEscalation(db(), a, T);
    const { deps, sent, fetchFn } = fakeDeps();
    await runEscalations(db(), T, deps);
    expect(sent[0].to[0]).toMatchObject({ kind: "pushover", emergency: true });
    const resolved = resolveAlert(db(), a.id, { by: "Owner" }, T + MIN)!;
    await alertChanged(db(), resolved, "resolved", T + MIN, deps);
    const cancels = fetchFn.mock.calls
      .map((c) => String(c[0]))
      .filter((u) => u.includes("cancel_by_tag"));
    expect(cancels).toEqual([expect.stringContaining(`statoss-alert-${a.id}`)]);
  });

  it("sends a retry to the same person's way as they have it now", () => {
    const phone = ntfyFor("u2");
    const to = currentDestinations(
      db(),
      "p1",
      {
        kind: "alert-page",
        page: "Example",
        monitor: "Database is down",
        url: "",
        pageUrl: "",
        dashboardUrl: "",
        person: { userId: "u2", method: phone.id },
        now: T,
      },
      () => [],
    );
    expect(to).toEqual([
      expect.objectContaining({
        kind: "ntfy",
        url: "https://ntfy.sh/u2-phone",
      }),
    ]);
  });
});

describe("who an alert pages", () => {
  it("follows the page's policy, or the source's own, or nobody", () => {
    const p = policy([{ delayMinutes: 5, targets: [person("u1")] }]);
    const other = createPolicy(db(), "u1", { name: "Other" }, T);
    if ("error" in other) throw new Error(other.error);
    const a = open();
    expect(policyFor(db(), a)?.id).toBe(p.id);
    const source = { id: sourceId };
    expect(setSourcePaging(db(), source, "u1", other.policy.id)).toBe(null);
    expect(policyFor(db(), a)?.id).toBe(other.policy.id);
    expect(setSourcePaging(db(), source, "u1", "none")).toBe(null);
    expect(policyFor(db(), a)).toBeUndefined();
    expect(setSourcePaging(db(), source, "u1", "page")).toBe(null);
    // A monitor's outage follows the page's.
    const down = triggerAlert(db(), {
      pageId: "p1",
      sourceId: null,
      monitorId: "m1",
      scope: "monitor",
      dedupKey: "m1",
      summary: "Main site is down",
      severity: "critical",
      via: "monitor",
      by: "The checks",
      now: T,
    }).alert;
    expect(policyFor(db(), down)?.id).toBe(p.id);
  });

  it("refuses another team's policy, people and schedules", () => {
    db()
      .insert(user)
      .values({ id: "x1", name: "Other", email: "x@example.com" })
      .run();
    ensureOwnTeam(db(), { id: "x1", name: "Other" });
    const theirs = createPolicy(db(), "x1", { name: "Theirs" }, T);
    const theirSchedule = createSchedule(
      db(),
      "x1",
      { name: "Theirs", timeZone: "UTC" },
      T,
    );
    if ("error" in theirs || "error" in theirSchedule) throw new Error();
    expect(
      setPagePolicy(db(), { id: "p1", userId: "u1" }, theirs.policy.id),
    ).toBe("Pick one of the team's policies.");
    expect(
      setSourcePaging(db(), { id: sourceId }, "u1", theirs.policy.id),
    ).toBe("Pick one of the team's policies.");
    const mine = createPolicy(db(), "u1", { name: "Mine" }, T);
    if ("error" in mine) throw new Error(mine.error);
    expect(
      savePolicy(db(), mine.policy, {
        name: "Mine",
        repeat: 0,
        levels: [{ delayMinutes: 5, targets: [person("x1")] }],
      }),
    ).toBe("Pick people in the team.");
    expect(
      savePolicy(db(), mine.policy, {
        name: "Mine",
        repeat: 0,
        levels: [
          {
            delayMinutes: 5,
            targets: [{ kind: "schedule", id: theirSchedule.schedule.id }],
          },
        ],
      }),
    ).toBe("Pick the team's schedules.");
    expect(
      savePolicy(db(), mine.policy, {
        name: "Mine",
        repeat: 0,
        levels: [{ delayMinutes: 7, targets: [person("u1")] }],
      }),
    ).toBe("Pick how long each level waits.");
  });

  it("is nobody while on-call is off on the server", () => {
    policy([{ delayMinutes: 5, targets: [person("u1")] }]);
    vi.stubEnv("MAX_ALERT_SOURCES", "0");
    expect(startEscalation(db(), open(), T)).toBe(false);
  });

  it("stops when its policy is removed, and pages and sources lose it", async () => {
    const p = policy([
      { delayMinutes: 5, targets: [person("u1")] },
      { delayMinutes: 5, targets: [person("u2")] },
    ]);
    setSourcePaging(db(), { id: sourceId }, "u1", p.id);
    const a = open();
    startEscalation(db(), a, T);
    deletePolicy(db(), p);
    expect(
      db().select().from(statusPage).where(eq(statusPage.id, "p1")).get()
        ?.escalationPolicyId,
    ).toBeNull();
    expect(
      db().select().from(alertSource).where(eq(alertSource.id, sourceId)).get(),
    ).toMatchObject({ paging: "own", escalationPolicyId: null });
    expect(
      db()
        .select()
        .from(alertEscalation)
        .where(eq(alertEscalation.alertId, a.id))
        .get()?.nextAt,
    ).toBeNull();
    const { deps, pages } = fakeDeps();
    await runEscalations(db(), T + 10 * MIN, deps);
    // The first level's page was already due; the second never comes.
    expect(pages()).toEqual(["u1 email"]);
    expect(
      db().select().from(alertPage).where(eq(alertPage.level, 1)).all(),
    ).toEqual([]);
  });
});

describe("review fixes", () => {
  it("pages a later level by email even when the alert's own email went there", async () => {
    db()
      .update(statusPage)
      .set({ alertOwnerEmail: true })
      .where(eq(statusPage.id, "p1"))
      .run();
    policy([
      { delayMinutes: 5, targets: [person("u2")] },
      { delayMinutes: 5, targets: [person("u1")] },
    ]);
    startEscalation(db(), open(), T);
    const { deps, pages } = fakeDeps();
    await runEscalations(db(), T, deps);
    await runEscalations(db(), T + 5 * MIN, deps);
    expect(pages()).toEqual(["u2 email", "u1 email"]);
  });

  it("sends nothing more once someone acknowledges during a run", async () => {
    policy([{ delayMinutes: 5, targets: [person("u1"), person("u2")] }]);
    const a = open();
    startEscalation(db(), a, T);
    const { deps, pages } = fakeDeps();
    const send = deps.send;
    deps.send = async (to, event) => {
      // The first page is answered at once.
      acknowledgeAlert(db(), a.id, { by: "Owner" }, T);
      return send(to, event);
    };
    await runEscalations(db(), T, deps);
    expect(pages()).toHaveLength(1);
  });

  it("takes a page again when the run that claimed it died", () => {
    policy([{ delayMinutes: 5, targets: [person("u1")] }]);
    startEscalation(db(), open(), T);
    expect(dueWork(db(), T)).toHaveLength(1);
    // Never finished: no other run takes it until the claim is old.
    expect(dueWork(db(), T + MIN)).toHaveLength(0);
    const again = dueWork(db(), T + CLAIM_MS + 1);
    expect(again).toHaveLength(1);
    finishPage(db(), again[0].id, T + CLAIM_MS + 1);
    expect(dueWork(db(), T + 2 * CLAIM_MS + 2)).toHaveLength(0);
  });

  it("moves on at once past a level with nobody on call", async () => {
    const s = createSchedule(
      db(),
      "u1",
      { name: "Nights", timeZone: "UTC" },
      T,
    );
    if ("error" in s) throw new Error(s.error);
    // The schedule has nobody: its only rotation starts tomorrow.
    addLayer(db(), s.schedule, {
      name: "Later",
      unit: "week",
      length: 1,
      startsAt: T + 24 * 60 * MIN,
      endsAt: null,
      members: ["u1"],
      restriction: null,
    });
    policy([
      { delayMinutes: 30, targets: [{ kind: "schedule", id: s.schedule.id }] },
      { delayMinutes: 30, targets: [person("u2")] },
    ]);
    startEscalation(db(), open(), T);
    const { deps, pages } = fakeDeps();
    await runEscalations(db(), T, deps);
    await runEscalations(db(), T + 15_000, deps);
    expect(pages()).toEqual(["u2 email"]);
  });

  it("pages nobody who left the team, and their schedule turn goes to who is under them", async () => {
    const s = createSchedule(
      db(),
      "u1",
      { name: "Primary", timeZone: "UTC" },
      T,
    );
    if ("error" in s) throw new Error(s.error);
    const base = {
      unit: "week",
      length: 1,
      startsAt: T - MIN,
      endsAt: null,
      restriction: null,
    };
    addLayer(db(), s.schedule, { ...base, name: "Base", members: ["u1"] });
    addLayer(db(), s.schedule, { ...base, name: "Top", members: ["u2"] });
    const phone = ntfyFor("u2");
    setNotificationRules(db(), "u2", [
      { method: "account", delayMinutes: 0 },
      { method: phone.id, delayMinutes: 5 },
    ]);
    policy([{ delayMinutes: 30, targets: [person("u2")] }]);
    startEscalation(db(), open(), T);
    const { deps, pages } = fakeDeps();
    await runEscalations(db(), T, deps);
    expect(pages()).toEqual(["u2 email"]);
    db().delete(member).where(eq(member.userId, "u2")).run();
    await runEscalations(db(), T + 5 * MIN, deps);
    expect(pages()).toEqual(["u2 email"]);
    expect(whoIsOnCall(db(), s.schedule, T)).toBe("u1");
  });

  it("falls back to the account address when the way was removed", async () => {
    const phone = ntfyFor("u2");
    setNotificationRules(db(), "u2", [{ method: phone.id, delayMinutes: 0 }]);
    policy([{ delayMinutes: 5, targets: [person("u2")] }]);
    startEscalation(db(), open(), T);
    db().delete(contactMethod).where(eq(contactMethod.id, phone.id)).run();
    const { deps, pages } = fakeDeps();
    await runEscalations(db(), T, deps);
    expect(pages()).toEqual(["u2 email"]);
  });

  it("starts once an alert", () => {
    policy([{ delayMinutes: 5, targets: [person("u1")] }]);
    const a = open();
    expect(startEscalation(db(), a, T)).toBe(true);
    expect(startEscalation(db(), a, T)).toBe(false);
    expect(db().select().from(alertPage).all()).toHaveLength(1);
  });
});
