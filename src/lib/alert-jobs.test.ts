import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import {
  alert,
  alertPage,
  alertSource,
  incident,
  statusPage,
} from "@/db/schema";
import { addDestination, setPageTicks } from "./alert-destinations";
import {
  acknowledgeAlert,
  alertById,
  alertTimeline,
  resolveAlert,
  snoozeAlert,
  triggerAlert,
  unacknowledgeAlert,
} from "./alert-records";
import {
  alertChanged,
  repeatAlerts,
  runEscalations,
  type PagingDeps,
} from "./alert-paging";
import {
  expireAcknowledgements,
  mendGroups,
  releaseMaintenanceHolds,
} from "./alert-jobs";
import { holdIfFlooding, RULE_PER_HOUR, sendSummaries } from "./alert-flood";
import { applyTrigger, followGroup, type Trigger } from "./intake";
import type { AlertDestination, AlertEvent } from "./alerts";
import { createPolicy, savePolicy } from "./escalation";
import { createSource } from "./on-call";
import { ensureOwnTeam } from "./teams";
import { testDb } from "./test-db";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };

const T = Date.UTC(2026, 9, 6, 12);
const MIN = 60_000;
const HOUR = 60 * MIN;

let sourceId = "";

beforeEach(() => {
  const handle = testDb();
  globals.__statossDb = handle;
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

function db() {
  return globals.__statossDb!.db;
}

function open(summary = "Disk full", now = T) {
  return triggerAlert(db(), {
    pageId: "p1",
    sourceId,
    scope: sourceId,
    dedupKey: null,
    summary,
    severity: "critical",
    via: "pagerduty",
    by: "Grafana (PagerDuty API)",
    now,
  }).alert;
}

function fakeDeps() {
  const sent: Array<{ to: AlertDestination[]; event: AlertEvent }> = [];
  const deps: PagingDeps = {
    send: async (to, event) => {
      sent.push({ to, event });
      return to.map((d) => ({
        destinationId: d.id,
        channel: d.kind,
        ok: true,
      }));
    },
    fetch: vi
      .fn()
      .mockResolvedValue(
        new Response("{}", { status: 200 }),
      ) as unknown as typeof fetch,
  };
  return { deps, sent };
}

describe("acknowledgements that ran out", () => {
  it("put the alert back and send it again at once, saying why", async () => {
    const a = open();
    acknowledgeAlert(db(), a.id, { by: "Ana" }, T + MIN, T + 31 * MIN);
    const { deps, sent } = fakeDeps();
    expect(await expireAcknowledgements(db(), T + 30 * MIN, deps)).toBe(0);
    expect(await expireAcknowledgements(db(), T + 31 * MIN, deps)).toBe(1);
    expect(alertById(db(), a.id)).toMatchObject({
      status: "triggered",
      ackUntil: null,
      notifiedAt: T + 31 * MIN,
    });
    expect(alertTimeline(db(), a.id).at(-1)).toMatchObject({
      kind: "unacknowledged",
      by: "The acknowledgement ran out",
    });
    expect(sent.map((s) => s.event.kind)).toEqual(["alert-repeat"]);
    expect(sent[0].event.reopened).toBe("acknowledgement");
    // Once only.
    expect(await expireAcknowledgements(db(), T + 32 * MIN, deps)).toBe(0);
  });

  it("say a snooze ran out", async () => {
    const a = open();
    snoozeAlert(db(), a.id, 60, { by: "Ana" }, T);
    const { deps, sent } = fakeDeps();
    await expireAcknowledgements(db(), T + 60 * MIN, deps);
    expect(alertTimeline(db(), a.id).at(-1)?.by).toBe("The snooze ran out");
    expect(sent[0].event.reopened).toBe("snooze");
  });

  it("page people from the first level again", async () => {
    ensureOwnTeam(db(), { id: "u1", name: "Owner" });
    const made = createPolicy(db(), "u1", { name: "Primary" }, T);
    if ("error" in made) throw new Error(made.error);
    expect(
      savePolicy(db(), made.policy, {
        name: "Primary",
        repeat: 0,
        levels: [{ delayMinutes: 5, targets: [{ kind: "user", id: "u1" }] }],
      }),
    ).toBeNull();
    // The owner's address hears of the alert apart from their page.
    db()
      .update(statusPage)
      .set({ escalationPolicyId: made.policy.id, alertOwnerEmail: false })
      .where(eq(statusPage.id, "p1"))
      .run();
    const a = open();
    acknowledgeAlert(db(), a.id, { by: "Ana" }, T, T + 30 * MIN);
    const { deps, sent } = fakeDeps();
    await expireAcknowledgements(db(), T + 30 * MIN, deps);
    // The page has no destinations of its own here: only the person hears.
    expect(sent.map((s) => s.event.kind)).toEqual(["alert-page"]);
    const pages = db().select().from(alertPage).all();
    expect(pages.at(-1)).toMatchObject({ sentAt: T + 30 * MIN });
  });

  it("send a held alert that never paged on its own to the next summary, not one by one", async () => {
    ensureOwnTeam(db(), { id: "u1", name: "Owner" });
    const made = createPolicy(db(), "u1", { name: "Primary" }, T);
    if ("error" in made) throw new Error(made.error);
    savePolicy(db(), made.policy, {
      name: "Primary",
      repeat: 0,
      levels: [{ delayMinutes: 5, targets: [{ kind: "user", id: "u1" }] }],
    });
    db()
      .update(statusPage)
      .set({ escalationPolicyId: made.policy.id })
      .where(eq(statusPage.id, "p1"))
      .run();
    // Held by a flood and summed up once, then acknowledged.
    const a = open();
    db()
      .update(alert)
      .set({ held: true, summarizedAt: T })
      .where(eq(alert.id, a.id))
      .run();
    acknowledgeAlert(db(), a.id, { by: "Ana" }, T + MIN, T + 31 * MIN);
    const { deps, sent } = fakeDeps();
    expect(await expireAcknowledgements(db(), T + 31 * MIN, deps)).toBe(1);
    expect(alertById(db(), a.id)).toMatchObject({
      status: "triggered",
      held: true,
      ackUntil: null,
      notifiedAt: null,
      summarizedAt: null,
    });
    expect(alertTimeline(db(), a.id).at(-1)).toMatchObject({
      kind: "unacknowledged",
    });
    // No page, no repeat, and no repeats later either.
    expect(sent).toEqual([]);
    expect(db().select().from(alertPage).all()).toEqual([]);
    expect(await repeatAlerts(db(), T + 3 * HOUR, deps)).toBe(0);
    expect(sent).toEqual([]);
    // It is in the next summary.
    expect(await sendSummaries(db(), T + 31 * MIN, deps)).toBe(1);
    expect(sent.map((s) => s.event.kind)).toEqual(["alert-summary"]);
    expect(sent[0].event.digest?.items).toEqual([`#${a.number} Disk full`]);
  });

  it("leave a resolved or held alert alone", async () => {
    const a = open();
    acknowledgeAlert(db(), a.id, { by: "Ana" }, T, T + MIN);
    resolveAlert(db(), a.id, { by: "Ana" }, T + MIN);
    const b = open("CPU high");
    acknowledgeAlert(db(), b.id, { by: "Ana" }, T, T + MIN);
    db()
      .update(alert)
      .set({ heldByMaintenance: "w1" })
      .where(eq(alert.id, b.id))
      .run();
    const { deps } = fakeDeps();
    expect(await expireAcknowledgements(db(), T + 5 * MIN, deps)).toBe(0);
  });
});

describe("alerts held by maintenance", () => {
  function window(endsAt: number) {
    db()
      .insert(incident)
      .values({
        id: "w1",
        pageId: "p1",
        kind: "maintenance",
        title: "Database upgrade",
        status: "scheduled",
        startedAt: T - 10 * MIN,
        endsAt,
        createdAt: new Date(T - 20 * MIN),
      })
      .run();
  }

  function held(summary = "Disk full") {
    const a = open(summary);
    db()
      .update(alert)
      .set({ heldByMaintenance: "w1" })
      .where(eq(alert.id, a.id))
      .run();
    return alertById(db(), a.id)!;
  }

  it("wait while the window is on, then page", async () => {
    window(T + 60 * MIN);
    const a = held();
    const { deps, sent } = fakeDeps();
    expect(await releaseMaintenanceHolds(db(), T + 30 * MIN, deps)).toBe(0);
    expect(sent).toEqual([]);
    expect(await releaseMaintenanceHolds(db(), T + 60 * MIN, deps)).toBe(1);
    expect(alertById(db(), a.id)?.heldByMaintenance).toBeNull();
    expect(sent.map((s) => s.event.kind)).toEqual(["alert-triggered"]);
    expect(alertTimeline(db(), a.id).at(-1)?.body).toBe(
      "The maintenance window ended.",
    );
  });

  it("go quietly when acknowledged or resolved meanwhile", async () => {
    window(T + 60 * MIN);
    const a = held();
    const b = held("CPU high");
    acknowledgeAlert(db(), a.id, { by: "Ana" }, T);
    resolveAlert(db(), b.id, { by: "Ana" }, T);
    const { deps, sent } = fakeDeps();
    await alertChanged(db(), alertById(db(), b.id)!, "resolved", T, deps);
    await releaseMaintenanceHolds(db(), T + 61 * MIN, deps);
    expect(sent).toEqual([]);
    expect(alertById(db(), a.id)?.heldByMaintenance).toBeNull();
    expect(alertById(db(), b.id)?.heldByMaintenance).toBeNull();
  });

  it("stay held under a window that follows", async () => {
    window(T + 60 * MIN);
    db()
      .insert(incident)
      .values({
        id: "w2",
        pageId: "p1",
        kind: "maintenance",
        title: "Second part",
        status: "scheduled",
        startedAt: T + 60 * MIN,
        endsAt: T + 120 * MIN,
        createdAt: new Date(T),
      })
      .run();
    const a = held();
    const { deps, sent } = fakeDeps();
    await releaseMaintenanceHolds(db(), T + 61 * MIN, deps);
    expect(alertById(db(), a.id)?.heldByMaintenance).toBe("w2");
    expect(sent).toEqual([]);
  });
});

describe("the resolved message after a press in Slack", () => {
  it("skips the channel the button was pressed in", async () => {
    const here = addDestination(
      db(),
      "u1",
      {
        kind: "slack",
        target: "https://hooks.slack.com/a",
        externalId: "T1:C1",
      },
      T,
    ).row;
    const there = addDestination(
      db(),
      "u1",
      {
        kind: "slack",
        target: "https://hooks.slack.com/b",
        externalId: "T1:C2",
      },
      T,
    ).row;
    setPageTicks(db(), "u1", "p1", [here.id, there.id]);
    db().update(statusPage).set({ alertOwnerEmail: false }).run();
    const a = open();
    const done = resolveAlert(db(), a.id, { by: "Ana in Slack" }, T)!;
    const { deps, sent } = fakeDeps();
    await alertChanged(db(), done, "resolved", T, deps, { skipSlack: "T1:C1" });
    expect(sent).toHaveLength(1);
    expect(sent[0].to.map((d) => d.id)).toEqual([there.id]);
  });
});

describe("pages", () => {
  it("record when they went, and not when they were dropped", async () => {
    ensureOwnTeam(db(), { id: "u1", name: "Owner" });
    db().update(statusPage).set({ alertOwnerEmail: false }).run();
    const a = open();
    db()
      .insert(alertPage)
      .values([
        { alertId: a.id, userId: "u1", method: "account", level: 0, dueAt: T },
      ])
      .run();
    const { deps } = fakeDeps();
    await runEscalations(db(), T, deps);
    expect(db().select().from(alertPage).get()).toMatchObject({
      doneAt: T,
      sentAt: T,
    });
    const b = open("CPU high");
    acknowledgeAlert(db(), b.id, { by: "Ana" }, T);
    db()
      .insert(alertPage)
      .values([
        { alertId: b.id, userId: "u1", method: "account", level: 0, dueAt: T },
      ])
      .run();
    await runEscalations(db(), T + MIN, deps);
    expect(
      db().select().from(alertPage).where(eq(alertPage.alertId, b.id)).get(),
    ).toMatchObject({ doneAt: T + MIN, sentAt: null });
  });
});

describe("after the review", () => {
  function groupAll(minutes: number) {
    db().update(alertSource).set({ groupMinutes: minutes }).run();
  }

  function source() {
    const s = db().select().from(alertSource).get()!;
    return {
      source: s,
      page: { id: "p1", name: "Example", userId: "u1" },
    };
  }

  function sent(over: Partial<Trigger> = {}) {
    return applyTrigger(
      db(),
      source(),
      {
        dedupKey: null,
        summary: "Disk full",
        severity: "critical",
        affected: null,
        details: {},
        via: "pagerduty",
        ...over,
      },
      T,
    ).alert;
  }

  it("repeats a group through its first alert only, after it is put back", async () => {
    groupAll(5);
    const leader = sent({ summary: "Leader" });
    sent({ summary: "Member 1" });
    sent({ summary: "Member 2" });
    acknowledgeAlert(db(), leader.id, { by: "Ana" }, T, T + MIN);
    followGroup(db(), alertById(db(), leader.id)!, { by: "Ana" }, T);
    const { deps, sent: out } = fakeDeps();
    await expireAcknowledgements(db(), T + MIN, deps);
    out.length = 0;
    await repeatAlerts(db(), T + 30 * MIN, deps);
    expect(out.map((s) => s.event.alert?.summary)).toEqual(["Leader"]);
  });

  it("leaves an acknowledgement renewed after it ran out", () => {
    const a = open();
    acknowledgeAlert(db(), a.id, { by: "Ana" }, T, T + MIN);
    // Acknowledging takes over one that ran out but was not put back yet.
    const again = acknowledgeAlert(
      db(),
      a.id,
      { by: "Bo" },
      T + 2 * MIN,
      T + 60 * MIN,
    );
    expect(again?.acknowledgedBy).toBe("Bo");
    // The run that read it before then does not put it back.
    expect(
      unacknowledgeAlert(db(), a.id, { by: "x" }, T + 2 * MIN, T + 2 * MIN),
    ).toBeUndefined();
    expect(alertById(db(), a.id)?.status).toBe("acknowledged");
  });

  it("holds warnings past the flood when a window lets many go at once", async () => {
    db()
      .insert(incident)
      .values({
        id: "w1",
        pageId: "p1",
        kind: "maintenance",
        title: "Upgrade",
        status: "scheduled",
        startedAt: T - 4 * HOUR,
        endsAt: T,
        createdAt: new Date(T - 5 * HOUR),
      })
      .run();
    for (let i = 0; i < 70; i++) {
      const a = open(`Warning ${i}`, T - 3 * HOUR);
      db()
        .update(alert)
        .set({ severity: "warning", heldByMaintenance: "w1" })
        .where(eq(alert.id, a.id))
        .run();
    }
    const { deps, sent: out } = fakeDeps();
    expect(await releaseMaintenanceHolds(db(), T, deps)).toBe(70);
    const held = db().select().from(alert).where(eq(alert.held, true)).all();
    expect(out.length).toBe(70 - held.length);
    expect(held.length).toBeGreaterThan(0);
  });

  describe("a rule's alerts let go when a window ends", () => {
    function window() {
      db()
        .insert(incident)
        .values({
          id: "w1",
          pageId: "p1",
          kind: "maintenance",
          title: "Upgrade",
          status: "scheduled",
          startedAt: T - 4 * HOUR,
          endsAt: T,
          createdAt: new Date(T - 5 * HOUR),
        })
        .run();
    }

    function ruleAlerts(n: number, at: number) {
      for (let i = 0; i < n; i++) {
        const a = triggerAlert(db(), {
          pageId: "p1",
          sourceId,
          scope: sourceId,
          dedupKey: null,
          summary: `WEB-${i}: TypeError`,
          severity: "error",
          via: "issue",
          by: "Checkout (issue alert rule)",
          now: at + i,
        }).alert;
        db()
          .update(alert)
          .set({ heldByMaintenance: "w1" })
          .where(eq(alert.id, a.id))
          .run();
      }
    }

    it.each([
      ["before the hour", 3 * HOUR, 70],
      ["within the hour", 30 * MIN, 40],
    ])(
      "pages the rule's bound one by one, alerts that opened %s, and holds the rest",
      async (_, ago, n) => {
        window();
        ruleAlerts(n, T - ago);
        const { deps, sent: out } = fakeDeps();
        expect(await releaseMaintenanceHolds(db(), T, deps)).toBe(n);
        const held = db()
          .select()
          .from(alert)
          .where(eq(alert.held, true))
          .all();
        expect(
          out.filter((s) => s.event.kind === "alert-triggered"),
        ).toHaveLength(RULE_PER_HOUR);
        expect(held).toHaveLength(n - RULE_PER_HOUR);
        // All of them are still open and none was dropped.
        expect(db().select().from(alert).all()).toHaveLength(n);
      },
    );

    const toldOne = (out: Array<{ event: AlertEvent }>) =>
      out.filter((s) => s.event.kind === "alert-triggered");

    /** What happens to a new alert of the rule: held, or paged. */
    async function arrive(i: number, at: number, deps: PagingDeps) {
      const a = triggerAlert(db(), {
        pageId: "p1",
        sourceId,
        scope: sourceId,
        dedupKey: null,
        summary: `NEW-${i}: TypeError`,
        severity: "error",
        via: "issue",
        by: "Checkout (issue alert rule)",
        now: at,
      }).alert;
      if (!holdIfFlooding(db(), a, at))
        await alertChanged(db(), a, "created", at, deps);
    }

    it("holds a rule's new alerts in the hour after a window let its bound go", async () => {
      window();
      ruleAlerts(30, T - 3 * HOUR);
      const { deps, sent: out } = fakeDeps();
      await releaseMaintenanceHolds(db(), T, deps);
      expect(toldOne(out)).toHaveLength(RULE_PER_HOUR);
      // The ones let go opened three hours ago, but they went out just now.
      for (let i = 0; i < 5; i++) await arrive(i, T + 5 * MIN + i, deps);
      expect(toldOne(out)).toHaveLength(RULE_PER_HOUR);
      expect(
        db().select().from(alert).where(eq(alert.held, true)).all(),
      ).toHaveLength(30 - RULE_PER_HOUR + 5);
      // An hour on, the rule pages one by one again.
      await arrive(9, T + 61 * MIN, deps);
      expect(toldOne(out)).toHaveLength(RULE_PER_HOUR + 1);
    });

    it("lets no more go in the hour in a later run than the bound allows", async () => {
      window();
      ruleAlerts(30, T - 3 * HOUR);
      const { deps, sent: out } = fakeDeps();
      await releaseMaintenanceHolds(db(), T, deps);
      expect(toldOne(out)).toHaveLength(RULE_PER_HOUR);
      // More the window had held, found by a run of its own a minute on: the
      // earlier run's pages still count.
      ruleAlerts(10, T - 2 * HOUR);
      expect(await releaseMaintenanceHolds(db(), T + MIN, deps)).toBe(10);
      expect(toldOne(out)).toHaveLength(RULE_PER_HOUR);
      expect(
        db().select().from(alert).where(eq(alert.held, true)).all(),
      ).toHaveLength(30 - RULE_PER_HOUR + 10);
      // And after the hour, the next window's alerts page up to the bound.
      ruleAlerts(30, T - 2 * HOUR);
      await releaseMaintenanceHolds(db(), T + 61 * MIN, deps);
      expect(toldOne(out)).toHaveLength(2 * RULE_PER_HOUR);
    });

    it("counts what the rule paged before the window ended with what it lets go", async () => {
      window();
      const { deps, sent: out } = fakeDeps();
      for (let i = 0; i < 15; i++) await arrive(i, T - 30 * MIN + i, deps);
      expect(toldOne(out)).toHaveLength(15);
      ruleAlerts(30, T - 3 * HOUR);
      await releaseMaintenanceHolds(db(), T, deps);
      expect(toldOne(out)).toHaveLength(RULE_PER_HOUR);
    });
  });

  it("mends a group left pointing at a resolved first alert", async () => {
    groupAll(5);
    const leader = sent({ summary: "Leader" });
    const member = sent({ summary: "Member" });
    // Resolved without the hand-on, as a restart in between would leave it.
    resolveAlert(db(), leader.id, { by: "Ana" }, T + MIN);
    const { deps, sent: out } = fakeDeps();
    expect(await mendGroups(db(), T + 2 * MIN, deps)).toBe(1);
    expect(alertById(db(), member.id)?.groupedInto).toBeNull();
    expect(out.map((s) => s.event.kind)).toContain("alert-triggered");
    expect(await mendGroups(db(), T + 3 * MIN, deps)).toBe(0);
  });
});
