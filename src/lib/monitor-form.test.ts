import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  fromJson,
  fromJsonOver,
  monitorToFields,
  parseMonitorForm,
} from "./monitor-form";
import { useTestPlaces } from "./test-places";

describe("parseMonitorForm", () => {
  it("reads each type from JSON the way the form would", () => {
    const http = parseMonitorForm(
      fromJson({
        name: "API",
        url: "https://a",
        headers: "X-Token: 1",
        slowThresholdMs: 800,
        keyword: "ok",
      }),
    );
    if (http.error !== undefined) throw new Error(http.error);
    expect(http.values).toMatchObject({
      type: "http",
      url: "https://a",
      headers: '{"X-Token":"1"}',
      slowThresholdMs: 800,
      keyword: "ok",
    });
    const tcp = parseMonitorForm(
      fromJson({ name: "DB", type: "tcp", host: "DB.Example.com", port: 5432 }),
    );
    if (tcp.error !== undefined) throw new Error(tcp.error);
    expect(tcp.values).toMatchObject({
      type: "tcp",
      url: "db.example.com",
      port: 5432,
      slowThresholdMs: null,
    });
    const hb = parseMonitorForm(
      fromJson({
        name: "Cron",
        type: "heartbeat",
        periodMinutes: 60,
        graceMinutes: 5,
      }),
    );
    if (hb.error !== undefined) throw new Error(hb.error);
    expect(hb.values).toMatchObject({
      type: "heartbeat",
      url: "",
      heartbeatPeriodSeconds: 3600,
      heartbeatGraceSeconds: 300,
    });
    const cert = parseMonitorForm(
      fromJson({ name: "TLS", type: "certificate", host: "example.com" }),
    );
    if (cert.error !== undefined) throw new Error(cert.error);
    expect(cert.values).toMatchObject({ port: 443, warnDays: 14 });
  });

  it("says what is wrong", () => {
    expect(
      parseMonitorForm(fromJson({ name: "x", type: "tcp", host: "db" })),
    ).toMatchObject({ error: expect.stringContaining("port") });
    expect(
      parseMonitorForm(
        fromJson({ name: "x", type: "dns", host: "not a host" }),
      ),
    ).toMatchObject({ error: expect.stringContaining("hostname") });
    expect(
      parseMonitorForm(
        fromJson({ name: "x", type: "domain", host: "localhost" }),
      ),
    ).toMatchObject({ error: expect.stringContaining("example.com") });
    expect(
      parseMonitorForm(fromJson({ name: "x", type: "heartbeat" })),
    ).toMatchObject({ error: expect.stringContaining("minutes") });
    expect(
      parseMonitorForm(
        fromJson({ name: "", type: "heartbeat", periodMinutes: "5" }),
      ),
    ).toMatchObject({ error: "Give the monitor a name." });
  });

  it("refuses a method or keywordMode it does not know, rather than saving the default", () => {
    const http = { name: "x", url: "https://a.example" };
    expect(
      parseMonitorForm(fromJson({ ...http, method: "FETCH" })),
    ).toMatchObject({ error: expect.stringContaining("method") });
    expect(
      parseMonitorForm(fromJson({ ...http, keywordMode: "maybe" })),
    ).toMatchObject({ error: expect.stringContaining("keywordMode") });
    expect(
      parseMonitorForm(fromJson({ ...http, method: "post" })),
    ).toMatchObject({ values: { method: "POST", keywordMode: "present" } });
    expect(parseMonitorForm(fromJson(http))).toMatchObject({
      values: { method: "GET" },
    });
  });

  it("refuses text over its limit, rather than cutting it", () => {
    expect(
      parseMonitorForm(
        fromJson({
          name: "x",
          type: "dns",
          host: "example.com",
          dnsExpect: "a".repeat(501),
        }),
      ),
    ).toMatchObject({ error: expect.stringContaining("500") });
    expect(
      parseMonitorForm(
        fromJson({
          name: "x",
          type: "component",
          vendorUrl: "www.githubstatus.com",
          vendorComponent: "a".repeat(201),
        }),
      ),
    ).toMatchObject({ error: expect.stringContaining("200") });
  });

  it("reads a headers object name by name", () => {
    const read = (headers: unknown) =>
      parseMonitorForm(
        fromJsonOver({ name: "x", url: "https://a.example", headers }, {}),
      );
    expect(read({ "X-Key": " k ", "X-Count": 2 })).toMatchObject({
      values: { headers: '{"X-Key":"k","X-Count":"2"}' },
    });
    expect(read({})).toMatchObject({ values: { headers: null } });
    expect(read({ "X-Key": "a\nX-Admin: yes" })).toMatchObject({
      error: expect.stringContaining("line break"),
    });
    expect(read({ "X-A: b": "c" })).toMatchObject({
      error: expect.stringContaining("not a header name"),
    });
    expect(read({ "X-Key": { a: 1 } })).toMatchObject({
      error: expect.stringContaining("string"),
    });
    expect(read(["X-Key: k"])).toMatchObject({
      error: expect.stringContaining("object"),
    });
  });

  it("takes an address without https, and a name from the host", () => {
    expect(
      parseMonitorForm(fromJson({ name: "", url: "example.com/health" })),
    ).toMatchObject({
      values: { name: "example.com", url: "https://example.com/health" },
    });
    expect(
      parseMonitorForm(
        fromJson({ name: "", type: "ping", host: "https://Db.Example.com/x" }),
      ),
    ).toMatchObject({
      values: { name: "db.example.com", url: "db.example.com" },
    });
    expect(
      parseMonitorForm(fromJson({ name: "API", url: "http://a.example" })),
    ).toMatchObject({ values: { name: "API", url: "http://a.example" } });
    expect(
      parseMonitorForm(fromJson({ name: "", url: "example.com:8080/x" })),
    ).toMatchObject({ values: { url: "https://example.com:8080/x" } });
    expect(
      parseMonitorForm(fromJson({ name: "", url: "http:/example.com" })),
    ).toMatchObject({ error: "Only http and https URLs can be checked." });
    expect(
      parseMonitorForm(fromJson({ name: "", url: "mailto:a@b.com" })),
    ).toMatchObject({ error: "Only http and https URLs can be checked." });
    expect(
      parseMonitorForm(
        fromJson({ name: "", type: "ping", host: "2001:db8::1" }),
      ),
    ).toMatchObject({ values: { name: "2001:db8::1" } });
  });

  it("lays a partial update over a saved monitor", () => {
    const saved = monitorToFields({
      name: "API",
      type: "http",
      url: "https://a",
      groupName: "Backend",
      slowThresholdMs: 800,
      expectStatus: null,
      method: "POST",
      headers: '{"X":"1"}',
      body: "{}",
      keyword: null,
      keywordMode: "present",
      port: null,
      dnsType: null,
      dnsExpect: null,
      warnDays: null,
      heartbeatPeriodSeconds: null,
      heartbeatGraceSeconds: null,
      vendorUrl: null,
      vendorComponent: null,
    });
    const parsed = parseMonitorForm(
      fromJsonOver({ slowThresholdMs: 500, headers: { Y: "2" } }, saved),
    );
    if (parsed.error !== undefined) throw new Error(parsed.error);
    expect(parsed.values).toMatchObject({
      name: "API",
      method: "POST",
      body: "{}",
      slowThresholdMs: 500,
      headers: '{"Y":"2"}',
      groupName: "Backend",
    });
  });
});

