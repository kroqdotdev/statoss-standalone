import { describe, expect, it, vi } from "vitest";
import {
  buildAlertEmail,
  destinationTarget,
  pushoverPayload,
  sendAlert,
  sendAlerts,
  signWebhook,
  slackPayload,
  teamsPayload,
  telegramPayload,
  type AlertDestination,
  type AlertEvent,
  type AlertKind,
} from "./alerts";
import type { Mail } from "./mail";

describe("buildAlertEmail", () => {
  it("describes a down transition with the error and a link to the page", () => {
    const { subject, text } = buildAlertEmail({
      page: "Acme",
      monitor: "Redirector",
      url: "https://go.acme.example",
      pageUrl: "https://acme.example.net",
      kind: "went-down",
      error: "timeout",
      now: 1_700_000_000_000,
    });
    expect(subject).toContain("Acme");
    expect(subject).toContain("Redirector");
    expect(subject).toContain("down");
    expect(text).toContain("https://go.acme.example");
    expect(text).toContain("timeout");
    expect(text).toContain("Down since 14 Nov 22:13 UTC.");
    expect(text).toContain("https://acme.example.net");
  });

  it("says where a failure was seen and sends the owner to the dashboard", () => {
    const { text, html } = buildAlertEmail({
      page: "Acme",
      monitor: "Checkout",
      url: "https://acme.example/pay",
      pageUrl: "https://acme.example.net",
      dashboardUrl: "https://example.net/app/p1",
      seenFrom: ["Aarhus, Denmark", "Copenhagen, Denmark", "Aarhus, Denmark"],
      kind: "went-down",
      error: "timeout",
      downSince: 1_700_000_000_000 - 60_000,
      now: 1_700_000_000_000,
    });
    expect(text).toContain(
      "Down since 14 Nov 22:12 UTC, seen from Aarhus and Copenhagen.",
    );
    expect(text).toContain("Open in the dashboard: https://example.net/app/p1");
    expect(html).not.toContain("Open the status page");
  });

  it("names the regions it is down from, and those that get through", () => {
    const base = {
      page: "Acme",
      monitor: "API",
      url: "https://api.acme.example",
      pageUrl: "https://acme.example.net",
      error: "timeout",
      downSince: 1_700_000_000_000 - 60_000,
      now: 1_700_000_000_000,
    };
    const down = buildAlertEmail({
      ...base,
      kind: "went-down",
      seenFrom: ["Ashburn, USA"],
      regions: ["North America"],
      everywhere: false,
      regionsUp: ["Europe", "Asia"],
    });
    expect(down.subject).toBe("Acme: API is down from North America");
    expect(down.text).toContain(
      "API (https://api.acme.example) is failing from North America.",
    );
    expect(down.text).toContain("Europe and Asia get through.");
    const spread = buildAlertEmail({
      ...base,
      kind: "down-changed",
      regions: ["Europe", "North America", "Asia"],
      everywhere: true,
      regionsUp: [],
    });
    expect(spread.subject).toBe("Acme: API is down everywhere");
    expect(spread.text).toContain("is failing from every region now.");
    // Down from the only region there is: no region in the words.
    const one = buildAlertEmail({
      ...base,
      kind: "went-down",
      regions: ["Europe"],
      everywhere: true,
    });
    expect(one.subject).toBe("Acme: API is down");
  });

  it("nudges about a quiet incident with a link to post an update", () => {
    const { subject, text } = buildAlertEmail({
      page: "Acme",
      monitor: "Payments failing",
      url: "",
      pageUrl: "https://acme.example.net",
      dashboardUrl: "https://example.net/app/p1/incidents/i1",
      kind: "quiet-incident",
      downSince: 1_700_000_000_000 - 75 * 60_000,
      now: 1_700_000_000_000,
    });
    expect(subject).toBe("Acme: no update on Payments failing for 1 h 15 min");
    expect(text).toContain(
      "Its last update was posted 14 Nov 20:58 UTC, 1 h 15 min ago.",
    );
    expect(text).toContain(
      "Post an update: https://example.net/app/p1/incidents/i1",
    );
  });

  it("describes a recovery with the outage duration", () => {
    const now = 1_700_000_000_000;
    const { subject, text } = buildAlertEmail({
      page: "Acme",
      monitor: "Main site",
      url: "https://acme.example",
      pageUrl: "https://acme.example.net",
      kind: "recovered",
      downSince: now - 10 * 60_000,
      now,
    });
    expect(subject).toContain("recovered");
    expect(text).toContain("10 min");
  });
});

