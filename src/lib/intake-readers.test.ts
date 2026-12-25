import { describe, expect, it } from "vitest";
import { readChangeEvent, readEventV1, readEventV2 } from "./intake-pagerduty";
import {
  genieKey,
  identifierType,
  readActionBody,
  readCreate,
  severityOf,
} from "./intake-opsgenie";
import { readSentry, severityOfLevel } from "./intake-sentry";

const KEY = "0123456789abcdef0123456789abcdef";

/**
 * The bodies below are shaped like what the senders send, read from their
 * source: Alertmanager's notify/pagerduty and notify/opsgenie, Grafana's
 * receivers, Uptime Kuma's pagerduty.js, Zabbix's media types and the
 * official SDKs.
 */

describe("PagerDuty's Events API v2", () => {
  it("reads Alertmanager's trigger, links and details kept", () => {
    const read = readEventV2({
      routing_key: KEY,
      event_action: "trigger",
      dedup_key:
        "c1a1f1e8d0b6f0b8b4a7c2c9b1b3c6a0f4c4a3e2d1c0b9a8f7e6d5c4b3a2f1e0",
      images: [],
      links: [
        { href: "http://alertmanager:9093/#/alerts?receiver=pd", text: "" },
      ],
      payload: {
        summary: "[FIRING:1] HighLatency api (critical)",
        source: "http://alertmanager:9093",
        severity: "error",
        custom_details: {
          firing: "Labels:\n - alertname = HighLatency",
          num_firing: "1",
          num_resolved: "0",
          resolved: "",
        },
      },
      client: "Alertmanager",
      client_url: "http://alertmanager:9093",
    });
    expect(read).toMatchObject({
      event: {
        routingKey: KEY,
        action: "trigger",
        summary: "[FIRING:1] HighLatency api (critical)",
        source: "http://alertmanager:9093",
        severity: "error",
        details: {
          details: { num_firing: "1" },
          links: [{ href: "http://alertmanager:9093/#/alerts?receiver=pd" }],
          client: "Alertmanager",
        },
      },
    });
  });

  it("reads a resolve that carries the payload again, as Alertmanager's does", () => {
    const read = readEventV2({
      routing_key: KEY,
      event_action: "resolve",
      dedup_key: "group-1",
      payload: { summary: "[RESOLVED] x", source: "am", severity: "error" },
    });
    expect(read).toEqual({
      event: { routingKey: KEY, action: "resolve", dedupKey: "group-1" },
    });
  });

  it("reads the Python SDK's bare trigger and its acknowledge", () => {
    expect(
      readEventV2({
        event_action: "trigger",
        payload: { summary: "Disk full", source: "db1", severity: "critical" },
        routing_key: KEY,
      }),
    ).toMatchObject({ event: { dedupKey: null, severity: "critical" } });
    expect(
      readEventV2({
        event_action: "acknowledge",
        dedup_key: "abc",
        routing_key: KEY,
      }),
    ).toMatchObject({ event: { action: "acknowledge", dedupKey: "abc" } });
  });

  it("refuses what PagerDuty refuses, in its words", () => {
    expect(readEventV2([])).toEqual({ errors: ["Event object is invalid"] });
    expect(
      readEventV2({ routing_key: KEY, event_action: "page" }),
    ).toMatchObject({
      errors: [
        "'event_action' is invalid (must be one of: trigger, acknowledge, resolve)",
      ],
    });
    expect(readEventV2({ routing_key: KEY, event_action: "resolve" })).toEqual({
      errors: ["'dedup_key' is missing or blank"],
    });
    expect(
      readEventV2({
        routing_key: KEY,
        event_action: "trigger",
        payload: { summary: "x", severity: "fatal" },
      }),
    ).toEqual({
      errors: [
        "'payload.source' is missing or blank",
        "'payload.severity' is invalid (must be one of: critical, error, warning, info)",
      ],
    });
    expect(
      readEventV2({
        routing_key: KEY,
        event_action: "trigger",
        dedup_key: "x".repeat(256),
        payload: { summary: "x", source: "y", severity: "info" },
      }),
    ).toEqual({ errors: ["'dedup_key' must be 255 characters or fewer"] });
  });

  it("cuts a summary to 1,024 characters", () => {
    const read = readEventV2({
      routing_key: KEY,
      event_action: "trigger",
      payload: { summary: "a".repeat(2000), source: "y", severity: "info" },
    });
    expect("event" in read && read.event.summary?.length).toBe(1024);
  });
});