describe("response time locations", () => {
  beforeEach(() => useTestPlaces());
  const base = { name: "API", url: "https://a.example" };

  it("keeps a monitor's own list of regions, a place standing for its region, in the order they are listed", () => {
    const parsed = parseMonitorForm(
      fromJson({ ...base, latencyLocations: ["north-america", "europe"] }),
    );
    if (parsed.error !== undefined) throw new Error(parsed.error);
    expect(parsed.values.latencyLocations).toEqual(["europe", "north-america"]);
    // Places, as the choice took before regions, and this box's region
    // alone stays a list: null would mean the page's choice.
    const places = parseMonitorForm(
      fromJson({ ...base, latencyLocations: "iad,oslo,berlin" }),
    );
    if (places.error !== undefined) throw new Error(places.error);
    expect(places.values.latencyLocations).toEqual(["europe", "north-america"]);
    const home = parseMonitorForm(
      fromJson({ ...base, latencyLocations: ["europe"] }),
    );
    if (home.error !== undefined) throw new Error(home.error);
    expect(home.values.latencyLocations).toEqual(["europe"]);
  });

  it("goes back to the page's choice on null, and keeps it when left out", () => {
    const saved = savedFields();
    const cleared = parseMonitorForm(
      fromJsonOver({ latencyLocations: null }, saved),
    );
    if (cleared.error !== undefined) throw new Error(cleared.error);
    expect(cleared.values.latencyLocations).toBeNull();
    // Left out, the column is not written, so the saved list stays as it
    // is, even one naming a location that is no longer listed.
    const kept = parseMonitorForm(
      fromJsonOver({ name: "Renamed" }, savedFields()),
    );
    if (kept.error !== undefined) throw new Error(kept.error);
    expect("latencyLocations" in kept.values).toBe(false);
    const created = parseMonitorForm(fromJson(base));
    if (created.error !== undefined) throw new Error(created.error);
    expect("latencyLocations" in created.values).toBe(false);
  });

  it("refuses an unknown region or none at all", () => {
    expect(
      parseMonitorForm(fromJson({ ...base, latencyLocations: ["mars"] })),
    ).toMatchObject({ error: expect.stringContaining("mars") });
    expect(
      parseMonitorForm(fromJson({ ...base, latencyLocations: [] })),
    ).toMatchObject({ error: expect.stringContaining("at least one") });
    expect(
      parseMonitorForm(fromJson({ ...base, latencyLocations: { a: 1 } })),
    ).toMatchObject({ error: expect.stringContaining("list of region") });
  });

  it("ignores the choice on a type without a response time", () => {
    const parsed = parseMonitorForm(
      fromJson({
        name: "Backup",
        type: "heartbeat",
        periodMinutes: 60,
        latencyLocations: ["mars"],
      }),
    );
    if (parsed.error !== undefined) throw new Error(parsed.error);
    expect("latencyLocations" in parsed.values).toBe(false);
  });
});

