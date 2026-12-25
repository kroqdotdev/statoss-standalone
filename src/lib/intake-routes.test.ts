import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import { alert, deploy, monitor } from "@/db/schema";
import { alertTimeline } from "./alert-records";
import { createSource, opsgenieKeyForm } from "./on-call";
import { resetIntake, EVENTS_PER_MINUTE } from "./intake";
import { testDb } from "./test-db";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const paging = vi.hoisted(() => ({ changes: [] as Array<[string, string]> }));

// Telling people is alert-paging's, tested on its own; here only what was asked of it.
vi.mock("./alert-paging", async (original) => ({
  ...(await original<typeof import("./alert-paging")>()),
  alertChanged: async (
    _db: unknown,
    a: { summary: string },
    change: string,
  ) => {
    paging.changes.push([change, a.summary]);
  },
}));

const {
  opsgenieAction,
  opsgenieCreate,
  opsgenieGet,
  opsgeniePing,
  opsgenieRequest,
  opsgenieUpdate,
  pagerDutyChange,
  pagerDutyV1,
  pagerDutyV2,
  sentryWebhook,
} = await import("./intake-routes");

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };

let key = "";

beforeEach(() => {
  const handle = testDb();
  globals.__statossDb = handle;
  resetIntake();
  paging.changes = [];
  const made = createSource(
    handle.db,
    { id: "p1", userId: "u1" },
    { name: "Grafana" },
    Date.now(),
    3,
  );
  if ("error" in made) throw new Error(made.error);
  key = made.key;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function db() {
  return globals.__statossDb!.db;
}

function post(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  return new Request(`https://api.statoss.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function trigger(over: Record<string, unknown> = {}) {
  return pagerDutyV2(
    post("/v2/enqueue", {
      routing_key: key,
      event_action: "trigger",
      dedup_key: "db-down",
      payload: {
        summary: "Database is down",
        source: "db1",
        severity: "error",
      },
      ...over,
    }),
  );
}

function alerts() {
  return db().select().from(alert).all();
}

describe("the PagerDuty endpoint", () => {
  it("opens an alert, answers 202 with the key, and pages", async () => {
    const res = await trigger();
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({
      status: "success",
      message: "Event processed",
      dedup_key: "db-down",
    });
    expect(alerts()).toMatchObject([
      {
        pageId: "p1",
        summary: "Database is down",
        affected: "db1",
        severity: "error",
        status: "triggered",
        via: "pagerduty",
      },
    ]);
    expect(paging.changes).toEqual([["created", "Database is down"]]);
  });

  it("counts a second trigger onto the open alert without paging again", async () => {
    await trigger();
    await trigger();
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0].count).toBe(2);
    expect(paging.changes).toHaveLength(1);
  });

  it("acknowledges and resolves by key, and drops either once nothing is open", async () => {
    await trigger();
    const ack = await trigger({ event_action: "acknowledge" });
    expect(ack.status).toBe(202);
    expect(alerts()[0]).toMatchObject({
      status: "acknowledged",
      acknowledgedBy: "Grafana (PagerDuty API)",
    });
    await trigger({ event_action: "resolve" });
    expect(alerts()[0].status).toBe("resolved");
    const late = await trigger({ event_action: "acknowledge" });
    expect(late.status).toBe(202);
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0].status).toBe("resolved");
    expect(paging.changes.map((c) => c[0])).toEqual([
      "created",
      "acknowledged",
      "resolved",
    ]);
  });

  it("makes no alert from an acknowledge or resolve it has not seen", async () => {
    const res = await trigger({ event_action: "resolve", dedup_key: "never" });
    expect(res.status).toBe(202);
    expect(alerts()).toEqual([]);
  });

  it("returns a made-up key for a trigger without one", async () => {
    const res = await trigger({ dedup_key: undefined });
    const body = (await res.json()) as { dedup_key: string };
    expect(body.dedup_key).toBe(alerts()[0].id);
  });

  it("takes the key in Opsgenie's form too", async () => {
    const res = await trigger({ routing_key: opsgenieKeyForm(key) });
    expect(res.status).toBe(202);
  });

  it("refuses an unknown key, bad JSON and a bad event with PagerDuty's 400s", async () => {
    const unknown = await trigger({ routing_key: "f".repeat(32) });
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toMatchObject({ status: "invalid event" });
    const bad = await pagerDutyV2(post("/v2/enqueue", "{not json"));
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ status: "Unrecognized object" });
    const wrong = await trigger({ payload: { summary: "x" } });
    expect(wrong.status).toBe(400);
    expect(alerts()).toEqual([]);
  });

  it("answers 503 with a retry on the read-only standby", async () => {
    vi.stubEnv("READ_ONLY", "1");
    const res = await trigger();
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("60");
  });

  it("throttles a source past 120 events a minute with a 429 and a wait", async () => {
    for (let i = 0; i < EVENTS_PER_MINUTE; i++)
      expect((await trigger()).status).toBe(202);
    const res = await trigger();
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("takes v1 events and answers 200 with the incident key", async () => {
    const res = await pagerDutyV1(
      post("/generic/2010-04-15/create_event.json", {
        service_key: key,
        event_type: "trigger",
        incident_key: "check-1",
        description: "Backup check is down",
        client: "Healthchecks.io",
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: "success",
      message: "Event processed",
      incident_key: "check-1",
    });
    expect(alerts()[0]).toMatchObject({
      severity: "critical",
      via: "pagerduty-v1",
    });
    await pagerDutyV1(
      post("/generic/2010-04-15/create_event.json", {
        service_key: key,
        event_type: "resolve",
        incident_key: "check-1",
      }),
    );
    expect(alerts()[0].status).toBe("resolved");
  });

  it("turns a change event into a deploy marker on the page", async () => {
    const res = await pagerDutyChange(
      post("/v2/change/enqueue", {
        routing_key: key,
        payload: { summary: "v2.4.1 deployed", source: "github-actions" },
        links: [{ href: "https://github.com/acme/app/actions/runs/1" }],
      }),
    );
    expect(res.status).toBe(202);
    expect(db().select().from(deploy).all()).toMatchObject([
      {
        pageId: "p1",
        version: "v2.4.1 deployed",
        url: "https://github.com/acme/app/actions/runs/1",
        note: "Grafana: github-actions",
      },
    ]);
  });
});

describe("the Opsgenie endpoint", () => {
  const auth = () => ({ authorization: `GenieKey ${opsgenieKeyForm(key)}` });

  async function create(body: Record<string, unknown>) {
    const res = await opsgenieCreate(post("/v2/alerts", body, auth()));
    expect(res.status).toBe(202);
    return ((await res.json()) as { requestId: string }).requestId;
  }

  async function status(requestId: string) {
    const res = await opsgenieRequest(
      new Request(`https://api.statoss.test/v2/alerts/requests/${requestId}`, {
        headers: auth(),
      }),
      requestId,
    );
    return {
      status: res.status,
      body: (await res.json()) as { data: Record<string, unknown> },
    };
  }

  function act(
    identifier: string,
    action: string,
    type: string,
    body: unknown = {},
  ) {
    return opsgenieAction(
      post(
        `/v2/alerts/${identifier}/${action}?identifierType=${type}`,
        body,
        auth(),
      ),
      identifier,
      action,
    );
  }

  it("creates, answers with a request id, and reports the request", async () => {
    const id = await create({
      message: "CPU high on web1",
      alias: "cpu-web1",
      priority: "P1",
    });
    expect(alerts()[0]).toMatchObject({
      summary: "CPU high on web1",
      dedupKey: "cpu-web1",
      severity: "critical",
      via: "opsgenie",
    });
    const found = await status(id);
    expect(found.status).toBe(200);
    expect(found.body.data).toMatchObject({
      success: true,
      isSuccess: true,
      action: "Create",
      status: "Created alert",
      alertId: alerts()[0].id,
      alias: "cpu-web1",
    });
    const again = await create({
      message: "CPU high on web1",
      alias: "cpu-web1",
    });
    expect((await status(again)).body.data.status).toBe(
      "Alert count increased",
    );
    expect(alerts()[0].count).toBe(2);
  });

  it("acknowledges by tiny id, notes, and closes by alias with Alertmanager's and Zabbix's calls", async () => {
    await create({
      message: "Disk full",
      alias: "disk",
      user: "Admin",
      note: "Opened by Zabbix",
    });
    expect(
      (await act("1", "acknowledge", "tiny", { user: "Admin" })).status,
    ).toBe(202);
    expect(alerts()[0]).toMatchObject({
      status: "acknowledged",
      acknowledgedBy: "Grafana (Opsgenie API, Admin)",
    });
    expect(
      (await act("disk", "notes", "alias", { note: "Cleaning up" })).status,
    ).toBe(202);
    const closed = await act("disk", "close", "alias", {
      source: "Alertmanager",
    });
    const requestId = ((await closed.json()) as { requestId: string })
      .requestId;
    expect((await status(requestId)).body.data).toMatchObject({
      success: true,
      action: "Close",
      status: "Closed",
    });
    expect(alerts()[0].status).toBe("resolved");
    expect(
      alertTimeline(db(), alerts()[0].id).map((l) => [l.kind, l.body]),
    ).toEqual([
      ["triggered", null],
      ["note", "Opened by Zabbix"],
      ["acknowledged", null],
      ["note", "Cleaning up"],
      ["resolved", null],
    ]);
  });

  it("answers 202 for an alias with nothing open and records that it did not exist", async () => {
    const res = await act("nothing", "close", "alias");
    expect(res.status).toBe(202);
    const requestId = ((await res.json()) as { requestId: string }).requestId;
    expect((await status(requestId)).body.data).toMatchObject({
      success: false,
      status: "Alert does not exist",
    });
  });

  it("wants a note for notes, and a known identifier type", async () => {
    await create({ message: "x", alias: "x" });
    expect((await act("x", "notes", "alias", {})).status).toBe(422);
    expect((await act("x", "close", "name")).status).toBe(422);
  });

  it("refuses a missing or unknown key with Opsgenie's 401", async () => {
    const res = await opsgenieCreate(post("/v2/alerts", { message: "x" }));
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({
      message: "Could not authenticate",
    });
  });

  it("refuses an empty message with Opsgenie's 422", async () => {
    const res = await opsgenieCreate(
      post("/v2/alerts", { message: "" }, auth()),
    );
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({
      errors: { message: "Message can not be empty." },
    });
  });

  it("gives an alert in Opsgenie's shape and takes a new message", async () => {
    await create({
      message: "Queue backed up",
      alias: "queue",
      priority: "P2",
      entity: "worker",
    });
    const a = alerts()[0];
    const res = await opsgenieGet(
      new Request(`https://api.statoss.test/v2/alerts/${a.id}`, {
        headers: auth(),
      }),
      a.id,
    );
    expect(((await res.json()) as { data: unknown }).data).toMatchObject({
      id: a.id,
      tinyId: "1",
      alias: "queue",
      message: "Queue backed up",
      status: "open",
      acknowledged: false,
      priority: "P2",
      entity: "worker",
      count: 1,
    });
    const put = await opsgenieUpdate(
      new Request(
        `https://api.statoss.test/v2/alerts/queue/message?identifierType=alias`,
        {
          method: "PUT",
          headers: { "content-type": "application/json", ...auth() },
          body: JSON.stringify({ message: "Queue draining" }),
        },
      ),
      "queue",
      "message",
    );
    expect(put.status).toBe(202);
    expect(alerts()[0].summary).toBe("Queue draining");
  });

  it("counts a heartbeat ping on the page's heartbeat monitor of that name", async () => {
    db()
      .insert(monitor)
      .values({
        id: "hb",
        pageId: "p1",
        name: "Nightly backup",
        url: "",
        type: "heartbeat",
        heartbeatToken: "t",
        heartbeatPeriodSeconds: 86_400,
        heartbeatGraceSeconds: 3600,
      })
      .run();
    const ping = (name: string) =>
      opsgeniePing(
        new Request(`https://api.statoss.test/v2/heartbeats/${name}/ping`, {
          headers: auth(),
        }),
        name,
      );
    const res = await ping("nightly backup");
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({
      result: "PONG - Heartbeat received",
    });
    const row = db().select().from(monitor).where(eq(monitor.id, "hb")).get();
    expect(row?.heartbeatLastAt).toBeGreaterThan(0);
    // Like Opsgenie, the same answer for a name that is not there.
    expect((await ping("unknown")).status).toBe(202);
  });
});

