/**
 * A stand-in for Slack, for the browser journeys: the consent screen says
 * yes at once, the token exchange hands out a webhook of its own, and the
 * webhook keeps what is posted to it, readable at /received. The app is
 * pointed here with SLACK_API_URL. It plays Discord's channel webhooks
 * too, under /api/webhooks/, for DISCORD_API_URL; Telegram's Bot API for
 * TELEGRAM_API_URL (a chat ID of 404 is not found); Pushover's messages
 * API for PUSHOVER_API_URL; and Teams workflows under /workflows/, for
 * TEAMS_API_URL; and PagerDuty's REST API under /pagerduty, for
 * PAGERDUTY_API_URL. Telegram's and Pushover's tokens are kept out of what
 * it records. Asked for user groups, it installs a bot whose Web API keeps them, for
 * on-call; /usergroups shows them. The mail server (e2e/fake-mail.mjs) runs
 * in here too, on FAKE_SMTP_PORT, and /mail shows what it took.
 *
 *   node e2e/fake-slack.mjs   (port FAKE_SLACK_PORT, default 3223)
 */
import { createServer } from "node:http";
import { mails, startMail } from "./fake-mail.mjs";

const PORT = Number(process.env.FAKE_SLACK_PORT ?? 3223);
const BASE = `http://localhost:${PORT}`;
/** What the webhooks were sent, oldest first. */
const received = [];
/** The importer's reads of the stand-in PagerDuty, and the key of the last. */
let pdRun = 0;
let pdKey = "";
/** Each consent picks a channel not picked before, so every journey's is new. */
let channels = 0;
/** Slack user groups the bot made, by id. */
const usergroups = new Map();

function body(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => resolve(data));
  });
}

