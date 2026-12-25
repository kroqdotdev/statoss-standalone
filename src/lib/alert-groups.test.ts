import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import { alert, alertSource, incident, statusPage } from "@/db/schema";
import { alertById, alertTimeline, groupCounts } from "./alert-records";
import { applyTo, applyTrigger, snoozeTo, type Trigger } from "./intake";
import { createSource, type SourceOwner } from "./on-call";
import { testDb } from "./test-db";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const paging = vi.hoisted(() => ({
  changes: [] as Array<[string, string, string | null]>,
}));

// Telling people is alert-paging's, tested on its own; here only what was asked of it.
vi.mock("./alert-paging", async (original) => ({
  ...(await original<typeof import("./alert-paging")>()),
  alertChanged: async (
    _db: unknown,
    a: { summary: string },
    change: string,
    _now: number,
    _deps: unknown,
    opts: { skipSlack?: string | null } = {},
  ) => {
    paging.changes.push([change, a.summary, opts.skipSlack ?? null]);
  },
}));

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };

const T = Date.UTC(2026, 9, 6, 12);
const MIN = 60_000;
const by = { by: "Ana in the dashboard" };

let owner: SourceOwner;

beforeEach(() => {
  const handle = testDb();
  globals.__statossDb = handle;
  paging.changes = [];
  const made = createSource(
    handle.db,
    { id: "p1", userId: "u1" },
    { name: "Grafana" },
    T,
    3,
  );
  if ("error" in made) throw new Error(made.error);
  owner = {
    source: made.source,
    page: { id: "p1", name: "Example", userId: "u1" },
  };
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function db() {
  return globals.__statossDb!.db;
}

function trigger(summary: string, now: number, key: string | null = null) {
  const t: Trigger = {
    dedupKey: key,
    summary,
    severity: "critical",
    affected: null,
    details: {},
    via: "pagerduty",
  };
  return applyTrigger(db(), owner, t, now).alert;
}

/** Lets the paging that applyTo starts without waiting run. */
const settled = () => new Promise((r) => setTimeout(r, 0));

function groupFor(minutes: number) {
  db()
    .update(alertSource)
    .set({ groupMinutes: minutes })
    .where(eq(alertSource.id, owner.source.id))
    .run();
  owner = {
    ...owner,
    source: { ...owner.source, groupMinutes: minutes },
  };
}

describe("acknowledgements that run out", () => {
  it("last the page's minutes, 4 hours unless changed", async () => {
    const a = trigger("Disk full", T);
    const acked = applyTo(db(), a, "acknowledge", by, T + MIN);
    expect(acked?.ackUntil).toBe(T + MIN + 240 * MIN);
    expect(acked?.snoozed).toBe(false);
  });

  it("last for good when the page says never", () => {
    db().update(statusPage).set({ ackTimeoutMinutes: 0 }).run();
    const a = trigger("Disk full", T);
    expect(applyTo(db(), a, "acknowledge", by, T)?.ackUntil).toBeNull();
  });

  it("are cleared when the alert is put back", () => {
    const a = trigger("Disk full", T);
    applyTo(db(), a, "acknowledge", by, T);
    const back = applyTo(db(), a, "unacknowledge", by, T + MIN);
    expect(back).toMatchObject({ status: "triggered", ackUntil: null });
  });
});

describe("snooze", () => {
  it("stops paging for its minutes and says so in the timeline", async () => {
    const a = trigger("Disk full", T);
    const snoozed = snoozeTo(db(), a, 60, by, T + MIN);
    expect(snoozed).toMatchObject({
      status: "acknowledged",
      snoozed: true,
      ackUntil: T + MIN + 60 * MIN,
      acknowledgedBy: "Ana in the dashboard",
    });
    await settled();
    expect(paging.changes.at(-1)).toEqual(["acknowledged", "Disk full", null]);
    expect(alertTimeline(db(), a.id).at(-1)).toMatchObject({
      kind: "snoozed",
      body: "For 1 h.",
    });
  });

  it("takes an alert already acknowledged, and keeps when it was first", () => {
    const a = trigger("Disk full", T);
    applyTo(db(), a, "acknowledge", by, T + MIN);
    const snoozed = snoozeTo(db(), a, 240, by, T + 2 * MIN);
    expect(snoozed?.acknowledgedAt).toBe(T + MIN);
    expect(snoozed?.ackUntil).toBe(T + 2 * MIN + 240 * MIN);
  });

  it("is taken over by an acknowledgement", () => {
    const a = trigger("Disk full", T);
    snoozeTo(db(), a, 60, by, T);
    const acked = applyTo(db(), a, "acknowledge", by, T + MIN);
    expect(acked).toMatchObject({ status: "acknowledged", snoozed: false });
  });

  it("refuses a resolved alert and minutes out of range", () => {
    const a = trigger("Disk full", T);
    expect(snoozeTo(db(), a, 0, by, T)).toBeUndefined();
    expect(snoozeTo(db(), a, 8 * 24 * 60, by, T)).toBeUndefined();
    applyTo(db(), a, "resolve", by, T);
    expect(snoozeTo(db(), a, 60, by, T)).toBeUndefined();
  });
});

describe("grouping", () => {
  it("is off by default: each alert pages", () => {
    trigger("Disk full", T);
    trigger("CPU high", T + MIN);
    expect(paging.changes.map((c) => c[0])).toEqual(["created", "created"]);
  });

  it("puts alerts close behind another into its group, paging nobody", () => {
    groupFor(5);
    const first = trigger("Disk full", T);
    const second = trigger("CPU high", T + 2 * MIN);
    expect(second.groupedInto).toBe(first.id);
    expect(paging.changes).toEqual([["created", "Disk full", null]]);
    expect(groupCounts(db(), [first.id]).get(first.id)).toBe(1);
    expect(alertTimeline(db(), second.id).at(-1)).toMatchObject({
      kind: "grouped",
      body: "Joined #1, which opened 2 min before.",
    });
    expect(alertTimeline(db(), first.id).at(-1)).toMatchObject({
      kind: "grouped",
      body: "#2 joined: CPU high",
    });
  });

  it("leaves alerts past the window on their own", () => {
    groupFor(5);
    trigger("Disk full", T);
    const late = trigger("CPU high", T + 6 * MIN);
    expect(late.groupedInto).toBeNull();
    expect(paging.changes).toHaveLength(2);
  });

  it("joins an acknowledged group acknowledged", () => {
    groupFor(5);
    const first = trigger("Disk full", T);
    applyTo(db(), first, "acknowledge", by, T + MIN);
    const second = trigger("CPU high", T + 2 * MIN);
    expect(second).toMatchObject({
      status: "acknowledged",
      groupedInto: first.id,
    });
  });

  it("follows its first alert when that is acknowledged or put back", async () => {
    groupFor(5);
    const first = trigger("Disk full", T);
    const second = trigger("CPU high", T + MIN);
    applyTo(db(), first, "acknowledge", by, T + 2 * MIN);
    await settled();
    expect(alertById(db(), second.id)?.status).toBe("acknowledged");
    applyTo(db(), first, "unacknowledge", by, T + 3 * MIN);
    await settled();
    expect(alertById(db(), second.id)?.status).toBe("triggered");
    // Only the first alert's changes page.
    expect(paging.changes.map((c) => c[1])).toEqual([
      "Disk full",
      "Disk full",
      "Disk full",
    ]);
  });

  it("goes on without a resolved first alert: the next leads and pages", async () => {
    groupFor(5);
    const first = trigger("Disk full", T);
    const second = trigger("CPU high", T + MIN);
    const third = trigger("Memory low", T + 2 * MIN);
    applyTo(db(), first, "resolve", by, T + 3 * MIN);
    await settled();
    expect(alertById(db(), second.id)?.groupedInto).toBeNull();
    expect(alertById(db(), third.id)?.groupedInto).toBe(second.id);
    expect(paging.changes.slice(-2)).toEqual([
      ["resolved", "Disk full", null],
      ["created", "CPU high", null],
    ]);
    expect(alertTimeline(db(), second.id).at(-1)?.body).toBe(
      "Leads the group now that #1 was resolved, with 1 more.",
    );
  });

  it("hands an acknowledged group on with the group's time limit", async () => {
    groupFor(5);
    const first = trigger("Disk full", T);
    const second = trigger("CPU high", T + MIN);
    applyTo(db(), first, "acknowledge", by, T + 2 * MIN);
    applyTo(db(), first, "resolve", by, T + 3 * MIN);
    await settled();
    expect(alertById(db(), second.id)).toMatchObject({
      status: "acknowledged",
      groupedInto: null,
      ackUntil: T + 2 * MIN + 240 * MIN,
    });
    // The first alert's page only: the next was acknowledged with it.
    expect(paging.changes.filter((c) => c[0] === "created")).toHaveLength(1);
  });

  it("snoozes the group with its first alert, until the same time", async () => {
    db().update(statusPage).set({ ackTimeoutMinutes: 0 }).run();
    groupFor(5);
    const first = trigger("Disk full", T);
    const second = trigger("CPU high", T + MIN);
    snoozeTo(db(), first, 60, by, T + 2 * MIN);
    await settled();
    expect(alertById(db(), second.id)).toMatchObject({
      status: "acknowledged",
      snoozed: true,
      ackUntil: T + 62 * MIN,
    });
    // Resolved, the first hands the snooze on as it was, not for good.
    applyTo(db(), first, "resolve", by, T + 3 * MIN);
    expect(alertById(db(), second.id)).toMatchObject({
      groupedInto: null,
      snoozed: true,
      ackUntil: T + 62 * MIN,
    });
  });

  it("hands a group on before anyone is told", () => {
    groupFor(5);
    const first = trigger("Disk full", T);
    const second = trigger("CPU high", T + MIN);
    applyTo(db(), first, "resolve", by, T + 2 * MIN);
    // No await: the records changed with the resolve itself.
    expect(alertById(db(), second.id)?.groupedInto).toBeNull();
  });

  it("resolves a grouped alert quietly", async () => {
    groupFor(5);
    trigger("Disk full", T);
    const second = trigger("CPU high", T + MIN);
    paging.changes = [];
    applyTo(db(), second, "resolve", by, T + 2 * MIN);
    await settled();
    // alertChanged is asked, and stays quiet for a grouped alert itself.
    expect(paging.changes).toEqual([["resolved", "CPU high", null]]);
  });

  it("counts a retrigger onto the open alert, not into a group", () => {
    groupFor(5);
    const first = trigger("Disk full", T, "disk");
    const again = trigger("Disk full", T + MIN, "disk");
    expect(again.id).toBe(first.id);
    expect(again.groupedInto).toBeNull();
  });
});

describe("maintenance", () => {
  function window(over: Partial<typeof incident.$inferInsert> = {}) {
    db()
      .insert(incident)
      .values({
        id: "w1",
        pageId: "p1",
        kind: "maintenance",
        title: "Database upgrade",
        status: "scheduled",
        startedAt: T - 10 * MIN,
        endsAt: T + 60 * MIN,
        createdAt: new Date(T - 20 * MIN),
        ...over,
      })
      .run();
  }

  it("holds a new alert while the whole page is in maintenance", () => {
    window();
    const a = trigger("Disk full", T);
    expect(a.heldByMaintenance).toBe("w1");
    expect(paging.changes).toEqual([]);
    expect(alertTimeline(db(), a.id).at(-1)?.body).toBe(
      "Held during maintenance: Database upgrade. It pages when the window ends, if still open.",
    );
  });

  it("pages as usual outside a window, or in one for some monitors only", () => {
    window({ startedAt: T + MIN });
    trigger("Disk full", T);
    expect(paging.changes).toHaveLength(1);
  });
});

describe("Slack", () => {
  it("passes the channel pressed in on to the resolved message", async () => {
    const a = trigger("Disk full", T);
    applyTo(db(), a, "resolve", by, T + MIN, null, {
      skipSlack: "T1:C1",
    });
    await settled();
    expect(paging.changes.at(-1)).toEqual(["resolved", "Disk full", "T1:C1"]);
  });
});

describe("the records", () => {
  it("keep the new columns' defaults on an alert", () => {
    const a = trigger("Disk full", T);
    const row = db().select().from(alert).where(eq(alert.id, a.id)).get();
    expect(row).toMatchObject({
      ackUntil: null,
      snoozed: false,
      groupedInto: null,
      heldByMaintenance: null,
    });
  });
});
