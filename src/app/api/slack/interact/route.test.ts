import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import { alertById, triggerAlert } from "@/lib/alert-records";
import { actionLinks } from "@/lib/alert-paging";
import { createSource } from "@/lib/on-call";
import { ensureOwnTeam } from "@/lib/teams";
import { testDb } from "@/lib/test-db";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const later = vi.hoisted(() => ({ jobs: [] as Array<() => unknown> }));
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: (job: () => unknown) => later.jobs.push(job),
}));

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
const SECRET = "route-signing-secret";
let alertId = "";

beforeEach(() => {
  vi.stubEnv("STAFF_EMAILS", "owner@example.com");
  vi.stubEnv("SLACK_SIGNING_SECRET", SECRET);
  later.jobs = [];
  const handle = testDb();
  globals.__statossDb = handle;
  ensureOwnTeam(handle.db, { id: "u1", name: "Owner" });
  const made = createSource(
    handle.db,
    { id: "p1", userId: "u1" },
    { name: "Grafana" },
    Date.now(),
    3,
  );
  if ("error" in made) throw new Error(made.error);
  alertId = triggerAlert(handle.db, {
    pageId: "p1",
    sourceId: made.source.id,
    scope: made.source.id,
    dedupKey: "db",
    summary: "Database is down",
    severity: "critical",
    via: "pagerduty",
    by: "Grafana",
    now: Date.now(),
  }).alert.id;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function pressBody(extra: Record<string, unknown> = {}) {
  const link = actionLinks(alertId, Date.now()).acknowledge;
  return new URLSearchParams({
    payload: JSON.stringify({
      type: "block_actions",
      user: { id: "U1", name: "Ines", team_id: "T1" },
      team: { id: "T1" },
      actions: [
        {
          action_id: "acknowledge",
          value: link.slice(link.lastIndexOf("/") + 1),
        },
      ],
      response_url: "https://hooks.slack.com/actions/T1/1/abc",
      message: { text: "x", blocks: [] },
      ...extra,
    }),
  }).toString();
}

function request(
  body: string,
  secret = SECRET,
  ts = Math.floor(Date.now() / 1000),
) {
  const sig = `v0=${createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex")}`;
  return new Request("http://localhost/api/slack/interact", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-slack-request-timestamp": String(ts),
      "x-slack-signature": sig,
    },
    body,
  });
}

describe("POST /api/slack/interact", () => {
  it("is not there without a signing secret", async () => {
    vi.stubEnv("SLACK_SIGNING_SECRET", "");
    const { POST } = await import("./route");
    expect((await POST(request(pressBody()))).status).toBe(404);
  });

  it("refuses a request Slack did not sign", async () => {
    const { POST } = await import("./route");
    expect((await POST(request(pressBody(), "not-the-secret"))).status).toBe(
      401,
    );
    expect(alertById(globals.__statossDb!.db, alertId)?.status).toBe(
      "triggered",
    );
  });

  it("acts at once and rewrites the message after answering", async () => {
    const { POST } = await import("./route");
    const res = await POST(request(pressBody()));
    expect(res.status).toBe(200);
    expect(alertById(globals.__statossDb!.db, alertId)).toMatchObject({
      status: "acknowledged",
      acknowledgedBy: "Ines in Slack",
    });
    expect(later.jobs).toHaveLength(1);
  });

  it("refuses someone from another workspace in a shared channel", async () => {
    const { POST } = await import("./route");
    const res = await POST(
      request(pressBody({ user: { id: "U9", name: "Guest", team_id: "T9" } })),
    );
    expect(res.status).toBe(200);
    expect(alertById(globals.__statossDb!.db, alertId)?.status).toBe(
      "triggered",
    );
  });
});
