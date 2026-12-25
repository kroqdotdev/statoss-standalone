import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { MonitorView } from "./MonitorSection";
import { RollCall, rollEntry } from "./RollCall";
import type { Stated } from "@/lib/stated";

const MIN = 60_000;
const now = Date.UTC(2026, 11, 2, 9, 48);
const empty = {
  total: 0,
  up: 0,
  timeouts: 0,
  slow: 0,
  maintenance: 0,
  latencyMs: null,
};

function monitor(
  name: string,
  status: MonitorView["status"],
  over: Partial<MonitorView> = {},
): MonitorView {
  return {
    id: name.toLowerCase(),
    name,
    type: "http",
    group: null,
    slowThresholdMs: null,
    status,
    since: now - 12 * MIN,
    lastCheckedAt: now,
    late: false,
    buckets: [],
    summary: empty,
    runs: [],
    last24h: empty,
    ...over,
  };
}

const none: Stated = {
  impact: null,
  since: null,
  incident: null,
  maintenanceUntil: null,
};

describe("rollEntry", () => {
  it("says up, down from where and for how long, and slow", () => {
    expect(rollEntry(monitor("Website", "up"), undefined, now)).toEqual({
      word: "Up",
      tone: "up",
      trouble: false,
    });
    expect(
      rollEntry(
        monitor("Webhooks", "down", { downFrom: ["Asia"] }),
        undefined,
        now,
      ),
    ).toEqual({
      word: "Down from Asia for 12 min",
      tone: "down",
      trouble: true,
    });
    expect(rollEntry(monitor("Search", "slow"), undefined, now)).toEqual({
      word: "Slow for 12 min",
      tone: "slow",
      trouble: true,
    });
    expect(rollEntry(monitor("New", "unknown"), undefined, now).word).toBe(
      "Waiting for the first check",
    );
  });

  it("gives components and vendors their own words", () => {
    const component = monitor("Support", "up", { type: "component" });
    expect(rollEntry(component, undefined, now).word).toBe("Operational");
    expect(
      rollEntry({ ...component, status: "unknown" }, undefined, now).word,
    ).toBe("Operational");
    const vendor = {
      name: "Stripe",
      url: "https://status.stripe.com",
      incidents: [],
      problem: null,
    };
    expect(
      rollEntry(
        monitor("Stripe", "slow", { type: "component", vendor }),
        undefined,
        now,
      ),
    ).toEqual({ word: "Degraded for 12 min", tone: "degraded", trouble: true });
    expect(
      rollEntry(
        monitor("Stripe", "up", {
          type: "component",
          vendor: { ...vendor, problem: "unreadable" },
        }),
        undefined,
        now,
      ).word,
    ).toBe("No status available");
  });

  it("takes an open incident's state when it is worse, and maintenance", () => {
    const stated: Stated = {
      ...none,
      impact: "major",
      since: now - 3 * MIN,
      incident: { id: "i1", title: "Outage" },
    };
    expect(rollEntry(monitor("API", "up"), stated, now)).toEqual({
      word: "Major outage for 3 min",
      tone: "down",
      trouble: true,
    });
    expect(
      rollEntry(monitor("API", "up"), { ...none, maintenanceUntil: now }, now),
    ).toEqual({ word: "Under maintenance", tone: "quiet", trouble: false });
  });

  it("leaves a vendor's state to the vendor, as its row does", () => {
    const vendor = monitor("Stripe", "down", {
      type: "component",
      vendor: {
        name: "Stripe",
        url: "https://status.stripe.com",
        incidents: [],
        problem: null,
      },
    });
    expect(
      rollEntry(vendor, { ...none, maintenanceUntil: now + MIN }, now).word,
    ).toBe("Down for 12 min");
  });
});

describe("RollCall", () => {
  const render = (
    groups: Parameters<typeof RollCall>[0]["groups"],
    hidden: string[] = [],
  ) =>
    renderToStaticMarkup(
      createElement(RollCall, {
        groups,
        stated: new Map(),
        hidden: new Set(hidden),
        now,
      }),
    );

  it("lists each group with links to the details, and the trouble in it", () => {
    const html = render([
      { name: "Product", monitors: [monitor("Website", "up")] },
      {
        name: "API",
        monitors: [
          monitor("Webhooks", "down", { downFrom: ["Asia"] }),
          monitor("Search", "up"),
        ],
      },
    ]);
    expect(html).toContain("Product");
    expect(html).toContain('href="#monitor-website"');
    expect(html).toContain("1 of 2 down");
    expect(html).toContain("Down from Asia for 12 min");
    expect(html).not.toContain("of 1 down");
  });

  it("leaves out what the owner left out, unless it has trouble", () => {
    const html = render(
      [
        {
          name: null,
          monitors: [
            monitor("Website", "up"),
            monitor("Admin", "up"),
            monitor("Cron", "down"),
          ],
        },
      ],
      ["admin", "cron"],
    );
    expect(html).toContain("Website");
    expect(html).not.toContain("Admin");
    expect(html).toContain("Cron");
  });

  it("counts a group's trouble over every monitor in it, listed or not", () => {
    const html = render(
      [
        {
          name: "API",
          monitors: [
            monitor("REST", "up"),
            monitor("Admin", "up"),
            monitor("Webhooks", "down"),
          ],
        },
      ],
      ["admin"],
    );
    expect(html).toContain("1 of 3 down");
    expect(html).not.toContain("Admin");
  });

  it("draws nothing when every monitor is left out", () => {
    expect(
      render(
        [{ name: "All", monitors: [monitor("Website", "up")] }],
        ["website"],
      ),
    ).toBe("");
  });
});