describe("the Sentry endpoint", () => {
  function hook(resource: string, body: unknown) {
    return sentryWebhook(
      post(`/sentry/${key}`, body, { "sentry-hook-resource": resource }),
      key,
    );
  }

  it("opens an issue's alert, counts its next event onto it, and resolves it with the issue", async () => {
    const event = {
      action: "triggered",
      data: {
        event: {
          title: "TypeError: x is undefined",
          issue_id: "42",
          level: "error",
        },
        triggered_rule: "New issues",
      },
    };
    expect((await hook("event_alert", event)).status).toBe(200);
    await hook("event_alert", event);
    expect(alerts()).toMatchObject([
      {
        summary: "TypeError: x is undefined",
        count: 2,
        via: "sentry",
        dedupKey: "issue:42",
      },
    ]);
    await hook("issue", { action: "resolved", data: { issue: { id: "42" } } });
    expect(alerts()[0]).toMatchObject({
      status: "resolved",
      resolvedBy: "Grafana (Sentry)",
    });
  });

  it("answers 200 to what it does not page about, and 404 to an unknown key", async () => {
    expect((await hook("installation", { action: "created" })).status).toBe(
      200,
    );
    expect(alerts()).toEqual([]);
    const unknown = await sentryWebhook(post("/sentry/x", {}), "f".repeat(32));
    expect(unknown.status).toBe(404);
  });
});

