import { describe, expect, it, vi } from "vitest";
import { monitor } from "@/db/schema";
import { getState, setState } from "./checks";
import { parseMonitorForm, fromJson } from "./monitor-form";
import { testDb } from "./test-db";
import {
  groupComponents,
  lookupVendor,
  normalizeVendorUrl,
  parseStatoss,
  parseStatuspage,
  refreshVendors,
  storedVendor,
  vendorView,
  VENDOR_STALE_MS,
  type VendorDeps,
  type VendorReading,
} from "./vendors";
import { vendorAlerts } from "./vendor-alerts";
import { addDestination, setPageTicks } from "./alert-destinations";
import { describeAlert } from "./alerts";

const SUMMARY = {
  page: { name: "GitHub" },
  status: { indicator: "minor", description: "Minor Service Outage" },
  components: [
    { name: "Services", status: "partial_outage", group: true },
    { name: "API Requests", status: "operational", group: false },
    { name: "Actions", status: "partial_outage", group: false },
    { name: "Pages", status: "major_outage", group: false },
  ],
  incidents: [
    {
      name: "Delays in Actions runs",
      status: "investigating",
      shortlink: "https://stspg.io/abc",
      components: [{ name: "Actions" }],
    },
    { name: "Old news", status: "resolved", components: [] },
  ],
};

describe("reading a vendor page", () => {
  it("reads a Statuspage summary: states, members not groups, open incidents", () => {
    const reading = parseStatuspage(SUMMARY, "https://www.githubstatus.com");
    expect(reading).toEqual({
      name: "GitHub",
      state: "slow",
      components: [
        {
          name: "API Requests",
          state: "up",
          detail: "operational",
          group: null,
        },
        {
          name: "Actions",
          state: "slow",
          detail: "partial_outage",
          group: null,
        },
        { name: "Pages", state: "down", detail: "major_outage", group: null },
      ],
      incidents: [
        {
          name: "Delays in Actions runs",
          url: "https://stspg.io/abc",
          components: ["Actions"],
        },
      ],
    });
  });

  it("reads incident.io's shorter version, with no incidents key and no links", () => {
    const reading = parseStatuspage(
      {
        status: { indicator: "none" },
        components: [{ name: "Login", status: "operational" }],
      },
      "https://status.openai.com",
    );
    expect(reading).toMatchObject({ state: "up", incidents: [] });
    expect(() => parseStatuspage({ page: {} }, "x")).toThrow();
  });

  it("reads a StatOSS page's status.json", () => {
    const reading = parseStatoss(
      {
        page: { name: "Acme", url: "https://status.acme.com", status: "major" },
        monitors: [{ name: "API", status: "down" }],
        incidents: [
          {
            title: "API is down",
            impact: "major",
            monitors: [{ name: "API" }],
          },
        ],
      },
      "https://status.acme.com",
    );
    expect(reading.state).toBe("down");
    expect(reading.components).toEqual([
      { name: "API", state: "down", detail: "down" },
    ]);
    expect(reading.incidents[0]).toMatchObject({ name: "API is down" });
  });

  it("reads a page for the form: groups kept, doubled names dropped, errors worded", async () => {
    const reading = parseStatuspage(
      {
        status: { indicator: "none" },
        components: [
          { id: "g1", name: "Core", group: true, status: "operational" },
          { name: "API", group_id: "g1", status: "operational" },
          { name: "API", group_id: "g2", status: "major_outage" },
          { name: "Pages", status: "degraded_performance" },
        ],
      },
      "https://status.acme.com",
    );
    const found = await lookupVendor("status.acme.com", async () => reading);
    expect(found).toMatchObject({
      url: "https://status.acme.com",
      name: "acme.com",
      components: [
        { name: "API", group: "Core", state: "up" },
        { name: "Pages", group: null, state: "slow" },
      ],
    });
    expect(await lookupVendor("nonsense")).toMatchObject({
      error: expect.stringContaining("status page address"),
    });
    const none = await lookupVendor("status.acme.com", async () => {
      throw new Error("no status feed at that address");
    });
    expect(none).toMatchObject({
      error: expect.stringContaining("Statuspage"),
    });
  });

  it("collects components under their groups whatever order the vendor lists them in", () => {
    const grouped = groupComponents([
      { name: "AMS", group: "Europe" },
      { name: "AMM", group: "Middle East" },
      { name: "Dashboard", group: null },
      { name: "ARN", group: "Europe" },
    ]);
    expect(grouped).toEqual([
      { group: null, items: [{ name: "Dashboard", group: null }] },
      {
        group: "Europe",
        items: [
          { name: "AMS", group: "Europe" },
          { name: "ARN", group: "Europe" },
        ],
      },
      { group: "Middle East", items: [{ name: "AMM", group: "Middle East" }] },
    ]);
  });

  it("stores an address the way it was meant", () => {
    expect(normalizeVendorUrl("github")).toBe("https://www.githubstatus.com");
    expect(normalizeVendorUrl("status.acme.com/")).toBe(
      "https://status.acme.com",
    );
    expect(
      normalizeVendorUrl("http://status.acme.com/api/v2/summary.json?x=1"),
    ).toBe("https://status.acme.com");
    expect(normalizeVendorUrl("not a url")).toBeNull();
    expect(normalizeVendorUrl("localhost")).toBeNull();
  });

  it("takes the vendor fields on a component and ignores them elsewhere", () => {
    expect(
      parseMonitorForm(
        fromJson({
          name: "GitHub",
          type: "component",
          vendorUrl: "GitHub",
          vendorComponent: " Actions ",
        }),
      ),
    ).toMatchObject({
      values: {
        vendorUrl: "https://www.githubstatus.com",
        vendorComponent: "Actions",
      },
    });
    expect(
      parseMonitorForm(
        fromJson({ name: "x", url: "https://a.example", vendorUrl: "GitHub" }),
      ),
    ).toMatchObject({ values: { vendorUrl: null } });
  });
});