describe("PagerDuty's Events API v1", () => {
  it("reads a trigger as critical, and a resolve by incident key", () => {
    expect(
      readEventV1({
        service_key: KEY,
        event_type: "trigger",
        incident_key: "check-1",
        description: "Check is down",
        client: "Healthchecks.io",
        client_url: "https://healthchecks.io",
        details: { last_ping: "2 hours ago" },
      }),
    ).toMatchObject({
      event: {
        action: "trigger",
        dedupKey: "check-1",
        summary: "Check is down",
        severity: "critical",
        source: "Healthchecks.io",
      },
    });
    expect(
      readEventV1({
        service_key: KEY,
        event_type: "resolve",
        incident_key: "check-1",
      }),
    ).toMatchObject({ event: { action: "resolve", dedupKey: "check-1" } });
  });

  it("refuses a trigger without a description", () => {
    expect(readEventV1({ service_key: KEY, event_type: "trigger" })).toEqual({
      errors: ["Description is missing or blank"],
    });
  });
});

describe("PagerDuty's change events", () => {
  it("reads the summary, the time and the first link", () => {
    expect(
      readChangeEvent({
        routing_key: KEY,
        payload: {
          summary: "Build Success: Increase snapshot create timeout",
          timestamp: "2026-10-05T08:42:58.315+0000",
          source: "acme-build-pipeline",
          custom_details: { build_state: "passed" },
        },
        links: [{ href: "https://acme.example/build/2", text: "Build" }],
      }),
    ).toEqual({
      event: {
        routingKey: KEY,
        summary: "Build Success: Increase snapshot create timeout",
        source: "acme-build-pipeline",
        timestamp: Date.UTC(2026, 9, 5, 8, 42, 58, 315),
        link: "https://acme.example/build/2",
      },
    });
  });
});

describe("Opsgenie's Alert API", () => {
  function req(headers: Record<string, string>, query = "") {
    return new Request(`https://api.statoss.test/v2/alerts${query}`, {
      headers,
    });
  }

  it("takes the key as GenieKey, as Basic with the key as the password, or as ?apiKey=", () => {
    expect(genieKey(req({ authorization: `GenieKey ${KEY}` }))).toBe(KEY);
    expect(genieKey(req({ authorization: `geniekey   ${KEY}` }))).toBe(KEY);
    const basic = Buffer.from(`:${KEY}`).toString("base64");
    expect(genieKey(req({ authorization: `Basic ${basic}` }))).toBe(KEY);
    expect(genieKey(req({}, `?apiKey=${KEY}`))).toBe(KEY);
    expect(genieKey(req({}))).toBeNull();
  });

  it("reads Alertmanager's create, empty priority and all", () => {
    expect(
      readCreate({
        alias: "6a3e0c0f1d5a",
        message: "[FIRING:1] HighLatency api",
        description: "Labels:\n - alertname = HighLatency",
        details: { severity: "page" },
        source: "http://alertmanager:9093",
        responders: [{ name: "ops", type: "team" }],
        tags: ["api"],
        note: "",
        priority: "",
        entity: "",
        actions: [],
      }),
    ).toEqual({
      alert: {
        message: "[FIRING:1] HighLatency api",
        alias: "6a3e0c0f1d5a",
        entity: null,
        severity: "warning",
        user: null,
        note: null,
        details: {
          description: "Labels:\n - alertname = HighLatency",
          tags: ["api"],
          details: { severity: "page" },
          source: "http://alertmanager:9093",
          actions: [],
          responders: [{ name: "ops", type: "team" }],
        },
      },
    });
  });

  it("reads Zabbix's create with its user, note and priority", () => {
    expect(
      readCreate({
        message: "Problem: High CPU on web1",
        alias: "4521",
        priority: "P2",
        entity: "web1",
        source: "Zabbix",
        user: "Admin",
        note: "Opened by Zabbix",
        tags: ["zabbix"],
      }),
    ).toMatchObject({
      alert: {
        alias: "4521",
        entity: "web1",
        severity: "error",
        user: "Admin",
        note: "Opened by Zabbix",
      },
    });
  });

  it("refuses an empty message and an unknown priority with Opsgenie's errors", () => {
    expect(readCreate({ message: " " })).toEqual({
      errors: { message: "Message can not be empty." },
    });
    expect(readCreate({ message: "x", priority: "P9" })).toEqual({
      errors: { priority: "Priority should be one of [P1, P2, P3, P4, P5]" },
    });
  });

  it("maps P1 to P5 onto PagerDuty's severities, P3 by default", () => {
    expect(["P1", "P2", "P3", "P4", "P5", undefined].map(severityOf)).toEqual([
      "critical",
      "error",
      "warning",
      "info",
      "info",
      "warning",
    ]);
  });

  it("reads the identifier type, id by default", () => {
    expect(identifierType("https://x/v2/alerts/a/close")).toBe("id");
    expect(
      identifierType("https://x/v2/alerts/a/close?identifierType=alias"),
    ).toBe("alias");
    expect(
      identifierType("https://x/v2/alerts/a/close?identifierType=name"),
    ).toBeNull();
  });

  it("reads the user, source and note of an action", () => {
    expect(
      readActionBody({ user: "Admin", source: "Zabbix", note: "ack" }),
    ).toEqual({
      user: "Admin",
      source: "Zabbix",
      note: "ack",
    });
    expect(readActionBody(undefined)).toEqual({
      user: null,
      source: null,
      note: null,
    });
  });
});