describe("after the review", () => {
  it("gives a key its own source's alerts only, by id or number", async () => {
    const other = createSource(
      db(),
      { id: "p1", userId: "u1" },
      { name: "Sentry" },
      Date.now(),
      3,
    );
    if ("error" in other) throw new Error(other.error);
    await pagerDutyV2(
      post("/v2/enqueue", {
        routing_key: other.key,
        event_action: "trigger",
        payload: { summary: "Sentry's", source: "s", severity: "error" },
      }),
    );
    const theirs = alerts()[0];
    const auth = { authorization: `GenieKey ${key}` };
    const byId = await opsgenieGet(
      new Request(`https://api.statoss.test/v2/alerts/${theirs.id}`, {
        headers: auth,
      }),
      theirs.id,
    );
    expect(byId.status).toBe(404);
    const byTiny = await opsgenieGet(
      new Request(`https://api.statoss.test/v2/alerts/1?identifierType=tiny`, {
        headers: auth,
      }),
      "1",
    );
    expect(byTiny.status).toBe(404);
  });

  it("resolves a removed source's open alerts", async () => {
    await trigger();
    const { removeSourceAndAlerts } = await import("./intake");
    const sourceId = alerts()[0].sourceId!;
    expect(removeSourceAndAlerts(db(), sourceId, Date.now())).toBe(1);
    expect(alerts()[0]).toMatchObject({
      status: "resolved",
      resolvedBy: "The source was removed",
      sourceId: null,
    });
    expect(paging.changes.map((c) => c[0])).toEqual(["created", "resolved"]);
  });
});