describe("sendAlert", () => {
  const event = {
    page: "Acme",
    monitor: "c",
    url: "https://example.com",
    pageUrl: "https://acme.example.net",
    kind: "went-down" as const,
    error: "boom",
    now: 0,
  };

  it("sends via the injected transport to the given address", async () => {
    vi.stubEnv("MAIL_FROM_ALERTS", "alerts@example.net");
    const send = vi.fn<(mail: Mail) => Promise<void>>().mockResolvedValue();
    await sendAlert("ops@example.com", event, send);
    expect(send).toHaveBeenCalledOnce();
    const mail = send.mock.calls[0][0];
    expect(mail.from).toBe('"StatOSS alerts" <alerts@example.net>');
    vi.unstubAllEnvs();
    expect(mail.to).toBe("ops@example.com");
    expect(mail.subject).toContain("down");
  });

  it("never throws when the transport fails", async () => {
    const send = vi
      .fn<(mail: Mail) => Promise<void>>()
      .mockRejectedValue(new Error("smtp down"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      sendAlert("ops@example.com", event, send),
    ).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("posts to Slack, Discord and a signed webhook", async () => {
    const send = vi.fn<(mail: Mail) => Promise<void>>().mockResolvedValue();
    const calls: Array<{
      url: string;
      body: string;
      headers: Record<string, string>;
    }> = [];
    const fetchFn = vi.fn(
      async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({
          url: String(url),
          body: String(init?.body),
          headers: init?.headers as Record<string, string>,
        });
        return new Response("ok", { status: 200 });
      },
    ) as unknown as typeof fetch;
    await sendAlerts(
      [
        { id: "s", kind: "slack", url: "https://hooks.slack.com/x" },
        { id: "d", kind: "discord", url: "https://discord.com/api/webhooks/y" },
        {
          id: "w",
          kind: "webhook",
          url: "https://example.com/hook",
          secret: "s3cret",
        },
      ],
      event,
      { send, fetch: fetchFn },
    );
    expect(send).not.toHaveBeenCalled();
    expect(calls.map((c) => c.url)).toEqual([
      "https://hooks.slack.com/x",
      "https://discord.com/api/webhooks/y",
      "https://example.com/hook",
    ]);
    expect(JSON.parse(calls[0].body)).toEqual(slackPayload(event));
    expect(JSON.parse(calls[1].body).content).toContain("Acme: c is down");
    const hook = JSON.parse(calls[2].body);
    expect(hook).toMatchObject({
      event: "went-down",
      monitor: "c",
      checkpoint: "c",
      error: "boom",
      regions: null,
      everywhere: null,
    });
    expect(calls[2].headers["x-statoss-signature"]).toBe(
      signWebhook("s3cret", calls[2].body),
    );
    expect(calls[2].headers["x-statoss-event"]).toBe("went-down");
  });

  it("keeps sending the other channels when one fails", async () => {
    const send = vi.fn<(mail: Mail) => Promise<void>>().mockResolvedValue();
    const fetchFn = vi.fn(
      async () => new Response("nope", { status: 500 }),
    ) as unknown as typeof fetch;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await sendAlerts(
      [
        { id: "e", kind: "email", to: "ops@example.com" },
        { id: "s", kind: "slack", url: "https://hooks.slack.com/x" },
      ],
      event,
      { send, fetch: fetchFn },
    );
    expect(send).toHaveBeenCalledOnce();
    expect(errorSpy).toHaveBeenCalledOnce();
    errorSpy.mockRestore();
  });

  it("reports which channels took the alert and why one did not", async () => {
    const send = vi.fn<(mail: Mail) => Promise<void>>().mockResolvedValue();
    const fetchFn = vi.fn(
      async () => new Response("nope", { status: 404 }),
    ) as unknown as typeof fetch;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const results = await sendAlerts(
      [
        { id: "e", kind: "email", to: "ops@example.com" },
        { id: "s", kind: "slack", url: "https://hooks.slack.com/x" },
      ],
      { ...event, kind: "test" },
      { send, fetch: fetchFn },
    );
    expect(results).toEqual([
      { destinationId: "e", channel: "email", ok: true },
      {
        destinationId: "s",
        channel: "slack",
        ok: false,
        error: "hooks.slack.com answered 404",
        refused: true,
      },
    ]);
    expect(send.mock.calls[0][0].subject).toBe("Acme: test alert");
    errorSpy.mockRestore();
  });

  it("opens and closes PagerDuty and Opsgenie by one key, and posts text to ntfy", async () => {
    const send = vi.fn<(mail: Mail) => Promise<void>>().mockResolvedValue();
    const calls: Array<{
      url: string;
      body: string;
      headers: Record<string, string>;
    }> = [];
    const fetchFn = vi.fn(
      async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({
          url: String(url),
          body: String(init?.body),
          headers: init?.headers as Record<string, string>,
        });
        return new Response("ok", { status: 202 });
      },
    ) as unknown as typeof fetch;
    const channels = [
      { id: "p", kind: "pagerduty", key: "pd-key" },
      { id: "o", kind: "opsgenie", key: "og-key", eu: true },
      { id: "n", kind: "ntfy", url: "https://ntfy.sh/acme", token: "tok" },
    ] satisfies AlertDestination[];
    const down = { ...event, monitorId: "m1" };
    await sendAlerts(channels, down, { send, fetch: fetchFn });
    expect(calls.map((c) => c.url)).toEqual([
      "https://events.pagerduty.com/v2/enqueue",
      "https://api.eu.opsgenie.com/v2/alerts",
      "https://ntfy.sh/acme",
    ]);
    const pd = JSON.parse(calls[0].body);
    expect(pd).toMatchObject({
      routing_key: "pd-key",
      event_action: "trigger",
      dedup_key: "statoss:m1",
      payload: { severity: "critical", summary: "Acme: c is down" },
    });
    const og = JSON.parse(calls[1].body);
    expect(og).toMatchObject({ alias: "statoss:m1", priority: "P1" });
    expect(calls[1].headers.authorization).toBe("GenieKey og-key");
    expect(calls[2].headers).toMatchObject({
      title: "Acme: c is down",
      priority: "5",
      tags: "rotating_light",
      authorization: "Bearer tok",
    });
    expect(calls[2].body).toContain("is failing");

    calls.length = 0;
    await sendAlerts(
      channels,
      { ...down, kind: "recovered", downSince: down.now - 60_000 },
      { send, fetch: fetchFn },
    );
    expect(JSON.parse(calls[0].body).event_action).toBe("resolve");
    expect(calls[1].url).toBe(
      "https://api.eu.opsgenie.com/v2/alerts/statoss%3Am1/close?identifierType=alias",
    );

    calls.length = 0;
    await sendAlerts(
      channels,
      { ...down, kind: "test" },
      { send, fetch: fetchFn },
    );
    // Channels run side by side, so only the order within each is fixed.
    expect(calls.map((c) => c.url).sort()).toEqual(
      [
        "https://events.pagerduty.com/v2/enqueue",
        "https://events.pagerduty.com/v2/enqueue",
        "https://api.eu.opsgenie.com/v2/alerts",
        "https://api.eu.opsgenie.com/v2/alerts/statoss%3Am1/close?identifierType=alias",
        "https://ntfy.sh/acme",
      ].sort(),
    );
  });
});

const BOT = "110201543:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw";
const APP = "azGDORePK8gMaC0QOYAMyEEuzJnyUi";
const USER = "uQiRzpo4DXghDmr9QzzfQu27cmVRsG";
const WORKFLOW =
  "https://prod-21.westeurope.logic.azure.com:443/workflows/0a1b/triggers/manual/paths/invoke?sig=x";

const down: AlertEvent = {
  page: "Acme <Shop> & Co",
  monitor: "API",
  monitorId: "m1",
  url: "https://api.acme.example/?a=1&b=2",
  pageUrl: 'https://acme.example.net/?x="1"',
  kind: "went-down",
  error: "timeout <10s>",
  now: 1_700_000_000_000,
};

const telegram = {
  id: "t",
  kind: "telegram",
  chatId: "-1001234567890",
  token: BOT,
} satisfies AlertDestination;
const pushover = {
  id: "p",
  kind: "pushover",
  user: USER,
  token: APP,
  emergency: false,
} satisfies AlertDestination;
const teams = {
  id: "m",
  kind: "teams",
  url: WORKFLOW,
} satisfies AlertDestination;

/** A fetch that answers every request alike and keeps what it was sent. */
function recorder(answer: () => Response) {
  const calls: Array<{
    url: string;
    body: string;
    headers: Record<string, string>;
  }> = [];
  const fetchFn = vi.fn(
    async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        body: String(init?.body),
        headers: init?.headers as Record<string, string>,
      });
      return answer();
    },
  ) as unknown as typeof fetch;
  return { calls, fetchFn };
}

