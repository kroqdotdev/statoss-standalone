import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { openDb } from "@/db";
import { alert as alertTable, type Alert } from "@/db/schema";
import { addDestination, setPageTicks } from "./alert-destinations";
import { alertById, resolveAlert, triggerAlert } from "./alert-records";
import { alertChanged, type PagingDeps } from "./alert-paging";
import type { AlertDestination, AlertEvent } from "./alerts";
import {
  FLOOD_PER_HOUR,
  holdIfFlooding,
  RULE_PER_HOUR,
  sendSummaries,
  SUMMARY_EVERY_MS,
} from "./alert-flood";
import { createPolicy, savePolicy, setPagePolicy } from "./escalation";
import { applyTo } from "./intake";
import { createSource, setSourceRouting } from "./on-call";
import { alertRow } from "./on-call-views";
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

function open(
  n: number,
  at: number,
  from = sourceId,
  severity: "warning" | "error" | "critical" = "warning",
  via: "pagerduty" | "issue" | "log" = "pagerduty",
) {
  return triggerAlert(db(), {
    pageId: "p1",
    sourceId: from,
    scope: from,
    dedupKey: null,
    summary: via === "issue" ? `WEB-${n}: TypeError` : `Disk ${n} is full`,
    severity,
    via,
    by: "Grafana",
    now: at,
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
    fetch: vi.fn() as unknown as typeof fetch,
  };
  return { deps, sent };
}

describe("a flood of alerts", () => {
  it("holds a team's alerts past the hour's number, and never a monitor's", () => {
    for (let i = 0; i < FLOOD_PER_HOUR; i++) {
      const a = open(i, T - 50 * MIN + i * 1000);
      expect(holdIfFlooding(db(), a, T)).toBe(false);
    }
    expect(holdIfFlooding(db(), open(99, T), T)).toBe(true);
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
    expect(holdIfFlooding(db(), down, T)).toBe(false);
    // An hour on, the first ones no longer count.
    expect(holdIfFlooding(db(), open(100, T + 60 * MIN), T + 60 * MIN)).toBe(
      false,
    );
  });

  it("goes out summed up every 15 minutes, to the page's destinations and the first level", async () => {
    const pd = addDestination(
      db(),
      "u1",
      { kind: "pagerduty", target: "routing-key" },
      T,
    ).row;
    setPageTicks(db(), "u1", "p1", [pd.id]);
    const policy = createPolicy(db(), "u1", { name: "Production" }, T);
    if ("error" in policy) throw new Error(policy.error);
    savePolicy(db(), policy.policy, {
      name: "Production",
      repeat: 0,
      levels: [{ delayMinutes: 5, targets: [{ kind: "user", id: "u1" }] }],
    });
    setPagePolicy(db(), { id: "p1", userId: "u1" }, policy.policy.id);
    for (let i = 0; i <= FLOOD_PER_HOUR + 2; i++) {
      const a = open(i, T - 30 * MIN + i * 1000);
      holdIfFlooding(db(), a, T);
    }
    const { deps, sent } = fakeDeps();
    expect(await sendSummaries(db(), T, deps)).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0].event.kind).toBe("alert-summary");
    // PagerDuty is left out: nothing would close what it opened. The
    // owner, paged first by the policy, already has it at their address.
    expect(sent[0].to.map((d) => d.id)).toEqual(["account"]);
    expect(sent[0].event.digest?.count).toBeGreaterThan(0);
    // Nothing more until the next 15 minutes, even with new ones held.
    open(200, T + MIN);
    holdIfFlooding(db(), open(201, T + MIN), T + MIN);
    expect(await sendSummaries(db(), T + 5 * MIN, deps)).toBe(0);
    expect(await sendSummaries(db(), T + SUMMARY_EVERY_MS, deps)).toBe(1);
    expect(sent[1].event.digest?.items).toEqual(["#65 Disk 201 is full"]);
  });
});

