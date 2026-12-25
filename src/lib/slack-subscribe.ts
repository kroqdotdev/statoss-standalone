import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Db } from "@/db";
import { statusPage, subscriber } from "@/db/schema";
import { visiblePage } from "./page-visibility";
import type { SubscriberMessage } from "./emails/subscriber";
import { env } from "./env";
import { newId } from "./ids";
import { readState, signState } from "./oauth-state";
import { seal } from "./secrets";
import { confirmWithRoom } from "./subscriber-room";

/**
 * Slack subscribers. "Add to Slack" on a public page sends the visitor to
 * Slack, where they pick a channel; Slack sends them back to
 * /api/slack/callback with a code that is traded for an incoming webhook
 * into that channel. The webhook URL is the subscriber: it sits where an
 * email address would, confirmed from the start, and incident updates are
 * posted to it. Removing the app from the channel ends it on Slack's side;
 * the first refused post after that drops the row.
 */

export function slackSubscribeEnabled(): boolean {
  return env.slack !== undefined;
}

/** Where Slack sends the visitor back to. Registered on the Slack app. */
export function slackRedirectUri(): string {
  return `${env.appUrl.replace(/\/$/, "")}/api/slack/callback`;
}

type SlackState =
  | {
      /** A visitor's "Add to Slack" on a public page. */
      purpose?: "subscribe";
      pageId: string;
      /** Monitor ids the visitor ticked. Empty means the whole page. */
      monitorIds: string[];
      exp: number;
    }
  | {
      /** An owner's "Connect Slack" for alerts, from a page's Alerts tab or the account's list. */
      purpose: "alerts";
      userId: string;
      /** The page to tick the channel on, or null from the account's list. */
      pageId: string | null;
      exp: number;
    }
  | {
      /** An owner's "Connect Slack" for on-call groups, from a schedule or the list. */
      purpose: "oncall";
      userId: string;
      scheduleId: string | null;
      exp: number;
    };

/** The state as it is signed: every field but the expiry, which signing adds. */
type WithoutExp<T> = T extends unknown ? Omit<T, "exp"> : never;
type StateInput = WithoutExp<SlackState>;

/** The state Slack carries through the round trip, signed so it cannot be made up. */
export function signSlackState(input: StateInput, now: number): string {
  return signState("slack-subscribe", input, now);
}

export function readSlackState(state: string, now: number): SlackState | null {
  return readState<SlackState>("slack-subscribe", state, now);
}

/**
 * What every incoming webhook Slack hands out starts with. A stand-in for
 * Slack (the journeys') hands out its own, under /hooks/.
 */
export function slackHooksPrefix(): string {
  return env.slackApiUrl === "https://slack.com"
    ? "https://hooks.slack.com/"
    : `${env.slackApiUrl}/hooks/`;
}

/** Slack's consent screen, asking for one incoming webhook and nothing else. */
export function slackAuthorizeUrl(state: string): string {
  const url = new URL(`${env.slackApiUrl}/oauth/v2/authorize`);
  url.searchParams.set("client_id", env.slack?.clientId ?? "");
  url.searchParams.set("scope", "incoming-webhook");
  url.searchParams.set("redirect_uri", slackRedirectUri());
  url.searchParams.set("state", state);
  return url.toString();
}

/** Slack's consent screen for an owner's "Connect Slack", coming back to alerts. */
export function alertsSlackUrl(
  userId: string,
  pageId: string | null,
  now: number,
): string {
  return slackAuthorizeUrl(
    signSlackState({ purpose: "alerts", userId, pageId }, now),
  );
}

export interface SlackInstall {
  webhookUrl: string;
  /** "#status in Acme" */
  label: string;
  /**
   * The workspace and channel ids, "T123:C456". Slack hands out a new
   * webhook URL on every install, so the URL cannot say a channel is
   * already subscribed; this can.
   */
  channelKey: string | null;
}