const send = () => vi.fn<(mail: Mail) => Promise<void>>().mockResolvedValue();

describe("Telegram", () => {
  it("sends the alert's words as HTML with every value escaped and the page linked", () => {
    const body = telegramPayload(down, "-1001234567890");
    expect(body).toMatchObject({
      chat_id: "-1001234567890",
      parse_mode: "HTML",
      disable_web_page_preview: true,
    });
    const text = body.text as string;
    expect(text.split("\n")[0]).toBe(
      "<b>Acme &lt;Shop&gt; &amp; Co: API is down</b>",
    );
    expect(text).toContain(
      "API (https://api.acme.example/?a=1&amp;b=2) is failing.",
    );
    expect(text).toContain("Error: timeout &lt;10s&gt;");
    expect(text.split("\n").at(-1)).toBe(
      '<a href="https://acme.example.net/?x=&quot;1&quot;">Status page</a>',
    );
    expect(text).not.toMatch(/<(?!\/?b>|a href|\/a>)/);
  });

  it("cuts a long alert to 4,096 characters, markup and all, without breaking an entity", () => {
    const text = telegramPayload(
      {
        ...down,
        monitor: "<&>".repeat(300),
        error: "&".repeat(5000),
      },
      "-1",
    ).text as string;
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(text).toMatch(/<\/b>\n/);
    expect(text).toMatch(/\u2026\n<a href="[^"]+">Status page<\/a>$/);
    // Every & left is the start of an entity.
    expect(text.replace(/&(amp|lt|gt|quot);/g, "")).not.toContain("&");
  });

  it("posts through the owner's bot, and says what Telegram answered a refusal with", async () => {
    const ok = recorder(() => Response.json({ ok: true }));
    const [sent] = await sendAlerts([telegram], down, {
      send: send(),
      fetch: ok.fetchFn,
    });
    expect(sent).toEqual({ destinationId: "t", channel: "telegram", ok: true });
    expect(ok.calls[0].url).toBe(
      `https://api.telegram.org/bot${BOT}/sendMessage`,
    );
    expect(JSON.parse(ok.calls[0].body)).toEqual(
      telegramPayload(down, "-1001234567890"),
    );

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const answers: Array<[number, string, boolean]> = [
      [408, "Request Timeout", false],
      [400, "Bad Request: chat not found", true],
      [401, "Unauthorized", true],
      [403, "Forbidden: bot was blocked by the user", true],
      [429, "Too Many Requests: retry after 5", false],
      [502, "Bad Gateway", false],
    ];
    for (const [status, description, refused] of answers) {
      const no = recorder(() =>
        Response.json(
          { ok: false, error_code: status, description },
          { status },
        ),
      );
      const [r] = await sendAlerts([telegram], down, {
        send: send(),
        fetch: no.fetchFn,
      });
      expect(r).toEqual({
        destinationId: "t",
        channel: "telegram",
        ok: false,
        error: `api.telegram.org answered ${status}: ${description}`,
        refused,
      });
    }
    errorSpy.mockRestore();
  });

  it("never gives the token away, whatever the answer or the error says", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const echo = recorder(() =>
      Response.json(
        { ok: false, description: `Not Found: /bot${BOT}/sendMessage` },
        { status: 404 },
      ),
    );
    const [said] = await sendAlerts([telegram], down, {
      send: send(),
      fetch: echo.fetchFn,
    });
    expect(said.error).toBe(
      "api.telegram.org answered 404: Not Found: /bot[token]/sendMessage",
    );
    const thrown = vi.fn(async (url: string | URL | Request) => {
      throw new Error(`connect failed for ${String(url)}`, {
        cause: new Error(`socket for ${String(url)} closed`),
      });
    }) as unknown as typeof fetch;
    const [failed] = await sendAlerts([telegram], down, {
      send: send(),
      fetch: thrown,
    });
    expect(failed.error).not.toContain(BOT);
    expect(failed.error).toContain("[token]");
    expect(failed.refused).toBe(false);
    // What is logged carries no cause or stack with the URL in it.
    const logged = JSON.stringify(
      errorSpy.mock.calls.map((call) =>
        call.map((v) =>
          v instanceof Error
            ? { message: v.message, stack: v.stack, cause: String(v.cause) }
            : v,
        ),
      ),
    );
    expect(logged).not.toContain(BOT);
    expect(destinationTarget(telegram)).toBe("chat -1001234567890");
    expect(destinationTarget({ ...telegram, chatId: "@acme" })).toBe("@acme");
    errorSpy.mockRestore();
  });
});

