import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import { alertById, triggerAlert } from "./alert-records";
import { actionLinks } from "./alert-paging";
import { slackPayload, type AlertEvent } from "./alerts";
import { createSource } from "./on-call";
import {
  handleSlackAction,
  updatedBlocks,
  verifySlackRequest,
  type SlackActionPayload,
} from "./slack-interact";
import { ensureOwnTeam } from "./teams";
import { testDb } from "./test-db";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
const T = Date.UTC(2026, 9, 6, 10);
const SECRET = "slack-signing-secret";

function db() {
  return globals.__statossDb!.db;
}

let alertId = "";

beforeEach(() => {
  const handle = testDb();
  globals.__statossDb = handle;
  ensureOwnTeam(handle.db, { id: "u1", name: "Owner" });
  const made = createSource(
    handle.db,
    { id: "p1", userId: "u1" },
    { name: "Grafana" },
    T,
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
    now: T,
  }).alert.id;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function event(): AlertEvent {
  return {
    kind: "alert-triggered",
    page: "Example",
    monitor: "Database is down",
    url: "",
    pageUrl: "https://example.statoss.test",
    dashboardUrl: "https://app.test/app/p1/alerts/x",
    alertId,
    actions: actionLinks(alertId, T),
    now: T,
  };
}

function sign(body: string, ts: number) {
  return `v0=${createHmac("sha256", SECRET).update(`v0:${ts}:${body}`).digest("hex")}`;
}

describe("an alert in Slack", () => {
  it("carries buttons only into a channel connected through StatOSS's app", () => {
    expect(slackPayload(event()).blocks).toBeUndefined();
    const { blocks } = slackPayload(event(), true) as {
      blocks: Array<{
        block_id: string;
        elements?: Array<{ action_id: string; value?: string; url?: string }>;
      }>;
    };
    const actions = blocks.find((b) => b.block_id === "statoss-actions")!;
    expect(actions.elements!.map((e) => e.action_id)).toEqual([
      "acknowledge",
      "resolve",
      "open",
    ]);
    expect(
      event().actions!.acknowledge.endsWith(actions.elements![0].value!),
    ).toBe(true);
    // A resolved alert has nothing to press.
    expect(
      slackPayload({ ...event(), actions: undefined }, true).blocks,
    ).toBeUndefined();
  });
});

describe("Slack's requests", () => {
  it("are checked against the signing secret, within five minutes", () => {
    const body = "payload=%7B%7D";
    const ts = T / 1000;
    expect(
      verifySlackRequest(SECRET, String(ts), sign(body, ts), body, T),
    ).toBe(true);
    expect(
      verifySlackRequest(SECRET, String(ts), sign(body, ts), `${body}x`, T),
    ).toBe(false);
    expect(
      verifySlackRequest("other", String(ts), sign(body, ts), body, T),
    ).toBe(false);
    expect(
      verifySlackRequest(
        SECRET,
        String(ts - 600),
        sign(body, ts - 600),
        body,
        T,
      ),
    ).toBe(false);
    expect(verifySlackRequest(SECRET, null, null, body, T)).toBe(false);
  });
});

describe("a button pressed in Slack", () => {
  function press(
    act: "acknowledge" | "resolve",
    value: string,
  ): SlackActionPayload {
    const message = slackPayload(event(), true) as {
      text: string;
      blocks: never[];
    };
    return {
      type: "block_actions",
      user: { id: "U1", username: "ines", name: "Ines" },
      actions: [{ action_id: act, value }],
      response_url: "https://hooks.slack.com/actions/T1/1/abc",
      message,
    };
  }

  function token(act: "acknowledge" | "resolve") {
    const link = event().actions![act];
    return link.slice(link.lastIndexOf("/") + 1);
  }

  it("acknowledges in the presser's name and rewrites the message", async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response("ok"));
    await handleSlackAction(
      db(),
      press("acknowledge", token("acknowledge")),
      T + 1000,
      fetchFn as unknown as typeof fetch,
    );
    expect(alertById(db(), alertId)).toMatchObject({
      status: "acknowledged",
      acknowledgedBy: "Ines in Slack",
    });
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe("https://hooks.slack.com/actions/T1/1/abc");
    const body = JSON.parse(init.body);
    expect(body.replace_original).toBe(true);
    const ids = body.blocks.map((b: { block_id: string }) => b.block_id);
    expect(ids).toEqual(["statoss-alert", "statoss-state", "statoss-actions"]);
    const left = body.blocks[2].elements.map(
      (e: { action_id: string }) => e.action_id,
    );
    expect(left).toEqual(["resolve", "open"]);
  });

  it("refuses a forged token, or one for another act, and says so to the presser only", async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response("ok"));
    await handleSlackAction(
      db(),
      press("resolve", token("acknowledge")),
      T,
      fetchFn as unknown as typeof fetch,
    );
    await handleSlackAction(
      db(),
      press("acknowledge", "forged"),
      T,
      fetchFn as unknown as typeof fetch,
    );
    expect(alertById(db(), alertId)?.status).toBe("triggered");
    for (const [, init] of fetchFn.mock.calls)
      expect(JSON.parse(init.body)).toMatchObject({
        response_type: "ephemeral",
        replace_original: false,
      });
  });

  it("answers only to Slack's own hooks host", async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response("ok"));
    await handleSlackAction(
      db(),
      {
        ...press("resolve", token("resolve")),
        response_url: "https://evil.example/x",
      },
      T,
      fetchFn as unknown as typeof fetch,
    );
    expect(alertById(db(), alertId)?.status).toBe("resolved");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("leaves only the link once resolved", () => {
    const { blocks } = slackPayload(event(), true) as unknown as {
      blocks: never[];
    };
    const resolved = {
      ...alertById(db(), alertId)!,
      status: "resolved" as const,
      resolvedBy: "Ines in Slack",
    };
    const out = updatedBlocks(blocks, resolved);
    expect(out[1]).toMatchObject({
      block_id: "statoss-state",
      elements: [{ text: "Resolved by Ines in Slack." }],
    });
    expect(
      (out[2] as { elements: Array<{ action_id: string }> }).elements.map(
        (e) => e.action_id,
      ),
    ).toEqual(["open"]);
  });
});

describe("a press from another workspace", () => {
  it("is turned away in a plain workspace, and left to Enterprise Grid", async () => {
    const { pressSlackButton } = await import("./slack-interact");
    const link = event().actions!.acknowledge;
    const base: SlackActionPayload = {
      type: "block_actions",
      user: { id: "U9", name: "Guest", team_id: "T9" },
      team: { id: "T1" },
      actions: [
        {
          action_id: "acknowledge",
          value: link.slice(link.lastIndexOf("/") + 1),
        },
      ],
      response_url: "https://hooks.slack.com/actions/T1/1/abc",
    };
    expect(pressSlackButton(db(), base, T)).toEqual([
      expect.objectContaining({
        text: "Only people in this workspace can do that.",
      }),
    ]);
    expect(alertById(db(), alertId)?.status).toBe("triggered");
    pressSlackButton(db(), { ...base, enterprise: { id: "E1" } }, T);
    expect(alertById(db(), alertId)?.status).toBe("acknowledged");
  });
});