function json(res, status, value) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", BASE);
  if (req.method === "GET" && url.pathname === "/health")
    return json(res, 200, { ok: true });
  // The consent screen: a channel is picked and allowed at once. Asked for
  // user groups, it installs the bot instead, for on-call groups.
  if (req.method === "GET" && url.pathname === "/oauth/v2/authorize") {
    const back = new URL(url.searchParams.get("redirect_uri") ?? BASE);
    const bot = (url.searchParams.get("scope") ?? "").includes(
      "usergroups:write",
    );
    back.searchParams.set("code", bot ? "journey-bot-code" : "journey-code");
    back.searchParams.set("state", url.searchParams.get("state") ?? "");
    res.writeHead(302, { location: back.toString() });
    return res.end();
  }
  if (req.method === "POST" && url.pathname === "/api/oauth.v2.access") {
    const form = new URLSearchParams(await body(req));
    if (form.get("code") === "journey-bot-code")
      return json(res, 200, {
        ok: true,
        token_type: "bot",
        access_token: "xoxb-journey",
        team: { id: "T0JOURNEY", name: "Acme" },
      });
    if (form.get("code") !== "journey-code")
      return json(res, 200, { ok: false, error: "invalid_code" });
    const channel = `C${++channels}`;
    return json(res, 200, {
      ok: true,
      team: { id: "T0JOURNEY", name: "Acme" },
      incoming_webhook: {
        url: `${BASE}/hooks/T0JOURNEY/${channel}`,
        channel: "#status",
        channel_id: channel,
      },
    });
  }
  // Discord's consent screen: a server and channel are picked at once.
  if (req.method === "GET" && url.pathname === "/oauth2/authorize") {
    const back = new URL(url.searchParams.get("redirect_uri") ?? BASE);
    back.searchParams.set("code", "discord-journey-code");
    back.searchParams.set("state", url.searchParams.get("state") ?? "");
    res.writeHead(302, { location: back.toString() });
    return res.end();
  }
  if (req.method === "POST" && url.pathname === "/api/oauth2/token") {
    const form = new URLSearchParams(await body(req));
    if (
      form.get("code") !== "discord-journey-code" ||
      !(req.headers.authorization ?? "").startsWith("Basic ")
    )
      return json(res, 400, { error: "invalid_grant" });
    const id = 800000 + ++channels;
    return json(res, 200, {
      access_token: "unused",
      scope: "webhook.incoming",
      webhook: {
        id: String(id),
        url: `${BASE}/api/webhooks/${id}/journey-token`,
        guild_id: "900",
        channel_id: String(id),
      },
    });
  }
  // Slack's Web API for on-call groups, with the bot's token: user groups
  // kept here, readable at /usergroups, and anyone found by email.
  if (
    req.method === "POST" &&
    url.pathname.startsWith("/api/") &&
    url.pathname !== "/api/oauth.v2.access" &&
    !url.pathname.startsWith("/api/webhooks/") &&
    !url.pathname.startsWith("/api/oauth2/")
  ) {
    if (req.headers.authorization !== "Bearer xoxb-journey")
      return json(res, 200, { ok: false, error: "invalid_auth" });
    const form = new URLSearchParams(await body(req));
    const method = url.pathname.slice("/api/".length);
    if (method === "usergroups.list")
      return json(res, 200, { ok: true, usergroups: [...usergroups.values()] });
    if (method === "usergroups.create") {
      const group = {
        id: `S${usergroups.size + 1}`,
        handle: form.get("handle"),
        name: form.get("name"),
        description: form.get("description") ?? "",
        date_delete: 0,
        users: [],
      };
      usergroups.set(group.id, group);
      return json(res, 200, { ok: true, usergroup: group });
    }
    if (method === "usergroups.enable") {
      const group = usergroups.get(form.get("usergroup") ?? "");
      if (group) group.date_delete = 0;
      return json(res, 200, { ok: Boolean(group) });
    }
    if (method === "users.lookupByEmail") {
      const email = form.get("email") ?? "";
      return json(res, 200, {
        ok: true,
        user: { id: `U${email.split("@")[0].toUpperCase()}` },
      });
    }
    if (method === "usergroups.users.update") {
      const group = usergroups.get(form.get("usergroup") ?? "");
      if (!group)
        return json(res, 200, { ok: false, error: "no_such_subteam" });
      group.users = (form.get("users") ?? "").split(",");
      return json(res, 200, { ok: true, usergroup: group });
    }
    return json(res, 200, { ok: false, error: "unknown_method" });
  }
  if (req.method === "GET" && url.pathname === "/usergroups")
    return json(res, 200, [...usergroups.values()]);
  // A Discord webhook: any id and token is one, named "Status".
  const discord = /^\/api\/webhooks\/(\d+)\/[\w-]+$/.exec(url.pathname);
  if (discord && req.method === "GET")
    return json(res, 200, {
      id: discord[1],
      name: "Status",
      guild_id: "900",
      channel_id: discord[1],
    });
  if (
    req.method === "POST" &&
    (url.pathname.startsWith("/hooks/") || discord)
  ) {
    const text = await body(req);
    let payload = text;
    try {
      payload = JSON.parse(text);
    } catch {
      // Kept as it came.
    }
    received.push({ path: url.pathname, payload });
    // Discord answers a post with nothing.
    if (discord) {
      res.writeHead(204);
      return res.end();
    }
    res.writeHead(200, { "content-type": "text/plain" });
    return res.end("ok");
  }
  // PagerDuty's REST API, read by the on-call importer: one person, one
  // weekly rotation, one policy and one service. Each read (it starts with
  // the users) gets ids and an integration key of its own, so every run
  // imports something new.
  if (req.method === "GET" && url.pathname.startsWith("/pagerduty/")) {
    if (req.headers.authorization !== "Token token=journey-pd-key")
      return json(res, 401, { error: { message: "Unauthorized" } });
    const path = url.pathname.slice("/pagerduty".length);
    if (path === "/users") {
      pdRun++;
      pdKey = Array.from({ length: 32 }, () =>
        "0123456789abcdef".charAt(Math.floor(Math.random() * 16)),
      ).join("");
      return json(res, 200, {
        users: [
          { id: "PU1", name: "Owner", email: "owner@example.com" },
          { id: "PU2", name: "Dana", email: "dana@elsewhere.example" },
        ],
        more: false,
      });
    }
    const ps = `PS${pdRun}`;
    if (path === "/schedules")
      return json(res, 200, { schedules: [{ id: ps }], more: false });
    if (path === `/schedules/${ps}`)
      return json(res, 200, {
        schedule: {
          id: ps,
          name: "Primary",
          time_zone: "Europe/Copenhagen",
          schedule_layers: [
            {
              id: "L1",
              name: "Weekly",
              start: "2026-01-05T08:00:00Z",
              end: null,
              rotation_virtual_start: "2026-01-05T08:00:00Z",
              rotation_turn_length_seconds: 604800,
              users: [{ user: { id: "PU1" } }, { user: { id: "PU2" } }],
              restrictions: [],
            },
          ],
          final_schedule: { rendered_schedule_entries: [] },
        },
      });
    if (path === `/schedules/${ps}/overrides`)
      return json(res, 200, { overrides: [] });
    if (path === "/escalation_policies")
      return json(res, 200, {
        escalation_policies: [
          {
            id: `PE${pdRun}`,
            name: "Production",
            num_loops: 1,
            escalation_rules: [
              {
                escalation_delay_in_minutes: 15,
                targets: [{ id: ps, type: "schedule_reference" }],
              },
            ],
          },
        ],
        more: false,
      });
    if (path === "/services")
      return json(res, 200, {
        services: [
          {
            id: "PSV1",
            name: "Checkout API",
            escalation_policy: { id: `PE${pdRun}` },
            integrations: [
              {
                id: `PI${pdRun}`,
                type: "events_api_v2_inbound_integration",
                summary: "Events API v2",
                integration_key: pdKey,
              },
            ],
          },
        ],
        more: false,
      });
    return json(res, 404, { error: { message: "Not found" } });
  }
  // Telegram's sendMessage, through any bot: kept under the chat's ID.
  const bot = /^\/bot\d+:[\w-]+\/sendMessage$/.exec(url.pathname);
  if (bot && req.method === "POST") {
    const payload = JSON.parse((await body(req)) || "{}");
    if (String(payload.chat_id) === "404")
      return json(res, 400, {
        ok: false,
        error_code: 400,
        description: "Bad Request: chat not found",
      });
    received.push({ path: `/telegram/${payload.chat_id}`, payload });
    return json(res, 200, {
      ok: true,
      result: { message_id: received.length },
    });
  }
  // Pushover: a message, and the cancel a recovery sends.
  if (req.method === "POST" && url.pathname === "/1/messages.json") {
    const payload = Object.fromEntries(new URLSearchParams(await body(req)));
    delete payload.token;
    received.push({ path: `/pushover/${payload.user}`, payload });
    return json(res, 200, { status: 1, request: `r${received.length}` });
  }
  const cancel = /^\/1\/receipts\/cancel_by_tag\/(.+)\.json$/.exec(
    url.pathname,
  );
  if (cancel && req.method === "POST") {
    await body(req);
    received.push({ path: `/pushover-cancel/${cancel[1]}`, payload: {} });
    return json(res, 200, { status: 1 });
  }
  // A Teams workflow takes the card and answers 202, as Power Automate does.
  if (req.method === "POST" && url.pathname.startsWith("/workflows/")) {
    received.push({
      path: url.pathname,
      payload: JSON.parse((await body(req)) || "{}"),
    });
    res.writeHead(202);
    return res.end();
  }
  if (req.method === "GET" && url.pathname === "/mail")
    return json(res, 200, mails);
  if (req.method === "GET" && url.pathname === "/received")
    return json(res, 200, received);
  json(res, 404, { ok: false, error: "not_found" });
}).listen(PORT, () => console.log(`[fake-slack] on ${BASE}`));
startMail(Number(process.env.FAKE_SMTP_PORT ?? 3226));