describe("Pushover", () => {
  const ALL: AlertKind[] = [
    "went-down",
    "down-changed",
    "still-down",
    "recovered",
    "went-slow",
    "back-to-normal",
    "test",
    "quiet-incident",
    "vendor-changed",
  ];

  it("sends down alerts at high priority and the rest at normal", () => {
    const priorities = ALL.map(
      (kind) => pushoverPayload({ ...down, kind }, pushover).priority,
    );
    expect(Object.fromEntries(ALL.map((k, i) => [k, priorities[i]]))).toEqual({
      "went-down": "1",
      "down-changed": "1",
      "still-down": "1",
      recovered: "0",
      "went-slow": "0",
      "back-to-normal": "0",
      test: "0",
      "quiet-incident": "0",
      "vendor-changed": "0",
    });
    expect(pushoverPayload(down, pushover)).toEqual({
      token: APP,
      user: USER,
      title: "Acme <Shop> & Co: API is down",
      message: expect.stringContaining("Error: timeout <10s>"),
      url: down.pageUrl,
      url_title: "Status page",
      priority: "1",
    });
  });

  it("repeats the down alert every minute for three hours when it is to be acknowledged", () => {
    const urgent = { ...pushover, emergency: true };
    expect(pushoverPayload(down, urgent)).toMatchObject({
      priority: "2",
      retry: "60",
      expire: "10800",
      tags: "statoss-m1",
    });
    // The emergency is already repeating: later notices stay at high.
    for (const kind of ["down-changed", "still-down"] as const) {
      const body = pushoverPayload({ ...down, kind }, urgent);
      expect(body.priority).toBe("1");
      expect(body).not.toHaveProperty("retry");
    }
    for (const kind of ALL.filter((k) => !k.includes("down"))) {
      const body = pushoverPayload({ ...down, kind }, urgent);
      expect(body.priority).toBe("0");
      expect(body).not.toHaveProperty("retry");
    }
  });

  it("cuts long text to Pushover's limits, and the cut alert is still sent", async () => {
    const event = {
      ...down,
      monitor: "m".repeat(400),
      error: `${"e".repeat(1100)}\u{1F600}${"e".repeat(900)}`,
      pageUrl: `https://acme.example.net/${"p".repeat(600)}`,
    };
    const long = pushoverPayload(event, pushover);
    expect(long.title.length).toBe(250);
    expect(long.title.endsWith("\u2026")).toBe(true);
    expect(long.message.length).toBeLessThanOrEqual(1024);
    expect(long.url.length).toBe(512);
    const ok = recorder(() => Response.json({ status: 1 }));
    const [r] = await sendAlerts([pushover], event, {
      send: send(),
      fetch: ok.fetchFn,
    });
    expect(r.ok).toBe(true);
    expect(new URLSearchParams(ok.calls[0].body).get("message")).toBe(
      long.message,
    );
  });

  it("posts a form, cancels the repeats on recovery, and says which field was refused", async () => {
    const ok = recorder(() => Response.json({ status: 1, request: "r" }));
    const urgent = { ...pushover, emergency: true };
    await sendAlerts([urgent], down, { send: send(), fetch: ok.fetchFn });
    expect(ok.calls[0].url).toBe("https://api.pushover.net/1/messages.json");
    expect(ok.calls[0].headers["content-type"]).toBe(
      "application/x-www-form-urlencoded",
    );
    expect(Object.fromEntries(new URLSearchParams(ok.calls[0].body))).toEqual(
      pushoverPayload(down, urgent),
    );
    ok.calls.length = 0;
    await sendAlerts(
      [urgent],
      { ...down, kind: "recovered", downSince: down.now - 60_000 },
      { send: send(), fetch: ok.fetchFn },
    );
    expect(ok.calls.map((c) => c.url)).toEqual([
      "https://api.pushover.net/1/messages.json",
      "https://api.pushover.net/1/receipts/cancel_by_tag/statoss-m1.json",
    ]);
    expect(ok.calls[1].body).toBe(`token=${APP}`);
    // Without the repeat there is nothing to cancel.
    ok.calls.length = 0;
    await sendAlerts(
      [pushover],
      { ...down, kind: "recovered" },
      { send: send(), fetch: ok.fetchFn },
    );
    expect(ok.calls).toHaveLength(1);

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const answers: Array<[number, Record<string, unknown>, string, boolean]> = [
      [
        400,
        { token: "invalid", errors: ["application token is invalid"] },
        "api.pushover.net answered 400: application token is invalid",
        true,
      ],
      [
        400,
        { user: "invalid", errors: ["user identifier is not valid"] },
        "api.pushover.net answered 400: user key is invalid",
        true,
      ],
      [429, {}, "api.pushover.net answered 429", false],
      [500, {}, "api.pushover.net answered 500", false],
    ];
    for (const [status, body, error, refused] of answers) {
      const no = recorder(() => Response.json(body, { status }));
      const [r] = await sendAlerts([pushover], down, {
        send: send(),
        fetch: no.fetchFn,
      });
      expect(r).toMatchObject({ ok: false, error, refused });
      expect(r.error).not.toContain(APP);
    }
    errorSpy.mockRestore();
    expect(destinationTarget(pushover)).toBe(
      `user key ending ${USER.slice(-4)}`,
    );
  });
});

