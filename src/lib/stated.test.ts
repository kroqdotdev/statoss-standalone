import { describe, expect, it } from "vitest";
import type { IncidentView } from "./incidents";
import { shownState, statedByMonitor, statusWithStated } from "./stated";

const NOW = Date.UTC(2026, 8, 26, 12);
const H = 3_600_000;

function view(over: Partial<IncidentView>): IncidentView {
  return {
    id: "i",
    kind: "incident",
    title: "Checkout is down",
    status: "investigating",
    impact: "partial",
    startedAt: NOW - H,
    endsAt: null,
    resolvedAt: null,
    auto: false,
    postmortem: null,
    monitors: [],
    updates: [],
    ...over,
  };
}

describe("what the owner has said about a row", () => {
  it("takes the worst open incident's state, and a window in progress", () => {
    const stated = statedByMonitor(
      [
        view({
          id: "a",
          monitors: [{ id: "m1", name: "", impact: "degraded" }],
        }),
        view({
          id: "b",
          title: "Worse",
          monitors: [
            { id: "m1", name: "", impact: "major" },
            { id: "m2", name: "", impact: "none" },
          ],
        }),
        view({
          id: "w",
          kind: "maintenance",
          startedAt: NOW - H,
          endsAt: NOW + H,
        }),
        view({
          id: "later",
          kind: "maintenance",
          startedAt: NOW + H,
          endsAt: NOW + 2 * H,
          monitors: [{ id: "m3", name: "", impact: "none" }],
        }),
      ],
      ["m1", "m2", "m3"],
      NOW,
    );
    expect(stated.get("m1")).toMatchObject({
      impact: "major",
      incident: { id: "b", title: "Worse" },
      maintenanceUntil: NOW + H,
    });
    // "No change" leaves the row to its checks; the whole-page window covers it.
    expect(stated.get("m2")).toMatchObject({
      impact: null,
      maintenanceUntil: NOW + H,
    });
    expect(stated.get("m3")?.maintenanceUntil).toBe(NOW + H);
  });

  it("shows the worse of the checks and the stated state, keeping the checks' words on a tie", () => {
    const major = {
      impact: "major",
      since: NOW,
      incident: null,
      maintenanceUntil: null,
    } as const;
    const degraded = { ...major, impact: "degraded" } as const;
    const window = {
      impact: null,
      since: null,
      incident: null,
      maintenanceUntil: NOW + H,
    };
    expect(shownState("up", major)).toBe("stated");
    expect(shownState("down", major)).toBe("checks");
    expect(shownState("slow", degraded)).toBe("checks");
    expect(shownState("down", degraded)).toBe("checks");
    expect(shownState("down", window)).toBe("maintenance");
    // A milder incident state leaves a window's words in place.
    expect(shownState("down", { ...degraded, maintenanceUntil: NOW + H })).toBe(
      "maintenance",
    );
    expect(shownState("up", undefined)).toBe("checks");
    expect(statusWithStated("up", major)).toBe("down");
    expect(statusWithStated("up", degraded)).toBe("slow");
    expect(statusWithStated("up", window)).toBe("up");
  });
});