/** Trades the code from Slack for the channel's webhook. Null when Slack says no. */
export async function exchangeSlackCode(
  code: string,
  fetchFn: typeof fetch = fetch,
): Promise<SlackInstall | null> {
  const slack = env.slack;
  if (!slack) return null;
  const res = await fetchFn(`${env.slackApiUrl}/api/oauth.v2.access`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: slack.clientId,
      client_secret: slack.clientSecret,
      code,
      redirect_uri: slackRedirectUri(),
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    error?: string;
    team?: { id?: string; name?: string };
    incoming_webhook?: { url?: string; channel?: string; channel_id?: string };
  } | null;
  const url = body?.incoming_webhook?.url;
  if (!body?.ok || !url || !url.startsWith(slackHooksPrefix())) {
    console.error(`[slack] code refused: ${body?.error ?? res.status}`);
    return null;
  }
  const channel = body.incoming_webhook?.channel ?? "a channel";
  const team = body.team?.name;
  const channelId = body.incoming_webhook?.channel_id;
  return {
    webhookUrl: url,
    label: (team ? `${channel} in ${team}` : channel).slice(0, 120),
    channelKey:
      body.team?.id && channelId ? `${body.team.id}:${channelId}` : null,
  };
}

export type SlackSubscribeResult = "added" | "already" | "full";

/**
 * Records the channel as a subscriber of the page, confirmed at once and
 * counted like an address would be.
 */
export async function addSlackSubscriber(
  db: Db,
  pageId: string,
  install: SlackInstall,
  monitorIds: string[],
  now: number,
): Promise<SlackSubscribeResult> {
  const page = db
    .select({ id: statusPage.id })
    .from(statusPage)
    .where(and(eq(statusPage.id, pageId), visiblePage))
    .get();
  if (!page) return "full";
  // The same channel added again keeps its one row and takes the new
  // webhook and the new ticks: the newest install is the one Slack shows.
  const existing = db
    .select({
      id: subscriber.id,
      email: subscriber.email,
      externalId: subscriber.externalId,
    })
    .from(subscriber)
    .where(and(eq(subscriber.pageId, pageId), eq(subscriber.kind, "slack")))
    .all()
    .find(
      (row) =>
        (install.channelKey !== null &&
          row.externalId === install.channelKey) ||
        row.email === install.webhookUrl,
    );
  if (existing) {
    db.update(subscriber)
      .set({
        email: seal(install.webhookUrl),
        label: install.label,
        externalId: install.channelKey,
        monitorIds: monitorIds.length > 0 ? JSON.stringify(monitorIds) : null,
        failures: 0,
      })
      .where(eq(subscriber.id, existing.id))
      .run();
    return "already";
  }
  const token = randomBytes(24).toString("base64url");
  const id = newId();
  db.insert(subscriber)
    .values({
      id,
      pageId,
      kind: "slack",
      email: seal(install.webhookUrl),
      label: install.label,
      externalId: install.channelKey,
      token,
      monitorIds: monitorIds.length > 0 ? JSON.stringify(monitorIds) : null,
      createdAt: new Date(now),
    })
    .run();
  // The same gate an address passes when its link is clicked: room on the
  // page.
  const outcome = confirmWithRoom(db, token, now);
  if (outcome.status === "confirmed") return "added";
  db.delete(subscriber).where(eq(subscriber.id, id)).run();
  return "full";
}

/** Slack's mrkdwn treats these three as markup wherever they appear. */
export function escapeSlack(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/** An incident update as a Slack message. */
export function slackSubscriberPayload(message: SubscriberMessage): {
  text: string;
} {
  return {
    text: [
      `*${escapeSlack(message.heading)}*`,
      ...message.paragraphs.map(escapeSlack),
      `<${message.url}|Status page>`,
    ].join("\n"),
  };
}

/** What the channel reads right after it was connected. */
export function slackWelcomePayload(
  page: { name: string; url: string },
  unsubscribeUrl: string,
): { text: string } {
  return {
    text: `Incident updates from <${page.url}|${escapeSlack(page.name)}> are posted here. <${unsubscribeUrl}|Stop them>.`,
  };
}

/**
 * Whether Slack's answer means the webhook is gone for good: the app was
 * removed, or the channel archived or deleted. Anything else may pass.
 */
export function slackWebhookGone(status: number): boolean {
  return status === 403 || status === 404 || status === 410;
}