describe("Microsoft Teams", () => {
  it("posts the alert as an Adaptive Card with a link to the page", async () => {
    const card = teamsPayload(down) as {
      attachments: Array<{
        content: {
          body: Array<{ inlines: Array<{ text: string; weight?: string }> }>;
          actions: Array<{ type: string; title: string; url: string }>;
        };
      }>;
    };
    const content = card.attachments[0].content;
    expect(content.body[0].inlines[0]).toMatchObject({
      text: "Acme <Shop> & Co: API is down",
      weight: "Bolder",
    });
    expect(content.body.map((b) => b.inlines[0].text)).toContain(
      "Error: timeout <10s>",
    );
    expect(content.actions).toEqual([
      { type: "Action.OpenUrl", title: "Status page", url: down.pageUrl },
    ]);

    const ok = recorder(() => new Response(null, { status: 202 }));
    const [r] = await sendAlerts([teams], down, {
      send: send(),
      fetch: ok.fetchFn,
    });
    expect(r.ok).toBe(true);
    expect(ok.calls[0].url).toBe(WORKFLOW);
    expect(JSON.parse(ok.calls[0].body)).toEqual(teamsPayload(down));
    expect(destinationTarget(teams)).toBe("prod-21.westeurope.logic.azure.com");
  });

  it("is refused for good when the workflow is gone, and tried again on a 5xx", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const [status, refused] of [
      [404, true],
      [401, true],
      [408, false],
      [429, false],
      [503, false],
    ] as const) {
      const no = recorder(() => new Response("no", { status }));
      const [r] = await sendAlerts([teams], down, {
        send: send(),
        fetch: no.fetchFn,
      });
      expect(r).toMatchObject({
        ok: false,
        error: `prod-21.westeurope.logic.azure.com answered ${status}`,
        refused,
      });
    }
    errorSpy.mockRestore();
  });
});

