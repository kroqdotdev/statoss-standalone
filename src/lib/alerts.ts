import { setting } from "./settings";
import { fetchPublic } from "./public-fetch";
import { refusedForGood, targetOf } from "./deliveries";
import { MailOffError } from "./mail-off";
import { createHmac } from "node:crypto";
import { renderEmail } from "./emails/layout";
import { env } from "./env";
import {
  formatCount,
  formatDuration,
  formatMailMoment,
  joinPlaces,
} from "./format";
import { alertsFrom, sendMail, type SendMail } from "./mail";
import { recordAlert } from "./metrics";
import { teamsMessage } from "./ms-teams";

export type AlertKind =
  | "went-down"
  /** Still down, but from other regions than the last alert said. */
  | "down-changed"
  | "recovered"
  | "went-slow"
  | "back-to-normal"
  | "still-down"
  | "test"
  /** An open incident with no update for an hour; `monitor` is its title. */
  | "quiet-incident"
  /** A component that follows a vendor moved with the vendor's page. */
  | "vendor-changed"
  /** On-call: an alert from a source opened. */
  | "alert-triggered"
  /** On-call: a source's alert is still open and nobody has acknowledged it. */
  | "alert-repeat"
  /** On-call: a source's alert was resolved. */
  | "alert-resolved"
  /** On-call: an alert paged to one person, by an escalation policy. */
  | "alert-page"
  /** On-call: alerts held back in a flood, summed up. */
  | "alert-summary";

/** On-call: what an alert from a source says, for the alert kinds. */
export interface AlertFacts {
  number: number;
  severity: "critical" | "error" | "warning" | "info";
  summary: string;
  /** The source's name: "Grafana prod". */
  source: string;
  /** What the sender says is affected. */
  affected: string | null;
  /** A few lines of the sender's details. */
  detail: string[];
  openedAt: number;
  /** alert-resolved: who resolved it. */
  resolvedBy?: string | null;
}

export interface AlertEvent {
  kind: AlertKind;
  page: string;
  monitor: string;
  url: string;
  /** Where the public page lives, so the message can link to it. */
  pageUrl: string;
  /**
   * What that link is called: "Status page", or "On-call" for a project's
   * on-call, which has no public page and links to On-call instead.
   */
  pageLabel?: string;
  /** Where the owner deals with it: the page in the dashboard. Email's button goes here. */
  dashboardUrl?: string;
  /** went-down: the places whose checks saw it fail, as visitors know them. */
  seenFrom?: string[];
  /**
   * While down: the regions it is down from, by name, and whether that is
   * every region it is checked from. The regions that get through beside.
   */
  regions?: string[];
  everywhere?: boolean;
  regionsUp?: string[];
  /** quiet-incident: the incident, so a retry can tell whether it still holds. */
  incidentId?: string;
  /**
   * vendor-changed: what the vendor's page says now. `part` is the vendor's
   * component the owner's follows, or null for the whole page.
   */
  vendor?: {
    name: string;
    part: string | null;
    state: "up" | "slow" | "down";
    incidents: Array<{ name: string; url: string }>;
  };
  error?: string | null;
  /** When the outage began, for recoveries and repeat notices. */
  downSince?: number;
  /** The response time that tripped the slow threshold, and the threshold. */
  latencyMs?: number | null;
  thresholdMs?: number | null;
  /** Ties trigger and resolve together on PagerDuty and Opsgenie. */
  monitorId?: string;
  /** test: sent from a page's Alerts tab, or from the account's list of destinations. */
  origin?: "page" | "account";
  /**
   * On-call: the alert this is about. Ties trigger and resolve together on
   * PagerDuty, Opsgenie and Pushover for a source's alerts, and lets a
   * retry tell whether it still holds.
   */
  alertId?: string;
  /** On-call: the alert kinds' own facts. */
  alert?: AlertFacts;
  /**
   * On-call: where acknowledging and resolving happen by email. Signed and
   * good for a week; each opens a page that asks before it acts.
   */
  actions?: { acknowledge: string; resolve: string };
  /** On-call: where Pushover reports that someone acknowledged an emergency. */
  pushoverCallback?: string;
  /** alert-page: whose way it went to, so a retry goes to the same one. */
  person?: { userId: string; method: string };
  /** alert-page: the policy and the level that paged them, from 1. */
  paging?: { policy: string; level: number; levels: number } | null;
  /**
   * alert-summary: how many alerts, the first few as lines, and the first
   * alert's id, whose source says where the summary goes.
   */
  digest?: {
    count: number;
    items: string[];
    alertId?: string;
    /** The alert rule the alerts came from, when a rule made them. */
    rule?: string;
  };
  /**
   * alert-repeat: put back to triggered because an acknowledgement or a
   * snooze ran out, rather than never acknowledged.
   */
  reopened?: "acknowledgement" | "snooze";
  /** alert-summary: the people it went to, each through which way. */
  people?: Array<{ userId: string; method: string }>;
  now: number;
}