describe("a flood, after review", () => {
  it("never holds a critical alert or an error", () => {
    for (let i = 0; i <= FLOOD_PER_HOUR; i++) open(i, T - 10 * MIN);
    expect(holdIfFlooding(db(), open(98, T, sourceId, "critical"), T)).toBe(
      false,
    );
    expect(holdIfFlooding(db(), open(99, T), T)).toBe(true);
  });

  it("sums up each source on its own, where its alerts go, listing those still open", async () => {
    const quiet = createSource(
      db(),
      { id: "p1", userId: "u1" },
      { name: "Audit log" },
      T,
      3,
    );
    if ("error" in quiet) throw new Error(quiet.error);
    // The second source's alerts go nowhere of the page's.
    setSourceRouting(db(), { id: quiet.source.id }, "u1", {
      ownRouting: true,
      repeatMinutes: 0,
      destinationIds: [],
      memberIds: [],
    });
    for (let i = 0; i <= FLOOD_PER_HOUR; i++) open(i, T - 10 * MIN);
    const a = open(100, T);
    const b = open(101, T);
    const c = open(102, T, quiet.source.id);
    for (const x of [a, b, c]) expect(holdIfFlooding(db(), x, T)).toBe(true);
    resolveAlert(db(), b.id, { by: "Owner" }, T);
    const { deps, sent } = fakeDeps();
    expect(await sendSummaries(db(), T + MIN, deps)).toBe(1);
    expect(sent[0].event.digest?.items).toEqual([
      `#${a.number} Disk 100 is full`,
    ]);
  });
});

