import { describe, expect, it } from "vitest";
import { parseImport } from "./import";

describe("parseImport", () => {
  it("reads UptimeRobot monitors", () => {
    const result = parseImport(
      JSON.stringify({
        monitors: [
          { id: 1, friendly_name: "Site", url: "https://example.com", type: 1 },
          {
            id: 2,
            friendly_name: "Words",
            url: "https://example.com",
            type: 2,
            keyword_value: "ok",
            keyword_type: 2,
          },
          {
            id: 3,
            friendly_name: "DB",
            url: "db.example.com",
            type: 4,
            port: 5432,
          },
          { id: 4, friendly_name: "Ping", url: "10.0.0.1", type: 3 },
          { id: 5, friendly_name: "Cron", url: "", type: 5, interval: 1800 },
        ],
      }),
    );
    if ("error" in result) throw new Error(result.error);
    expect(result.source).toBe("uptimerobot");
    expect(result.monitors.map((c) => c.fields.type)).toEqual([
      "http",
      "http",
      "tcp",
      "ping",
      "heartbeat",
    ]);
    expect(result.monitors[1].fields).toMatchObject({
      keyword: "ok",
      keywordMode: "absent",
    });
    expect(result.monitors[2].fields).toMatchObject({
      host: "db.example.com",
      port: "5432",
    });
    expect(result.monitors[4].fields.periodMinutes).toBe("30");
    expect(result.monitors[4].warning).toContain("ping URL");
  });

  it("reads Better Stack monitors", () => {
    const result = parseImport(
      JSON.stringify({
        data: [
          {
            id: "1",
            attributes: {
              monitor_type: "status",
              url: "https://a",
              pronounceable_name: "A",
              response_time_threshold: 900,
            },
          },
          {
            id: "2",
            attributes: {
              monitor_type: "keyword",
              url: "https://b",
              required_keyword: "fine",
            },
          },
          {
            id: "3",
            attributes: { monitor_type: "tcp", url: "db.b", port: 6379 },
          },
          {
            id: "4",
            attributes: { monitor_type: "playwright", url: "https://c" },
          },
        ],
      }),
    );
    if ("error" in result) throw new Error(result.error);
    expect(result.source).toBe("betterstack");
    expect(result.monitors[0].fields).toMatchObject({
      name: "A",
      slowThresholdMs: "900",
    });
    expect(result.monitors[1].fields).toMatchObject({
      keyword: "fine",
      keywordMode: "present",
    });
    expect(result.monitors[2].fields).toMatchObject({
      type: "tcp",
      host: "db.b",
      port: "6379",
    });
    expect(result.monitors[3].warning).toContain("Browser");
  });

  it("reads Statuspage components with their groups and incidents with updates", () => {
    const components = parseImport(
      JSON.stringify([
        { id: "g1", name: "Backend", group: true, status: "operational" },
        { id: "c1", name: "API", group_id: "g1", status: "partial_outage" },
        { id: "c2", name: "Website", group_id: null, status: "operational" },
      ]),
    );
    if ("error" in components) throw new Error(components.error);
    expect(components.source).toBe("statuspage-components");
    expect(components.monitors.map((c) => c.fields)).toEqual([
      {
        name: "API",
        type: "component",
        groupName: "Backend",
        componentState: "down",
      },
      {
        name: "Website",
        type: "component",
        groupName: "",
        componentState: "up",
      },
    ]);
    const incidents = parseImport(
      JSON.stringify([
        {
          id: "i1",
          name: "Slow API",
          impact: "minor",
          created_at: "2026-09-01T10:00:00Z",
          resolved_at: "2026-09-01T11:00:00Z",
          incident_updates: [
            {
              status: "resolved",
              body: "Fixed.",
              created_at: "2026-09-01T11:00:00Z",
            },
            {
              status: "investigating",
              body: "Looking.",
              created_at: "2026-09-01T10:00:00Z",
            },
          ],
        },
        {
          id: "m1",
          name: "Upgrade",
          impact: "none",
          scheduled_for: "2026-09-02T01:00:00Z",
          scheduled_until: "2026-09-02T02:00:00Z",
          incident_updates: [],
        },
      ]),
    );
    if ("error" in incidents) throw new Error(incidents.error);
    expect(incidents.source).toBe("statuspage-incidents");
    expect(incidents.incidents[0]).toMatchObject({
      kind: "incident",
      impact: "degraded",
      title: "Slow API",
    });
    expect(incidents.incidents[0].updates.map((u) => u.status)).toEqual([
      "investigating",
      "resolved",
    ]);
    expect(incidents.incidents[1]).toMatchObject({
      kind: "maintenance",
      endsAt: Date.parse("2026-09-02T02:00:00Z"),
      resolvedAt: Date.parse("2026-09-02T02:00:00Z"),
    });
  });

  it("reads a CSV by its header and refuses what it cannot read", () => {
    const result = parseImport(
      'Friendly Name,URL,Type\n"API, main",https://api.example.com,HTTP\nDB,db.example.com:5432,Port\nGateway,10.0.0.1,Ping\n',
    );
    if ("error" in result) throw new Error(result.error);
    expect(result.source).toBe("csv");
    expect(result.monitors[0].fields).toMatchObject({
      name: "API, main",
      type: "http",
    });
    expect(result.monitors[1].fields).toMatchObject({
      type: "tcp",
      host: "db.example.com",
    });
    expect(result.monitors[2].fields).toMatchObject({
      type: "ping",
      host: "10.0.0.1",
    });
    expect(parseImport("")).toMatchObject({
      error: expect.stringContaining("Paste"),
    });
    expect(parseImport("just words")).toMatchObject({
      error: expect.stringContaining("Could not read"),
    });
    expect(parseImport('{"hello": 1}')).toMatchObject({
      error: expect.stringContaining("JSON"),
    });
  });
});