describe("Sentry's webhooks", () => {
  it("reads an issue alert as the issue's alert, at its level", () => {
    expect(
      readSentry("event_alert", {
        action: "triggered",
        actor: { id: "sentry", name: "Sentry", type: "application" },
        data: {
          event: {
            title: "ReferenceError: heck is not defined",
            web_url: "https://acme.sentry.io/issues/1117540176/events/a1/",
            issue_id: "1117540176",
            level: "error",
            culprit: "?(runner)",
            environment: "production",
          },
          triggered_rule: "Very Important Alert Rule!",
        },
        installation: { uuid: "a8e5d37a-696c-4c54-adb5-b3f28d64c7de" },
      }),
    ).toEqual({
      kind: "trigger",
      dedupKey: "issue:1117540176",
      summary: "ReferenceError: heck is not defined",
      severity: "error",
      affected: "?(runner)",
      details: {
        details: {
          rule: "Very Important Alert Rule!",
          level: "error",
          environment: "production",
        },
        links: [
          {
            href: "https://acme.sentry.io/issues/1117540176/events/a1/",
            text: "Open in Sentry",
          },
        ],
      },
    });
  });

  it("opens a metric alert per Sentry incident and resolves it", () => {
    const body = (action: string) => ({
      action,
      data: {
        description_text:
          "1000 events in the last 10 minutes\nFilter: level:error",
        description_title: "Too many errors",
        metric_alert: { id: "4", alert_rule: { name: "Too many errors" } },
        web_url: "https://sentry.io/organizations/baz/alerts/1/",
      },
    });
    expect(readSentry("metric_alert", body("critical"))).toMatchObject({
      kind: "trigger",
      dedupKey: "metric:4",
      severity: "critical",
      summary: "Too many errors",
    });
    expect(readSentry("metric_alert", body("warning"))).toMatchObject({
      severity: "warning",
    });
    expect(readSentry("metric_alert", body("resolved"))).toEqual({
      kind: "resolve",
      dedupKey: "metric:4",
    });
  });

  it("opens an issue when it is created or comes back, and resolves it when it is resolved", () => {
    const body = (action: string) => ({
      action,
      data: {
        issue: {
          id: "1234567890",
          title: "Error generated",
          web_url: "https://example-org.sentry.io/issues/1234567890/",
          level: "fatal",
          shortId: "PYTHON-Y",
          culprit: "worker.run",
          project: { slug: "python" },
        },
      },
    });
    expect(readSentry("issue", body("created"))).toMatchObject({
      kind: "trigger",
      dedupKey: "issue:1234567890",
      severity: "critical",
      affected: "worker.run",
    });
    expect(readSentry("issue", body("unresolved"))).toMatchObject({
      details: { details: { regression: "yes" } },
    });
    expect(readSentry("issue", body("resolved"))).toEqual({
      kind: "resolve",
      dedupKey: "issue:1234567890",
    });
    expect(readSentry("issue", body("assigned"))).toEqual({ kind: "ignore" });
  });

  it("reads the WebHooks plugin's body, which has no resource header", () => {
    expect(
      readSentry(null, {
        id: "27379932",
        project: "project-slug",
        project_name: "Project Name",
        project_slug: "project-slug",
        culprit: "raven.scripts.runner in main",
        level: "warning",
        url: "https://sentry.example/org/project/issues/27379932/",
        message: "This is an example Python exception",
      }),
    ).toMatchObject({
      kind: "trigger",
      dedupKey: "issue:27379932",
      summary: "This is an example Python exception",
      severity: "warning",
    });
    expect(readSentry(null, { hello: "world" })).toEqual({
      error: "Not a Sentry webhook.",
    });
  });

  it("ignores what there is nothing to page about", () => {
    expect(readSentry("installation", { action: "created" })).toEqual({
      kind: "ignore",
    });
    expect(severityOfLevel("debug")).toBe("info");
  });
});
