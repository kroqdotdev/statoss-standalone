import { describe, expect, it } from "vitest";
import { headlineDetail } from "../components/status/StatusHeadline";
import type { MonitorView } from "../components/status/MonitorSection";
import type { IncidentView } from "./incidents";

const MIN = 60_000;
const now = Date.UTC(2026, 8, 25, 12);
const empty = {
  total: 0,
  up: 0,
  timeouts: 0,
  slow: 0,
  maintenance: 0,
  latencyMs: null,
};

function monitor(
  id: string,
  status: MonitorView["status"],
  type: MonitorView["type"] = "http",
): MonitorView {
  return {
    id,
    name: id,
    type,
    group: null,
    slowThresholdMs: null,
    status,
    since: now - 40 * MIN,
    lastCheckedAt: now,
    late: false,
    buckets: [],
    summary: empty,
    runs: [],
    last24h: { ...empty, total: 10, up: 10 },
  };
}

function incident(monitorIds: string[]): IncidentView {
  return {
    id: "i1",
    kind: "incident",
    title: "Checkout is down",
    status: "identified",
    impact: "major",
    startedAt: now - 42 * MIN,
    endsAt: null,
    resolvedAt: null,
    auto: false,
    postmortem: null,
    monitors: monitorIds.map((id) => ({
      id,
      name: id,
      impact: "major" as const,
    })),
    updates: [],
  };
}

describe("the sentence under the headline during an incident", () => {
  it("says the rest of the page is fine", () => {
    const monitors = ["Checkout", "API", "Web"].map((n) =>
      monitor(n, n === "Checkout" ? "down" : "up"),
    );
    expect(headlineDetail(monitors, [incident(["Checkout"])], now)).toBe(
      "Checkout is down, open for 42 min. The other 2 monitors are responding. No failed checks in the last 24 hours.",
    );
  });

  it("names trouble the incident does not cover, and says nothing more for a whole-page incident", () => {
    const monitors = [
      monitor("Checkout", "down"),
      monitor("API", "down"),
      monitor("Web", "up"),
    ];
    expect(headlineDetail(monitors, [incident(["Checkout"])], now)).toMatch(
      /^Checkout is down, open for 42 min\. API has been down for 40 min\. The other monitor is responding\./,
    );
    expect(headlineDetail(monitors, [incident([])], now)).toMatch(
      /^Checkout is down, open for 42 min\. No failed/,
    );
  });

  it("leaves out an incident's monitors the headline does not count", () => {
    // The incident names only a vendor's component, which is not passed in.
    const monitors = [monitor("API", "up"), monitor("Web", "up")];
    expect(headlineDetail(monitors, [incident(["Vendor"])], now)).toMatch(
      /^Checkout is down, open for 42 min\. No failed/,
    );
  });

  it("calls components operational", () => {
    const monitors = [
      monitor("Checkout", "down"),
      monitor("Mobile app", "up", "component"),
    ];
    expect(headlineDetail(monitors, [incident(["Checkout"])], now)).toMatch(
      /The other component is operational\./,
    );
  });
});