/** What a message calls its link to the page: see `pageLabel`. */
function linkLabel(event: Pick<AlertEvent, "pageLabel">): string {
  return event.pageLabel ?? "Status page";
}

/**
 * One place an alert goes: the account's address or a destination the
 * page ticked. The id names it in the delivery record, so a retry goes
 * back to the same one.
 */
export type AlertDestination = {
  id: string;
  /** How the dashboard names it, when that is not the address itself. */
  name?: string;
} & (
  | { kind: "email"; to: string }
  /**
   * `interactive`: a channel connected through StatOSS's own Slack app,
   * whose button presses come back to it.
   */
  | {
      kind: "slack";
      url: string;
      interactive?: boolean;
      /** "TEAM:CHANNEL", when the channel was connected through the app. */
      channelKey?: string;
    }
  | { kind: "discord"; url: string }
  | { kind: "webhook"; url: string; secret: string }
  | { kind: "pagerduty"; key: string }
  | { kind: "opsgenie"; key: string; eu: boolean }
  | { kind: "ntfy"; url: string; token: string | null }
  /** Through the owner's own bot: its token, and the chat it posts in. */
  | { kind: "telegram"; chatId: string; token: string }
  /** `user` is the user or group key, `token` the owner's application's. */
  | { kind: "pushover"; user: string; token: string; emergency: boolean }
  /** A Teams workflow's address. */
  | { kind: "teams"; url: string }
);

