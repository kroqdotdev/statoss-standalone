import { describe, expect, it } from "vitest";
import { pageFigures, pageLead, pageSentence } from "./page-lead";
import type { WindowSummary } from "./queries";

function day(up: number, total: number, latencyMs: number | null) {
  return {
    total,
    up,
    timeouts: 0,
    slow: 0,
    maintenance: 0,
    latencyMs,
  } as WindowSummary;
}

const NONE = day(0, 0, null);

describe("pageSentence", () => {
  const m = (
    name: string,
    status: "up" | "down" | "slow" | "unknown",
    downFrom: string[] | null = null,
  ) => ({ name, status, downFrom });

  it("says everything is up, or that an incident is open", () => {
    expect(pageSentence([m("Website", "up")], 1, [])).toBe("Everything is up.");
    expect(
      pageSentence([m("Website", "up")], 1, [
        { kind: "incident", impact: "partial" },
      ]),
    ).toBe("Every monitor is responding; an incident is open.");
    expect(
      pageSentence([m("Website", "up")], 1, [
        { kind: "maintenance", impact: "none" },
      ]),
    ).toBe("Everything is up.");
  });

  it("names what is wrong, by the regions it is down from, then the rest", () => {
    expect(
      pageSentence(
        [
          m("Website", "down", ["Europe"]),
          m("API", "down"),
          m("Docs", "slow"),
          m("Status", "up"),
          m("Blog", "up"),
        ],
        5,
        [],
      ),
    ).toBe(
      "Website is down from Europe. API is down. Docs is slow. The other 2 are up.",
    );
  });

  it("names a monitor with no result as waiting, never as up", () => {
    expect(pageSentence([m("Website", "unknown")], 1, [])).toBe(
      "Waiting for the first check, which comes within two minutes.",
    );
    expect(pageSentence([m("Website", "unknown"), m("API", "up")], 2, [])).toBe(
      "Website is waiting for the first check. The other monitor is up.",
    );
  });

  it("says a page past the server's limit is paused", () => {
    expect(pageSentence([], 0, [])).toBe("Paused by the server's limits.");
  });
});

describe("pageFigures", () => {
  it("reads the day's checks, the middle median and 30 days without a target", () => {
    const figures = pageFigures({
      monitors: [
        { last24h: day(144, 144, 110) },
        { last24h: day(143, 144, 300) },
        { last24h: day(0, 0, null) },
      ],
      past30: day(999, 1000, null),
      uptimeTarget: null,
    });
    expect(figures.map((f) => [f.key, f.value, f.label, f.tone])).toEqual([
      ["checks", "99.65%", "checks passed, last 24 hours", ""],
      ["median", "110 ms", "median response, 24 hours", ""],
      ["uptime", "99.90%", "up, past 30 days", ""],
      ["failed", "1", "checks failed, last 24 hours", "text-fail"],
    ]);
  });

  it("puts the target and the budget left in place of the failed checks", () => {
    const [, , uptime, budget] = pageFigures({
      monitors: [{ last24h: day(10, 10, 100) }],
      past30: day(1000, 1000, null),
      uptimeTarget: 99.9,
    });
    expect(uptime.label).toBe("up, past 30 days, target 99.9%");
    expect(uptime.tone).toBe("");
    expect(budget.key).toBe("budget");
    expect(budget.label).toBe("downtime budget left, past 30 days");
    expect(budget.value).toBe("43 min");
  });

  it("marks an uptime under its target and a budget spent", () => {
    const [, , uptime, budget] = pageFigures({
      monitors: [{ last24h: day(10, 10, 100) }],
      past30: day(900, 1000, null),
      uptimeTarget: 99.9,
    });
    expect(uptime.tone).toBe("text-fail");
    expect(budget.value).toMatch(/ over$/);
    expect(budget.tone).toBe("text-fail");
  });

  it("has no reading before the first check", () => {
    const figures = pageFigures({
      monitors: [{ last24h: NONE }],
      past30: NONE,
      uptimeTarget: null,
    });
    expect(figures.map((f) => f.value)).toEqual([null, null, null, null]);
  });
});

describe("pageLead", () => {
  const base = {
    type: "http" as const,
    downFrom: null,
    vendor: null,
    last24h: day(10, 10, 100),
  };

  it("leaves paused monitors and vendors' trouble out of the sentence", () => {
    const lead = pageLead({
      monitors: [
        { ...base, id: "a", name: "Website", status: "up" as const },
        { ...base, id: "b", name: "API", status: "down" as const },
        {
          ...base,
          id: "c",
          type: "component" as const,
          name: "Stripe",
          status: "down" as const,
          vendor: { name: "Stripe", url: "", incidents: [], problem: null },
        },
      ],
      isPaused: (m) => m.id === "b",
      vendorsCount: false,
      open: [],
      past30: NONE,
      uptimeTarget: null,
    });
    expect(lead.sentence).toBe("Everything is up.");
    expect(lead.figures).toHaveLength(4);
  });

  it("counts a vendor's trouble when the page says vendors count", () => {
    const lead = pageLead({
      monitors: [
        { ...base, id: "a", name: "Website", status: "up" as const },
        {
          ...base,
          id: "c",
          type: "component" as const,
          name: "Stripe",
          status: "down" as const,
          vendor: { name: "Stripe", url: "", incidents: [], problem: null },
        },
      ],
      isPaused: () => false,
      vendorsCount: true,
      open: [],
      past30: NONE,
      uptimeTarget: null,
    });
    expect(lead.sentence).toBe("Stripe is down. The other monitor is up.");
  });
});