describe("a rule's alerts", () => {
  const RULE = "New and regressed issues";
  let ruleId = "";

  beforeEach(() => {
    const made = createSource(
      db(),
      { id: "p1", userId: "u1" },
      { name: RULE },
      T,
      3,
    );
    if ("error" in made) throw new Error(made.error);
    ruleId = made.source.id;
  });

  /** What applyTrigger does with a new alert: held, or paged. */
  async function arrive(a: Alert, at: number, deps: PagingDeps) {
    if (!holdIfFlooding(db(), a, at))
      await alertChanged(db(), a, "created", at, deps);
  }

  const all = () => db().select().from(alertTable).all();
  const heldRows = () => all().filter((a) => a.held);
  const toldOne = (
    sent: Array<{ to: AlertDestination[]; event: AlertEvent }>,
  ) => sent.filter((s) => s.event.kind === "alert-triggered");

  it("pages 20 of 200 errors and criticals in a minute one by one, and sums up the rest", async () => {
    const { deps, sent } = fakeDeps();
    for (let i = 0; i < 200; i++)
      await arrive(
        open(
          i,
          T + i * 250,
          ruleId,
          i % 5 === 0 ? "critical" : "error",
          "issue",
        ),
        T + i * 250,
        deps,
      );
    expect(all()).toHaveLength(200);
    expect(heldRows()).toHaveLength(200 - RULE_PER_HOUR);
    expect(toldOne(sent)).toHaveLength(RULE_PER_HOUR);
    // The first ones are the ones that page.
    expect(
      all()
        .filter((a) => !a.held)
        .map((a) => a.number),
    ).toEqual(Array.from({ length: RULE_PER_HOUR }, (_, i) => i + 1));
    // Held ones are still open, listed and can be acknowledged.
    expect(heldRows().every((a) => a.status === "triggered")).toBe(true);
    expect(sent.some((s) => s.event.kind === "alert-summary")).toBe(false);

    expect(await sendSummaries(db(), T + MIN, deps)).toBe(1);
    const summary = sent.at(-1)!.event;
    expect(summary.kind).toBe("alert-summary");
    expect(summary.digest?.count).toBe(200 - RULE_PER_HOUR);
    expect(summary.digest?.items).toHaveLength(200 - RULE_PER_HOUR);
    expect(summary.digest?.rule).toBe(RULE);
    // Paged one by one plus held and summed up: all 200 accounted for.
    expect(toldOne(sent).length + (summary.digest?.items.length ?? 0)).toBe(
      200,
    );
    // Every alert is still there, and a held one can be resolved.
    resolveAlert(db(), heldRows()[0].id, { by: "Ana" }, T + 2 * MIN);
    expect(all()).toHaveLength(200);
  });

  it("holds a rule's warnings and infos too, and the bound is each rule's own", async () => {
    const other = createSource(
      db(),
      { id: "p1", userId: "u1" },
      { name: "Checkout rule" },
      T,
      3,
    );
    if ("error" in other) throw new Error(other.error);
    const { deps, sent } = fakeDeps();
    for (let i = 0; i < 30; i++)
      await arrive(open(i, T + i, ruleId, "warning", "issue"), T + i, deps);
    for (let i = 0; i < 30; i++)
      await arrive(
        open(100 + i, T + i, other.source.id, "error", "issue"),
        T + i,
        deps,
      );
    expect(toldOne(sent)).toHaveLength(2 * RULE_PER_HOUR);
    expect(heldRows()).toHaveLength(2 * (30 - RULE_PER_HOUR));
    expect(await sendSummaries(db(), T + MIN, deps)).toBe(2);
    expect(
      sent
        .filter((s) => s.event.kind === "alert-summary")
        .map((s) => s.event.digest?.rule)
        .sort(),
    ).toEqual(["Checkout rule", RULE]);
  });

  it("pages one by one again once the hour has passed, and not before", async () => {
    const { deps, sent } = fakeDeps();
    for (let i = 0; i < 25; i++)
      await arrive(open(i, T + i, ruleId, "error", "issue"), T + i, deps);
    expect(heldRows()).toHaveLength(25 - RULE_PER_HOUR);
    // 59 minutes on, the 20 that paged still count.
    const before = T + 59 * MIN;
    expect(
      holdIfFlooding(db(), open(50, before, ruleId, "error", "issue"), before),
    ).toBe(true);
    // An hour after the first, the window has moved past them.
    const later = T + 61 * MIN;
    await arrive(open(51, later, ruleId, "error", "issue"), later, deps);
    expect(toldOne(sent)).toHaveLength(RULE_PER_HOUR + 1);
  });

  it("counts a rule's alerts in the team's hour, so a sender's warnings are held", () => {
    for (let i = 0; i <= FLOOD_PER_HOUR; i++)
      open(i, T - 10 * MIN, ruleId, "error", "issue");
    expect(holdIfFlooding(db(), open(900, T), T)).toBe(true);
  });

  it("leaves a sender's errors and criticals and a monitor's outage as they were", () => {
    for (let i = 0; i < 200; i++)
      open(i, T - 10 * MIN, ruleId, "error", "issue");
    // A sender's alerts: no bound on the severe ones, however many came.
    for (let i = 0; i < 30; i++) {
      expect(holdIfFlooding(db(), open(i, T, sourceId, "error"), T)).toBe(
        false,
      );
      expect(holdIfFlooding(db(), open(i, T, sourceId, "critical"), T)).toBe(
        false,
      );
    }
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
    expect(holdIfFlooding(db(), down, T)).toBe(false);
  });

  it("does not count held, grouped or maintenance-held alerts as paged", () => {
    for (let i = 0; i < RULE_PER_HOUR; i++) {
      const a = open(i, T - 10 * MIN + i, ruleId, "error", "issue");
      const mark =
        i % 3 === 0
          ? { held: true }
          : i % 3 === 1
            ? { groupedInto: "some-leader" }
            : { heldByMaintenance: "w1" };
      db().update(alertTable).set(mark).where(eq(alertTable.id, a.id)).run();
    }
    expect(holdIfFlooding(db(), open(99, T, ruleId, "error", "issue"), T)).toBe(
      false,
    );
  });

  /** An alert that opened long ago and went out at `sentAt`, as a window's end lets one go. */
  function letGo(n: number, sentAt: number, repeats = 0) {
    for (let i = 0; i < n; i++) {
      const a = open(i, T - 3 * 60 * MIN + i, ruleId, "error", "issue");
      db()
        .update(alertTable)
        .set({ notifiedAt: sentAt, repeats })
        .where(eq(alertTable.id, a.id))
        .run();
    }
  }

  it("counts what went out in the hour, however long ago it opened", () => {
    // 20 that opened three hours ago and went out ten minutes ago.
    letGo(RULE_PER_HOUR, T - 10 * MIN);
    expect(holdIfFlooding(db(), open(99, T, ruleId, "error", "issue"), T)).toBe(
      true,
    );
    // Another rule's page is not held by them.
    const other = createSource(
      db(),
      { id: "p1", userId: "u1" },
      { name: "Checkout rule" },
      T,
      3,
    );
    if ("error" in other) throw new Error(other.error);
    expect(
      holdIfFlooding(db(), open(98, T, other.source.id, "error", "issue"), T),
    ).toBe(false);
  });

  it("does not count what went out before the hour", () => {
    letGo(RULE_PER_HOUR, T - 61 * MIN);
    expect(holdIfFlooding(db(), open(99, T, ruleId, "error", "issue"), T)).toBe(
      false,
    );
  });

  it("counts an old alert that went out in the hour with the new ones", () => {
    letGo(RULE_PER_HOUR - 5, T - 10 * MIN);
    for (let i = 0; i < 5; i++)
      open(50 + i, T - 5 * MIN, ruleId, "error", "issue");
    expect(holdIfFlooding(db(), open(99, T, ruleId, "error", "issue"), T)).toBe(
      true,
    );
    // One less of either and there is room.
    const one = db()
      .select()
      .from(alertTable)
      .where(eq(alertTable.summary, "WEB-50: TypeError"))
      .get()!;
    db().delete(alertTable).where(eq(alertTable.id, one.id)).run();
    expect(
      holdIfFlooding(db(), open(100, T, ruleId, "error", "issue"), T),
    ).toBe(false);
  });

  it("does not count an old alert for repeating in the hour", () => {
    // Opened three hours ago, paged then, repeating every few minutes: a
    // new alert is not held for the old ones' repeats.
    letGo(RULE_PER_HOUR, T - 2 * MIN, 36);
    expect(holdIfFlooding(db(), open(99, T, ruleId, "error", "issue"), T)).toBe(
      false,
    );
  });

  it("counts a new alert that has repeated, since it opened in the hour", () => {
    for (let i = 0; i < RULE_PER_HOUR; i++) {
      const a = open(i, T - 30 * MIN, ruleId, "error", "issue");
      db()
        .update(alertTable)
        .set({ notifiedAt: T - MIN, repeats: 5 })
        .where(eq(alertTable.id, a.id))
        .run();
    }
    expect(holdIfFlooding(db(), open(99, T, ruleId, "error", "issue"), T)).toBe(
      true,
    );
  });

  it("sums a rule up where the rule's alerts go, not where the page's do", async () => {
    const hook = addDestination(
      db(),
      "u1",
      { kind: "webhook", target: "https://hooks.example.com/rule" },
      T,
    ).row;
    setSourceRouting(db(), { id: ruleId }, "u1", {
      ownRouting: true,
      repeatMinutes: 0,
      destinationIds: [hook.id],
      memberIds: [],
    });
    const { deps, sent } = fakeDeps();
    for (let i = 0; i < 30; i++)
      await arrive(open(i, T + i, ruleId, "error", "issue"), T + i, deps);
    expect(await sendSummaries(db(), T + MIN, deps)).toBe(1);
    const summary = sent.find((s) => s.event.kind === "alert-summary")!;
    expect(summary.to.map((d) => d.id)).toEqual([hook.id]);
    expect(summary.event.digest?.count).toBe(30 - RULE_PER_HOUR);
    // The one-by-one alerts went to the same place.
    expect(
      toldOne(sent).every((s) => s.to.map((d) => d.id).join() === hook.id),
    ).toBe(true);
  });

  it("tells nothing of the end of a held alert, and still tells that of one paged one by one", async () => {
    const { deps, sent } = fakeDeps();
    for (let i = 0; i < 25; i++)
      await arrive(open(i, T + i, ruleId, "error", "issue"), T + i, deps);
    const held = heldRows()[0];
    const paged = all().find((a) => !a.held)!;
    expect(held.notifiedAt).toBeNull();
    expect(paged.notifiedAt).not.toBeNull();
    const resolved = () =>
      sent.filter((s) => s.event.kind === "alert-resolved");
    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

    // Never told one by one, so its end is not either.
    applyTo(db(), held, "resolve", { by: "Ana" }, T + MIN, null, { deps });
    await tick();
    expect(alertById(db(), held.id)?.status).toBe("resolved");
    expect(resolved()).toHaveLength(0);

    // One that paged on its own says it is over.
    applyTo(db(), paged, "resolve", { by: "Ana" }, T + MIN, null, { deps });
    await tick();
    expect(resolved().map((s) => s.event.alertId)).toEqual([paged.id]);
  });

  it("marks a held alert for the next summary, then as sent in one", async () => {
    const { deps } = fakeDeps();
    for (let i = 0; i < 22; i++)
      await arrive(open(i, T + i, ruleId, "error", "issue"), T + i, deps);
    const [first, second] = heldRows();
    const paged = all().find((a) => !a.held)!;
    expect(alertRow(db(), first).inSummary).toBe("next");
    // One paged on its own, or dealt with, is not waiting for a summary.
    expect(alertRow(db(), paged).inSummary).toBeNull();
    resolveAlert(db(), second.id, { by: "Ana" }, T + MIN);
    expect(alertRow(db(), alertById(db(), second.id)!).inSummary).toBeNull();

    expect(await sendSummaries(db(), T + MIN, deps)).toBe(1);
    expect(alertRow(db(), alertById(db(), first.id)!).inSummary).toBe("sent");
  });

  it("keeps a source's summary worded as before", async () => {
    for (let i = 0; i <= FLOOD_PER_HOUR + 2; i++)
      holdIfFlooding(db(), open(i, T - 30 * MIN + i * 1000), T);
    const { deps, sent } = fakeDeps();
    expect(await sendSummaries(db(), T, deps)).toBe(1);
    expect(sent[0].event.digest?.rule).toBeUndefined();
  });
});