/** A saved HTTP monitor as the fields a partial update is laid over. */
function savedFields() {
  return monitorToFields({
    name: "API",
    type: "http",
    url: "https://a.example",
    groupName: null,
    slowThresholdMs: null,
    expectStatus: null,
    method: "GET",
    headers: null,
    body: null,
    keyword: null,
    keywordMode: "present",
    port: null,
    dnsType: null,
    dnsExpect: null,
    warnDays: null,
    heartbeatPeriodSeconds: null,
    heartbeatGraceSeconds: null,
    vendorUrl: null,
    vendorComponent: null,
  });
}

describe("a monitor's own interval", () => {
  afterEach(() => {
    delete process.env.CHECK_INTERVAL_SECONDS;
  });
  const base = { name: "API", url: "https://a.example" };
  const read = (intervalSeconds: unknown) =>
    parseMonitorForm(fromJson({ ...base, intervalSeconds }));

  it("keeps an interval longer than the server's", () => {
    const parsed = read(300);
    if (parsed.error !== undefined) throw new Error(parsed.error);
    expect(parsed.values.intervalSeconds).toBe(300);
  });

  it("takes empty, or the server's own, as following the server", () => {
    for (const given of ["", 60]) {
      const parsed = read(given);
      if (parsed.error !== undefined) throw new Error(parsed.error);
      expect(parsed.values.intervalSeconds).toBeNull();
    }
  });

  it("leaves the saved interval alone when the field is not sent", () => {
    const parsed = parseMonitorForm(fromJson(base));
    if (parsed.error !== undefined) throw new Error(parsed.error);
    expect("intervalSeconds" in parsed.values).toBe(false);
  });

  it("refuses one shorter than the server's, or past a day", () => {
    process.env.CHECK_INTERVAL_SECONDS = "120";
    expect(read(60).error).toMatch(/from 120/);
    expect(read(86_401).error).toBeDefined();
    expect(read(90.5).error).toBeDefined();
  });
});