describe("following a vendor", () => {
  const URL = "https://www.githubstatus.com";
  const NOW = Date.UTC(2026, 8, 21, 12);

  function setup() {
    const { db, sqlite } = testDb();
    const add = (id: string, component: string | null) => {
      db.insert(monitor)
        .values({
          id,
          pageId: "p1",
          name: id,
          type: "component",
          url: "",
          vendorUrl: URL,
          vendorComponent: component,
        })
        .run();
      setState(sqlite, {
        monitorId: id,
        status: "up",
        consecutiveFails: 0,
        consecutiveSlow: 0,
        since: 1,
      });
    };
    add("whole", null);
    add("actions", "actions");
    add("api", "API Requests");
    add("typo", "Actionz");
    const reading = parseStatuspage(SUMMARY, URL);
    const fetch = vi.fn<(url: string) => Promise<VendorReading>>(
      async () => reading,
    );
    return { db, sqlite, fetch };
  }

  it("moves each component to what the vendor says about it", async () => {
    const deps = setup();
    expect(await refreshVendors(deps, NOW)).toBe(1);
    expect(deps.fetch).toHaveBeenCalledWith(URL);
    const status = (id: string) => getState(deps.sqlite, id)?.status;
    expect(status("whole")).toBe("slow");
    expect(status("actions")).toBe("slow");
    expect(status("api")).toBe("up");
    expect(status("typo")).toBe("up");
    expect(getState(deps.sqlite, "actions")?.since).toBe(NOW);
    expect(getState(deps.sqlite, "api")?.since).toBe(1);
    const row = storedVendor(deps.db, URL);
    // Only the vendor components somebody follows are kept.
    expect(JSON.parse(row?.components ?? "{}").components).toHaveLength(2);
    expect(vendorView(row, URL, "actions", NOW).incidents).toEqual([
      { name: "Delays in Actions runs", url: "https://stspg.io/abc" },
    ]);
    expect(vendorView(row, URL, "API Requests", NOW).incidents).toEqual([]);
    expect(vendorView(row, URL, "Actionz", NOW)).toMatchObject({
      state: null,
      problem: 'No component named "Actionz" on that page.',
    });
    // Not due again until the interval has passed.
    expect(await refreshVendors(deps, NOW + 60_000)).toBe(0);
  });

  it("tells the owner when a component moves with its vendor, not when it is first read", async () => {
    const deps = setup();
    const onChanges = vi.fn<NonNullable<VendorDeps["onChanges"]>>();
    await refreshVendors({ ...deps, onChanges }, NOW);
    expect(onChanges).not.toHaveBeenCalled();
    const worse = parseStatuspage(
      {
        ...SUMMARY,
        components: SUMMARY.components.map((c) =>
          c.name === "Actions" ? { ...c, status: "major_outage" } : c,
        ),
      },
      URL,
    );
    deps.fetch.mockResolvedValue(worse);
    const later = NOW + 10 * 60_000;
    await refreshVendors({ ...deps, onChanges }, later);
    expect(onChanges).toHaveBeenCalledTimes(1);
    const [changes] = onChanges.mock.calls[0];
    expect(changes).toEqual([
      expect.objectContaining({
        monitorId: "actions",
        state: "down",
        since: NOW,
      }),
    ]);
    const [alert] = vendorAlerts(deps.db, changes, later);
    expect(alert.destinations.map((d) => d.kind)).toEqual(["email"]);
    // The channels a person reads get it too; a pager or a webhook does not.
    const ticks = (
      [
        [
          "telegram",
          "-1001234567890",
          "110201543:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw",
        ],
        [
          "pushover",
          "uQiRzpo4DXghDmr9QzzfQu27cmVRsG",
          "azGDORePK8gMaC0QOYAMyEEuzJnyUi",
        ],
        [
          "teams",
          "https://prod-1.westeurope.logic.azure.com/workflows/1",
          null,
        ],
        ["pagerduty", "pd-1", null],
        ["webhook", "https://example.com/hook", null],
      ] as const
    ).map(
      ([kind, target, secret], i) =>
        addDestination(deps.db, "u1", { kind, target, secret }, i + 1).row.id,
    );
    setPageTicks(deps.db, "u1", "p1", ticks);
    expect(
      vendorAlerts(deps.db, changes, later)[0].destinations.map((d) => d.kind),
    ).toEqual(["email", "telegram", "pushover", "teams"]);
    expect(alert.event).toMatchObject({
      kind: "vendor-changed",
      monitor: "actions",
      downSince: NOW,
      vendor: {
        name: "GitHub",
        part: "actions",
        state: "down",
        incidents: [
          { name: "Delays in Actions runs", url: "https://stspg.io/abc" },
        ],
      },
    });
    const { subject, lines } = describeAlert(alert.event);
    expect(subject).toMatch(/: GitHub actions reports an outage$/);
    expect(lines[1]).toBe("Delays in Actions runs: https://stspg.io/abc");
    const back = describeAlert({
      ...alert.event,
      vendor: { ...alert.event.vendor!, state: "up", incidents: [] },
      now: later + 45 * 60_000,
    });
    expect(back.subject).toMatch(/GitHub actions reports it working again$/);
    expect(back.lines[0]).toMatch(/after 55 min\./);
  });

  it("leaves the state alone when the vendor cannot be read, and says so once stale", async () => {
    const deps = setup();
    await refreshVendors(deps, NOW);
    deps.fetch.mockRejectedValue(new Error("answered 503"));
    await refreshVendors(deps, NOW + 10 * 60_000);
    expect(getState(deps.sqlite, "whole")?.status).toBe("slow");
    const row = storedVendor(deps.db, URL);
    expect(row?.error).toBe("answered 503");
    expect(vendorView(row, URL, null, NOW + 10 * 60_000).state).toBe("slow");
    expect(
      vendorView(row, URL, null, NOW + VENDOR_STALE_MS + 60_000),
    ).toMatchObject({
      state: null,
      problem: "Could not be read: answered 503.",
    });
  });

  it("forgets unused vendors", async () => {
    const deps = setup();
    await refreshVendors(deps, NOW);
    expect(storedVendor(deps.db, URL)).toBeDefined();
    deps.db.delete(monitor).run();
    await refreshVendors(deps, NOW + 10 * 60_000);
    expect(storedVendor(deps.db, URL)).toBeUndefined();
  });

  it("lets a component go, once, when the vendor can no longer be read", async () => {
    const deps = setup();
    await refreshVendors(deps, NOW);
    expect(getState(deps.sqlite, "whole")?.status).toBe("slow");
    deps.fetch.mockRejectedValue(new Error("answered 403"));
    const later = NOW + VENDOR_STALE_MS + 10 * 60_000;
    await refreshVendors(deps, later);
    expect(getState(deps.sqlite, "whole")).toMatchObject({
      status: "up",
      since: later,
    });
    // Set by hand after that, it is left alone while the vendor stays silent.
    setState(deps.sqlite, {
      monitorId: "whole",
      status: "down",
      consecutiveFails: 0,
      consecutiveSlow: 0,
      since: later + 1,
    });
    await refreshVendors(deps, later + 10 * 60_000);
    expect(getState(deps.sqlite, "whole")?.status).toBe("down");
    // And the vendor takes it back when it answers again.
    deps.fetch.mockResolvedValue(parseStatuspage(SUMMARY, URL));
    await refreshVendors(deps, later + 20 * 60_000);
    expect(getState(deps.sqlite, "whole")?.status).toBe("slow");
  });

  it("does not read a vendor twice while a slow round is still on it", async () => {
    const deps = setup();
    let release: () => void = () => {};
    deps.fetch.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve(parseStatuspage(SUMMARY, URL));
        }),
    );
    const first = refreshVendors(deps, NOW);
    expect(await refreshVendors(deps, NOW + 60_000)).toBe(0);
    release();
    await first;
    expect(deps.fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps only web addresses out of a vendor's incident links", () => {
    const reading = parseStatuspage(
      {
        ...SUMMARY,
        incidents: [
          {
            name: "x",
            status: "investigating",
            shortlink: "javascript:alert(1)",
          },
        ],
      },
      URL,
    );
    expect(reading.incidents[0].url).toBe(URL);
  });
});