/** "Europe", "Europe and Asia", "Europe, Asia and Oceania". */
function joinWords(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** Past this many new alerts from senders in an hour, a team's are summed up. */
export const FLOOD_PER_HOUR = 60;

/**
 * Past this many alerts an alert rule (issue or log) paged one by one in an
 * hour, the rule's further alerts are summed up whatever their severity.
 * Rules open errors and criticals, which are never held for a sender, and
 * one noisy first pull can open hundreds of them at once.
 */
export const RULE_PER_HOUR = 20;

const SEVERITY_WORDS: Record<AlertFacts["severity"], string> = {
  critical: "Critical",
  error: "Error",
  warning: "Warning",
  info: "Info",
};

/** The words of an alert, shared by every channel. */
export function describeAlert(event: AlertEvent): {
  subject: string;
  lines: string[];
} {
  const time = `Time: ${formatMailMoment(event.now)}`;
  const where = event.url ? `${event.monitor} (${event.url})` : event.monitor;
  const downFor =
    event.downSince !== undefined
      ? formatDuration(event.now - event.downSince)
      : "unknown";
  // "down from North America", when it is down from some regions only.
  const partial =
    event.regions && event.regions.length > 0 && !event.everywhere
      ? ` from ${joinWords(event.regions)}`
      : "";
  const getThrough =
    partial && event.regionsUp && event.regionsUp.length > 0
      ? [
          `${joinWords(event.regionsUp)} ${event.regionsUp.length === 1 ? "gets" : "get"} through.`,
        ]
      : [];
  switch (event.kind) {
    case "went-down": {
      // "Aarhus, Denmark" reads as Aarhus in a sentence.
      const places = [
        ...new Set((event.seenFrom ?? []).map((p) => p.split(",")[0].trim())),
      ].filter((p) => p !== "");
      return {
        subject: `${event.page}: ${event.monitor} is down${partial}`,
        lines: [
          `${where} is failing${partial}.`,
          ...getThrough,
          `Error: ${event.error ?? "unknown"}`,
          `Down since ${formatMailMoment(event.downSince ?? event.now)}${
            places.length > 0 ? `, seen from ${joinPlaces(places)}` : ""
          }.`,
        ],
      };
    }
    case "down-changed":
      return {
        subject: `${event.page}: ${event.monitor} is down${partial || (event.everywhere ? " everywhere" : "")}`,
        lines: [
          `${where} is failing${partial || (event.everywhere ? " from every region" : "")} now.`,
          ...getThrough,
          `Error: ${event.error ?? "unknown"}`,
          `Down since ${formatMailMoment(event.downSince ?? event.now)}.`,
        ],
      };
    case "still-down":
      return {
        subject: `${event.page}: ${event.monitor} is still down${partial}`,
        lines: [
          `${where} has been down${partial} for ${downFor}.`,
          ...getThrough,
          `Error: ${event.error ?? "unknown"}`,
          time,
        ],
      };
    case "recovered":
      return {
        subject: `${event.page}: ${event.monitor} recovered`,
        lines: [`${where} is back up.`, `Downtime: ${downFor}`, time],
      };
    case "went-slow":
      return {
        subject: `${event.page}: ${event.monitor} is slow`,
        lines: [
          `${where} is responding, but slowly.`,
          `Response time: ${formatCount(event.latencyMs ?? 0)} ms, over the ${formatCount(event.thresholdMs ?? 0)} ms threshold`,
          time,
        ],
      };
    case "back-to-normal":
      return {
        subject: `${event.page}: ${event.monitor} is back to normal speed`,
        lines: [
          `${where} is responding at normal speed again.`,
          `Slow for: ${downFor}`,
          time,
        ],
      };
    case "quiet-incident": {
      const quietFor = formatDuration(
        event.now - (event.downSince ?? event.now),
      );
      return {
        subject: `${event.page}: no update on ${event.monitor} for ${quietFor}`,
        lines: [
          `${event.monitor} is open on ${event.page}. Its last update was posted ${formatMailMoment(event.downSince ?? event.now)}, ${quietFor} ago.`,
        ],
      };
    }
    case "vendor-changed": {
      const v = event.vendor;
      const what = v?.part ? `${v.name} ${v.part}` : (v?.name ?? event.monitor);
      const said =
        v?.state === "down"
          ? "reports an outage"
          : v?.state === "slow"
            ? "reports trouble"
            : "reports it working again";
      const incidents = (v?.incidents ?? [])
        .slice(0, 3)
        .map((i) => `${i.name}: ${i.url}`);
      return {
        subject: `${event.page}: ${what} ${said}`,
        lines: [
          v?.state === "up" && event.downSince !== undefined
            ? `${what} ${said}, after ${downFor}. ${event.monitor} on ${event.page} shows it.`
            : `${what} ${said}. ${event.monitor} on ${event.page} shows it.`,
          ...incidents,
          time,
        ],
      };
    }
    case "alert-summary": {
      const d = event.digest ?? { count: 0, items: [] };
      const alerts = d.count === 1 ? "alert" : "alerts";
      return {
        subject: `${event.page}: ${formatCount(d.count)} more ${alerts}`,
        lines: [
          d.rule
            ? `${formatCount(d.count)} open ${alerts} from ${d.rule}, held because more came in within an hour than go out one by one.`
            : `${formatCount(d.count)} open ${alerts}, held while more than ${FLOOD_PER_HOUR} came in within an hour.`,
          ...d.items.slice(0, 10),
          ...(d.count > 10 ? [`And ${formatCount(d.count - 10)} more.`] : []),
          time,
        ],
      };
    }
    case "alert-triggered":
    case "alert-page":
    case "alert-repeat":
    case "alert-resolved": {
      const a = event.alert;
      const summary = a?.summary ?? event.monitor;
      const tag = `#${a?.number ?? "?"}`;
      const from = a ? ` from ${a.source}` : "";
      const openFor = formatDuration(event.now - (a?.openedAt ?? event.now));
      const affected = a?.affected ? [`Affected: ${a.affected}`] : [];
      if (event.kind === "alert-resolved")
        return {
          subject: `${event.page}: resolved: ${summary}`,
          lines: [
            `Alert ${tag}${from} was resolved${a?.resolvedBy ? ` by ${a.resolvedBy}` : ""} after ${openFor}.`,
            ...affected,
            time,
          ],
        };
      if (event.kind === "alert-repeat" && event.reopened)
        return {
          subject: `${event.page}: still open: ${summary}`,
          lines: [
            `Alert ${tag}${from} is still open after ${openFor}. Its ${event.reopened} ran out.`,
            ...affected,
            ...(a?.detail ?? []),
            time,
          ],
        };
      if (event.kind === "alert-repeat")
        return {
          subject: `${event.page}: not acknowledged: ${summary}`,
          lines: [
            `Alert ${tag}${from} has been open for ${openFor} and nobody has acknowledged it.`,
            ...affected,
            ...(a?.detail ?? []),
            time,
          ],
        };
      const paged = event.paging
        ? [
            `Paged through ${event.paging.policy}, level ${event.paging.level} of ${event.paging.levels}.`,
          ]
        : [];
      return {
        subject: `${event.page}: ${summary}`,
        lines: [
          `${SEVERITY_WORDS[a?.severity ?? "critical"]} alert ${tag}${from}.`,
          ...paged,
          ...affected,
          ...(a?.detail ?? []),
          `Opened ${formatMailMoment(a?.openedAt ?? event.now)}.`,
        ],
      };
    }
    case "test":
      return event.origin === "account"
        ? {
            subject: `${setting("appName")}: test alert`,
            lines: [
              `Sent from Settings, Destinations in ${setting("appName")}. Alerts for the pages that pick this destination reach it.`,
              time,
            ],
          }
        : {
            subject: `${event.page}: test alert`,
            lines: [
              `Sent from Settings, Notifications on ${event.page}. Alerts for this page reach this channel.`,
              time,
            ],
          };
  }
}

/**
 * What an alert's email is made of: the heading and paragraphs, the one
 * button and the plain links under it. The front page draws the same
 * parts, so the email it shows is the email that is sent.
 */
export function alertEmailParts(
  event: AlertEvent,
): Parameters<typeof renderEmail>[0] {
  const { subject, lines } = describeAlert(event);
  // An open alert is acknowledged from the mail itself; resolving and the
  // dashboard are the links under it.
  if (
    event.actions &&
    event.kind !== "alert-resolved" &&
    event.kind !== "recovered"
  )
    return {
      heading: subject,
      paragraphs: lines,
      action: { label: "Acknowledge", url: event.actions.acknowledge },
      links: [
        { label: "Resolve", url: event.actions.resolve },
        ...(event.dashboardUrl
          ? [{ label: "Open in the dashboard", url: event.dashboardUrl }]
          : []),
      ],
    };
  return {
    heading: subject,
    paragraphs: lines,
    // The owner acts in the dashboard; an alert from before it was
    // named (a queued retry) still has the public page.
    action: event.dashboardUrl
      ? {
          label:
            event.kind === "quiet-incident"
              ? "Post an update"
              : "Open in the dashboard",
          url: event.dashboardUrl,
        }
      : {
          label: event.pageLabel
            ? `Open ${event.pageLabel}`
            : "Open the status page",
          url: event.pageUrl,
        },
  };
}

export function buildAlertEmail(event: AlertEvent): {
  subject: string;
  text: string;
  html: string;
} {
  const parts = alertEmailParts(event);
  return { subject: parts.heading, ...renderEmail(parts) };
}

/** The token at the end of an action link, which a Slack button carries. */
function actToken(link: string): string {
  return link.slice(link.lastIndexOf("/") + 1);
}

/**
 * Slack's incoming webhooks take a text field with mrkdwn. Into a channel
 * connected through StatOSS's own app, an open alert also carries
 * Acknowledge and Resolve buttons, whose presses come back to
 * /api/slack/interact; anywhere else Slack would send them to another app.
 */
export function slackPayload(
  event: AlertEvent,
  interactive = false,
): { text: string; blocks?: unknown[] } {
  const { subject, lines } = describeAlert(event);
  const text = [
    `*${subject}*`,
    ...lines,
    `<${event.pageUrl}|${linkLabel(event)}>`,
  ].join("\n");
  if (!interactive || !event.actions) return { text };
  return {
    text,
    blocks: [
      {
        type: "section",
        block_id: "statoss-alert",
        text: {
          type: "mrkdwn",
          // Cut before the link, which a cut through it would break.
          text: `${[`*${subject}*`, ...lines].join("\n").slice(0, 2800)}\n<${event.pageUrl}|${linkLabel(event)}>`,
        },
      },
      {
        type: "actions",
        block_id: "statoss-actions",
        elements: [
          {
            type: "button",
            action_id: "acknowledge",
            style: "primary",
            text: { type: "plain_text", text: "Acknowledge" },
            value: actToken(event.actions.acknowledge),
          },
          {
            type: "button",
            action_id: "resolve",
            text: { type: "plain_text", text: "Resolve" },
            value: actToken(event.actions.resolve),
          },
          {
            type: "button",
            action_id: "open",
            text: { type: "plain_text", text: `Open in ${setting("appName")}` },
            url: event.dashboardUrl,
          },
        ],
      },
    ],
  };
}

/** Discord webhooks take a content field with markdown. */
export function discordPayload(event: AlertEvent): { content: string } {
  const { subject, lines } = describeAlert(event);
  return {
    content: [
      `**${subject}**`,
      ...lines,
      `${linkLabel(event)}: ${event.pageUrl}`,
    ].join("\n"),
  };
}

/**
 * The generic webhook body: one flat object, stable field names. The
 * monitor's name also goes out as checkpoint, the field's name before
 * 14 Sep 2026, so receivers written then keep working.
 */
export function webhookPayload(event: AlertEvent): Record<string, unknown> {
  return {
    event: event.kind,
    page: event.page,
    monitor: event.monitor,
    checkpoint: event.monitor,
    url: event.url,
    pageUrl: event.pageUrl,
    error: event.error ?? null,
    downSince: event.downSince ?? null,
    latencyMs: event.latencyMs ?? null,
    thresholdMs: event.thresholdMs ?? null,
    // The regions it is down from, and whether that is all of them; null
    // when the event is not about an outage.
    regions: event.regions ?? null,
    everywhere: event.regions ? (event.everywhere ?? false) : null,
    ...(event.alert && event.alertId
      ? {
          alert: {
            id: event.alertId,
            number: event.alert.number,
            severity: event.alert.severity,
            summary: event.alert.summary,
            source: event.alert.source,
            affected: event.alert.affected,
          },
        }
      : {}),
    at: event.now,
  };
}

/** "sha256=<hex>" over the raw body, for the X-StatOSS-Signature header. */
export function signWebhook(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

export interface AlertDeps {
  send: SendMail;
  fetch: typeof fetch;
}

export type ChannelName = AlertDestination["kind"];

/** Whether an event opens a problem, closes one, or is neither. */
function lifecycle(kind: AlertKind): "trigger" | "resolve" | "test" {
  if (kind === "test") return "test";
  return kind === "recovered" ||
    kind === "back-to-normal" ||
    kind === "alert-resolved"
    ? "resolve"
    : "trigger";
}

/** Whether an event is about an alert from a source rather than a monitor. */
function isSourceAlert(event: AlertEvent): boolean {
  return (
    event.kind === "alert-triggered" ||
    event.kind === "alert-page" ||
    event.kind === "alert-repeat" ||
    event.kind === "alert-resolved"
  );
}

function dedupKey(event: AlertEvent): string {
  if (isSourceAlert(event) && event.alertId)
    return `statoss:alert:${event.alertId}`;
  return `statoss:${event.monitorId ?? event.monitor}`;
}

/** PagerDuty Events API v2: one trigger per outage, resolved by the same key. */
export function pagerdutyPayload(
  event: AlertEvent,
  routingKey: string,
  action: "trigger" | "resolve",
): Record<string, unknown> {
  const { subject, lines } = describeAlert(event);
  const severity =
    isSourceAlert(event) && event.alert
      ? event.alert.severity
      : event.kind === "went-slow"
        ? "warning"
        : event.kind === "test"
          ? "info"
          : "critical";
  return {
    routing_key: routingKey,
    event_action: action,
    dedup_key: dedupKey(event),
    payload: {
      summary: subject,
      source: event.url || event.page,
      severity,
      timestamp: new Date(event.now).toISOString(),
      component: event.monitor,
      group: event.page,
      custom_details: { detail: lines.join("\n"), ...webhookPayload(event) },
    },
    links: [{ href: event.pageUrl, text: linkLabel(event) }],
  };
}

export function opsgenieBase(eu: boolean): string {
  return eu ? "https://api.eu.opsgenie.com" : "https://api.opsgenie.com";
}

const OPSGENIE_PRIORITY: Record<AlertFacts["severity"], string> = {
  critical: "P1",
  error: "P2",
  warning: "P3",
  info: "P5",
};

/** Opsgenie alerts API: create with an alias, close by the same alias. */
export function opsgeniePayload(event: AlertEvent): Record<string, unknown> {
  const { subject, lines } = describeAlert(event);
  const priority =
    isSourceAlert(event) && event.alert
      ? OPSGENIE_PRIORITY[event.alert.severity]
      : event.kind === "went-slow"
        ? "P3"
        : event.kind === "test"
          ? "P5"
          : "P1";
  return {
    message: subject,
    alias: dedupKey(event),
    description: `${lines.join("\n")}\n${event.pageUrl}`,
    priority,
    source: "StatOSS",
    entity: event.page,
    details: webhookPayload(event),
  };
}

/** ntfy takes the text as the body and everything else as headers. */
export function ntfyHeaders(event: AlertEvent): Record<string, string> {
  const { subject } = describeAlert(event);
  const priority: Record<AlertKind, string> = {
    "went-down": "5",
    "down-changed": "4",
    "still-down": "4",
    "went-slow": "4",
    recovered: "3",
    "back-to-normal": "3",
    test: "3",
    "quiet-incident": "3",
    "vendor-changed": "3",
    "alert-triggered":
      event.alert?.severity === "info"
        ? "3"
        : event.alert?.severity === "warning"
          ? "4"
          : "5",
    "alert-repeat": "4",
    "alert-resolved": "3",
    "alert-page":
      event.alert?.severity === "info"
        ? "3"
        : event.alert?.severity === "warning"
          ? "4"
          : "5",
    "alert-summary": "4",
  };
  const tags: Record<AlertKind, string> = {
    "went-down": "rotating_light",
    "down-changed": "rotating_light",
    "still-down": "rotating_light",
    "went-slow": "turtle",
    recovered: "white_check_mark",
    "back-to-normal": "white_check_mark",
    test: "bell",
    "quiet-incident": "memo",
    "vendor-changed": "cloud",
    "alert-triggered": "rotating_light",
    "alert-repeat": "rotating_light",
    "alert-resolved": "white_check_mark",
    "alert-page": "rotating_light",
    "alert-summary": "rotating_light",
  };
  return {
    title: subject,
    priority: priority[event.kind],
    tags: tags[event.kind],
    click: event.pageUrl,
  };
}

/** Text for Telegram's HTML: the three characters it reads as markup, and quotes for attributes. */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * At most `max` characters, the last an ellipsis when cut, and never half
 * of a character that takes two. `size` measures a piece as it will be
 * sent (escaped, say); plain length by default.
 */
function clip(
  text: string,
  max: number,
  size: (piece: string) => number = (piece) => piece.length,
): string {
  if (size(text) <= max) return text;
  let out = "";
  let used = 0;
  for (const char of text) {
    const n = size(char);
    if (used + n > max - 1) break;
    out += char;
    used += n;
  }
  return `${out}\u2026`;
}

/** Telegram takes 4,096 characters a message; the HTML is held to that too. */
export const TELEGRAM_MAX = 4096;

/**
 * Telegram's sendMessage: the subject in bold, the lines, and a link to the
 * page, as HTML with every value escaped. Long text is cut so that the
 * message, markup and all, stays within TELEGRAM_MAX and is still sent.
 */
export function telegramPayload(
  event: AlertEvent,
  chatId: string,
): Record<string, unknown> {
  const { subject, lines } = describeAlert(event);
  const escaped = (piece: string) => escapeHtml(piece).length;
  const head = `<b>${escapeHtml(clip(subject, 256, escaped))}</b>`;
  const tail = `<a href="${escapeHtml(event.pageUrl.slice(0, 512))}">${linkLabel(event)}</a>`;
  const room = TELEGRAM_MAX - head.length - tail.length - 2;
  return {
    chat_id: chatId,
    text: [head, escapeHtml(clip(lines.join("\n"), room, escaped)), tail].join(
      "\n",
    ),
    parse_mode: "HTML",
    disable_web_page_preview: true,
  };
}

/** The alerts that say a monitor is down; Pushover sends them above normal. */
const DOWN_KINDS: ReadonlySet<AlertKind> = new Set([
  "went-down",
  "down-changed",
  "still-down",
]);

/** Pushover's limits: the title, the message and the link. */
export const PUSHOVER_MAX = { title: 250, message: 1024, url: 512 };

/** Pushover's emergency notices repeat this often, in seconds, for this long at most. */
export const PUSHOVER_RETRY = 60;
export const PUSHOVER_EXPIRE = 10_800;

/** What an emergency notice is tagged with, so the recovery can cancel its repeats. */
export function pushoverTag(event: AlertEvent): string {
  if (isSourceAlert(event) && event.alertId)
    return alertPushoverTag(event.alertId);
  return `statoss-${(event.monitorId ?? event.monitor).replace(/[^\w-]/g, "")}`;
}

/** The tag of a source's alert's emergency notices. */
export function alertPushoverTag(alertId: string): string {
  return `statoss-alert-${alertId.replace(/[^\w-]/g, "")}`;
}

/**
 * Pushover's messages API, as form fields: down alerts at high priority
 * (1), everything else at normal (0). With the repeat on, the alert that
 * a monitor went down goes as an emergency (2), which Pushover repeats
 * until someone acknowledges it; a still-down notice stays at 1, since the
 * emergency is already repeating. Text past Pushover's limits is cut, so
 * the alert is still sent.
 */
export function pushoverPayload(
  event: AlertEvent,
  d: { user: string; token: string; emergency: boolean },
): Record<string, string> {
  const { subject, lines } = describeAlert(event);
  const paging =
    (event.kind === "alert-triggered" || event.kind === "alert-page") &&
    event.alert?.severity !== "info";
  const priority =
    (event.kind === "went-down" || paging) && d.emergency
      ? 2
      : DOWN_KINDS.has(event.kind) || paging || event.kind === "alert-repeat"
        ? 1
        : 0;
  return {
    token: d.token,
    user: d.user,
    title: clip(subject, PUSHOVER_MAX.title),
    message: clip(lines.join("\n"), PUSHOVER_MAX.message),
    url: event.pageUrl.slice(0, PUSHOVER_MAX.url),
    url_title: linkLabel(event),
    priority: String(priority),
    ...(priority === 2
      ? {
          retry: String(PUSHOVER_RETRY),
          expire: String(PUSHOVER_EXPIRE),
          tags: pushoverTag(event),
          ...(event.pushoverCallback
            ? { callback: event.pushoverCallback.slice(0, 512) }
            : {}),
        }
      : {}),
  };
}

/** A Teams workflow posts the alert as an Adaptive Card with a link to the page. */
export function teamsPayload(event: AlertEvent): Record<string, unknown> {
  const { subject, lines } = describeAlert(event);
  return teamsMessage(subject, lines, [[linkLabel(event), event.pageUrl]]);
}

export interface AlertResult {
  /** The destination's id, as it was given. */
  destinationId: string;
  channel: ChannelName;
  ok: boolean;
  /** What went wrong, for the settings page's test button. */
  error?: string;
  /** Whether the other side refused it, so another try would not help. */
  refused?: boolean;
  /** email: the provider's id for the message, for its later reports. */
  messageId?: string | null;
}

/** A Telegram chat as the dashboard names it: "@northwind_status", or "chat -1001234567890". */
export function telegramChatName(chatId: string): string {
  return chatId.startsWith("@") ? chatId : `chat ${chatId}`;
}

/** A key by its last four, which say which one it is without giving it away. */
export function keyEnding(what: string, key: string): string {
  return `${what} ending ${key.slice(-4)}`;
}

/** The record's name for a destination; never a secret. */
export function destinationTarget(d: AlertDestination): string {
  switch (d.kind) {
    case "email":
      return d.to;
    case "slack":
    case "discord":
    case "webhook":
    case "ntfy":
    case "teams":
      return targetOf(d.url);
    case "pagerduty":
      return "PagerDuty";
    case "opsgenie":
      return "Opsgenie";
    case "telegram":
      return telegramChatName(d.chatId);
    case "pushover":
      return keyEnding("user key", d.user);
  }
}

/**
 * POSTs one alert. A refusal throws "<host> answered <status>", and with
 * `explain`, what the other side said about it after a colon: "chat not
 * found". Never the URL itself, which may hold a token.
 */
async function post(
  fetchFn: typeof fetch,
  url: string,
  body: string,
  headers: Record<string, string>,
  contentType = "application/json",
  explain?: (answer: string) => string | null,
): Promise<void> {
  // Destinations are typed in by owners and posted to from our servers, so
  // one on this box or its network is refused, and the
  // connection goes to the address that was checked (src/lib/public-fetch.ts).
  // No redirects: a destination that moved has to be updated, and a hop
  // could otherwise point the POST at an address the guard refused.
  const res = await (fetchFn === fetch ? fetchPublic : fetchFn)(url, {
    method: "POST",
    headers: { "content-type": contentType, ...headers },
    body,
    signal: AbortSignal.timeout(10_000),
    redirect: "manual",
  });
  if (res.ok || !explain) void res.body?.cancel().catch(() => {});
  if (res.ok) return;
  const said = explain
    ? explain((await res.text().catch(() => "")).slice(0, 4000))
    : null;
  throw new Error(
    `${new URL(url).host} answered ${res.status}${said ? `: ${said}` : ""}`,
  );
}

/** Plain text into a Slack channel through its incoming webhook. */
export function postSlackText(
  fetchFn: typeof fetch,
  url: string,
  text: string,
): Promise<void> {
  return post(fetchFn, url, JSON.stringify({ text }), {});
}

/** One line of what an API said, without the secret that was sent to it. */
function said(text: unknown, secret: string): string | null {
  if (typeof text !== "string") return null;
  const line = text.split(secret).join("[token]").replace(/\s+/g, " ").trim();
  return line === "" ? null : clip(line, 200);
}

/**
 * An error to log and record in place of one from a request whose URL
 * held a token: its message without the token, and nothing else, so no
 * cause or stack a library attached can carry the URL into the log.
 */
function withoutSecret(err: unknown, secret: string): Error {
  const message = err instanceof Error ? err.message : String(err);
  return new Error(message.split(secret).join("[token]"));
}

const PAGERDUTY_EVENTS = "https://events.pagerduty.com/v2/enqueue";

/** A test opens and closes at once, so nothing is left ringing. */
async function sendPagerDuty(
  fetchFn: typeof fetch,
  key: string,
  event: AlertEvent,
): Promise<void> {
  const phase = lifecycle(event.kind);
  const actions: Array<"trigger" | "resolve"> =
    phase === "test" ? ["trigger", "resolve"] : [phase];
  for (const action of actions)
    await post(
      fetchFn,
      PAGERDUTY_EVENTS,
      JSON.stringify(pagerdutyPayload(event, key, action)),
      {},
    );
}

async function sendOpsgenie(
  fetchFn: typeof fetch,
  target: { key: string; eu: boolean },
  event: AlertEvent,
): Promise<void> {
  const base = opsgenieBase(target.eu);
  const headers = { authorization: `GenieKey ${target.key}` };
  const phase = lifecycle(event.kind);
  if (phase !== "resolve")
    await post(
      fetchFn,
      `${base}/v2/alerts`,
      JSON.stringify(opsgeniePayload(event)),
      headers,
    );
  if (phase !== "trigger")
    await post(
      fetchFn,
      `${base}/v2/alerts/${encodeURIComponent(dedupKey(event))}/close?identifierType=alias`,
      JSON.stringify({ source: "StatOSS", note: describeAlert(event).subject }),
      headers,
    );
}

async function sendNtfy(
  fetchFn: typeof fetch,
  target: { url: string; token: string | null },
  event: AlertEvent,
): Promise<void> {
  const { lines } = describeAlert(event);
  await post(
    fetchFn,
    target.url,
    lines.join("\n"),
    {
      ...ntfyHeaders(event),
      ...(target.token ? { authorization: `Bearer ${target.token}` } : {}),
    },
    "text/plain; charset=utf-8",
  );
}

/**
 * Telegram's Bot API, through the owner's own bot. Its answer to a
 * refusal carries a description ("Bad Request: chat not found"), which
 * goes on the record.
 */
async function sendTelegram(
  fetchFn: typeof fetch,
  target: { chatId: string; token: string },
  event: AlertEvent,
): Promise<void> {
  try {
    await post(
      fetchFn,
      `${env.telegramApiUrl}/bot${target.token}/sendMessage`,
      JSON.stringify(telegramPayload(event, target.chatId)),
      {},
      "application/json",
      (answer) => {
        try {
          const body = JSON.parse(answer) as { description?: unknown };
          return said(body.description, target.token);
        } catch {
          return null;
        }
      },
    );
  } catch (err) {
    throw withoutSecret(err, target.token);
  }
}

/**
 * Pushover's messages API. A refusal says which field was wrong
 * ({"token": "invalid"}). A recovery cancels the repeats of the emergency
 * notices the outage sent, once it has been sent itself; a cancel that
 * does not get through leaves them to expire.
 */
async function sendPushover(
  fetchFn: typeof fetch,
  target: { user: string; token: string; emergency: boolean },
  event: AlertEvent,
): Promise<void> {
  const base = env.pushoverApiUrl;
  const form = "application/x-www-form-urlencoded";
  try {
    await post(
      fetchFn,
      `${base}/1/messages.json`,
      new URLSearchParams(pushoverPayload(event, target)).toString(),
      {},
      form,
      (answer) => {
        try {
          const body = JSON.parse(answer) as {
            token?: unknown;
            user?: unknown;
            errors?: unknown;
          };
          if (body.token === "invalid") return "application token is invalid";
          if (body.user === "invalid") return "user key is invalid";
          return Array.isArray(body.errors)
            ? said(body.errors.join("; "), target.token)
            : null;
        } catch {
          return null;
        }
      },
    );
    if (
      target.emergency &&
      (event.kind === "recovered" || event.kind === "alert-resolved")
    )
      await cancelPushoverEmergency(fetchFn, target.token, pushoverTag(event));
  } catch (err) {
    throw withoutSecret(err, target.token);
  }
}

/**
 * Stops the repeats of the emergency notices with a tag, after a
 * recovery or once someone acknowledged the alert. One that does not get
 * through leaves them to expire.
 */
export async function cancelPushoverEmergency(
  fetchFn: typeof fetch,
  token: string,
  tag: string,
): Promise<void> {
  await post(
    fetchFn,
    `${env.pushoverApiUrl}/1/receipts/cancel_by_tag/${encodeURIComponent(tag)}.json`,
    new URLSearchParams({ token }).toString(),
    {},
    "application/x-www-form-urlencoded",
  ).catch((err: unknown) => {
    console.error("[alerts] pushover cancel failed", withoutSecret(err, token));
  });
}

/** Sends one alert to one destination; the provider's message id for email. */
function deliver(
  d: AlertDestination,
  event: AlertEvent,
  deps: AlertDeps,
): Promise<string | null | void> {
  switch (d.kind) {
    case "email":
      return deps.send({
        from: alertsFrom(),
        to: d.to,
        ...buildAlertEmail(event),
      });
    case "slack":
      return post(
        deps.fetch,
        d.url,
        JSON.stringify(slackPayload(event, d.interactive === true)),
        {},
      );
    case "discord":
      return post(deps.fetch, d.url, JSON.stringify(discordPayload(event)), {});
    case "pagerduty":
      return sendPagerDuty(deps.fetch, d.key, event);
    case "opsgenie":
      return sendOpsgenie(deps.fetch, d, event);
    case "ntfy":
      return sendNtfy(deps.fetch, d, event);
    case "telegram":
      return sendTelegram(deps.fetch, d, event);
    case "pushover":
      return sendPushover(deps.fetch, d, event);
    case "teams":
      return post(deps.fetch, d.url, JSON.stringify(teamsPayload(event)), {});
    case "webhook": {
      const body = JSON.stringify(webhookPayload(event));
      return post(deps.fetch, d.url, body, {
        "x-statoss-event": event.kind,
        "x-statoss-signature": signWebhook(d.secret, body),
      });
    }
  }
}

/**
 * Delivers one alert to every destination given. Each fails on its own:
 * a dead Slack webhook does not stop the email.
 */
export async function sendAlerts(
  destinations: AlertDestination[],
  event: AlertEvent,
  deps: AlertDeps = { send: sendMail, fetch },
): Promise<AlertResult[]> {
  const { subject } = describeAlert(event);
  const results = await Promise.allSettled(
    destinations.map((d) => deliver(d, event, deps)),
  );
  return results.map((result, i) => {
    const d = destinations[i];
    recordAlert(d.kind, result.status === "fulfilled");
    if (result.status === "fulfilled") {
      console.log(`[alerts] ${d.kind}: sent "${subject}"`);
      return {
        destinationId: d.id,
        channel: d.kind,
        ok: true,
        ...(typeof result.value === "string"
          ? { messageId: result.value }
          : {}),
      };
    }
    const reason: unknown = result.reason;
    if (reason instanceof MailOffError)
      console.warn(`[alerts] no email for "${subject}": SMTP_HOST is not set`);
    else console.error(`[alerts] ${d.kind} failed for "${subject}"`, reason);
    return {
      destinationId: d.id,
      channel: d.kind,
      ok: false,
      error: reason instanceof Error ? reason.message : String(reason),
      refused: refusedForGood(reason),
    };
  });
}

/** One email alert, kept for callers that only have an address. */
export async function sendAlert(
  to: string,
  event: AlertEvent,
  send: SendMail = sendMail,
): Promise<void> {
  await sendAlerts([{ id: "email", kind: "email", to }], event, {
    send,
    fetch,
  });
}