describe("on-call alerts from sources", () => {
  const T = Date.UTC(2026, 9, 5, 12);
  const base: AlertEvent = {
    kind: "alert-triggered",
    page: "Acme",
    monitor: "Database is down",
    url: "",
    pageUrl: "https://acme.example.net",
    dashboardUrl: "https://example.net/app/p1/alerts/a1",
    alertId: "a1",
    alert: {
      number: 7,
      severity: "error",
      summary: "Database is down",
      source: "Grafana prod",
      affected: "db1.acme.internal",
      detail: ["Primary unreachable"],
      openedAt: T,
    },
    actions: {
      acknowledge: "https://example.net/alerts/act/ack-token",
      resolve: "https://example.net/alerts/act/resolve-token",
    },
    pushoverCallback: "https://example.net/api/alerts/pushover/cb-token",
    now: T,
  };

  it("mails the alert with Acknowledge as the button and Resolve beside it", () => {
    const { subject, text, html } = buildAlertEmail(base);
    expect(subject).toBe("Acme: Database is down");
    expect(text).toContain("Error alert #7 from Grafana prod.");
    expect(text).toContain("Affected: db1.acme.internal");
    expect(text).toContain("Primary unreachable");
    expect(text).toContain(
      "Acknowledge: https://example.net/alerts/act/ack-token",
    );
    expect(text).toContain(
      "Resolve: https://example.net/alerts/act/resolve-token",
    );
    expect(text).toContain(
      "Open in the dashboard: https://example.net/app/p1/alerts/a1",
    );
    expect(html).toContain(">Acknowledge</a>");
  });

  it("words the repeat and the resolution", () => {
    const repeat = buildAlertEmail({
      ...base,
      kind: "alert-repeat",
      now: T + 15 * 60_000,
    });
    expect(repeat.subject).toBe("Acme: not acknowledged: Database is down");
    expect(repeat.text).toContain(
      "has been open for 15 min and nobody has acknowledged it.",
    );
    const done = buildAlertEmail({
      ...base,
      kind: "alert-resolved",
      alert: { ...base.alert!, resolvedBy: "Ana in the dashboard" },
      actions: undefined,
      now: T + 3_600_000,
    });
    expect(done.subject).toBe("Acme: resolved: Database is down");
    expect(done.text).toContain(
      "Alert #7 from Grafana prod was resolved by Ana in the dashboard after 1 h.",
    );
    expect(done.text).not.toContain("Acknowledge");
  });

  it("pages Pushover at emergency priority with the callback and the alert's own tag", () => {
    const d = { user: "u".repeat(30), token: "t".repeat(30), emergency: true };
    expect(pushoverPayload(base, d)).toMatchObject({
      priority: "2",
      tags: "statoss-alert-a1",
      callback: "https://example.net/api/alerts/pushover/cb-token",
    });
    expect(pushoverPayload(base, { ...d, emergency: false }).priority).toBe(
      "1",
    );
    const info = {
      ...base,
      alert: { ...base.alert!, severity: "info" as const },
    };
    expect(pushoverPayload(info, d).priority).toBe("0");
    expect(pushoverPayload({ ...base, kind: "alert-repeat" }, d).priority).toBe(
      "1",
    );
  });

  it("forwards to PagerDuty and Opsgenie under the alert's own key, at its severity", async () => {
    const posted: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchFn = vi.fn(
      async (url: string | URL | Request, init?: RequestInit) => {
        posted.push({ url: String(url), body: JSON.parse(String(init?.body)) });
        return new Response("{}", { status: 202 });
      },
    );
    await sendAlerts(
      [
        { id: "pd", kind: "pagerduty", key: "k".repeat(32) },
        { id: "og", kind: "opsgenie", key: "g", eu: false },
      ],
      base,
      { send: vi.fn(), fetch: fetchFn as unknown as typeof fetch },
    );
    expect(posted[0].body).toMatchObject({
      event_action: "trigger",
      dedup_key: "statoss:alert:a1",
      payload: { severity: "error", summary: "Acme: Database is down" },
    });
    expect(posted[1].body).toMatchObject({
      alias: "statoss:alert:a1",
      priority: "P2",
    });
  });
});
