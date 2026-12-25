import { createHash, randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Db } from "@/db";
import { subscriber, type Subscriber } from "@/db/schema";
import type { SubscriberMessage } from "./emails/subscriber";
import { env } from "./env";
import { newId } from "./ids";
import { isTeamsWebhook, teamsMessage } from "./ms-teams";
import { seal } from "./secrets";
import { escapeSlack } from "./slack-subscribe";

/*
 * Discord and Microsoft Teams channels as subscribers. Discord gives a
 * channel a webhook (Edit Channel, Integrations, Webhooks); Teams posts to
 * a channel from a workflow ("Post to a channel when a webhook request is
 * received"). Either URL is the subscriber, sealed where an address would
 * be. Pasted on the public page, the channel gets a message with the link
 * to confirm, as an address gets an email; added by the owner, it is
 * confirmed at once. A deleted webhook or workflow ends it: the first post
 * answered with "gone" drops the row.
 */

export type ChannelKind = "discord" | "teams";

export const CHANNEL_NAMES: Record<ChannelKind, string> = {
  discord: "Discord",
  teams: "Teams",
};

/** Discord's own hosts, and the stand-in the journeys point at. */
function isDiscordWebhook(url: URL): boolean {
  const official =
    url.protocol === "https:" &&
    /^((ptb|canary)\.)?discord(app)?\.com$/i.test(url.hostname);
  const standIn =
    env.discordApiUrl !== "https://discord.com" &&
    url.href.startsWith(`${env.discordApiUrl}/api/webhooks/`);
  return (
    (official || standIn) &&
    /^\/api(\/v\d+)?\/webhooks\/\d+\/[\w-]+\/?$/.test(url.pathname)
  );
}

/** Which channel a pasted URL posts to, or null for any other URL. */
export function channelKindOf(raw: string): ChannelKind | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  if (isDiscordWebhook(url)) return "discord";
  if (isTeamsWebhook(url)) return "teams";
  return null;
}

/**
 * Discord's markdown: bold, strike, code, spoilers and masked links are
 * escaped anywhere, headings, quotes and lists at the start of a line.
 * Underscores are left, since addresses in the text carry them.
 */
function escapeDiscord(text: string): string {
  return text.replace(/([\\*~`|[\]])/g, "\\$1").replace(/^([#>-])/gm, "\\$1");
}

/** A message's text in a Discord embed: its paragraphs, then the links. */
function discordMessage(
  title: string,
  paragraphs: string[],
  url: string,
  links: Array<[string, string]>,
): Record<string, unknown> {
  const text = [
    ...paragraphs.map(escapeDiscord),
    links.map(([label, href]) => `[${label}](${href})`).join(" · "),
  ]
    .filter((p) => p.length > 0)
    .join("\n\n");
  return {
    // Nobody is pinged, whatever the text says.
    allowed_mentions: { parse: [] },
    embeds: [
      {
        title: title.slice(0, 256),
        url,
        description: text.slice(0, 4096),
      },
    ],
  };
}

function build(
  kind: ChannelKind,
  title: string,
  paragraphs: string[],
  url: string,
  links: Array<[string, string]>,
): Record<string, unknown> {
  return kind === "discord"
    ? discordMessage(title, paragraphs, url, links)
    : teamsMessage(title, paragraphs, links);
}

/** An incident update, as the channel shows it. */
export function channelUpdatePayload(
  kind: ChannelKind,
  message: SubscriberMessage,
  unsubscribeUrl: string,
  manageUrl?: string,
): Record<string, unknown> {
  return build(kind, message.heading, message.paragraphs, message.url, [
    ["Status page", message.url],
    ...(manageUrl
      ? ([["Change what you get", manageUrl]] as Array<[string, string]>)
      : []),
    ["Stop these updates", unsubscribeUrl],
  ]);
}

/** What a channel pasted on the public page gets: the link to confirm. */
export function channelConfirmPayload(
  kind: ChannelKind,
  page: { name: string; url: string },
  confirmUrl: string,
): Record<string, unknown> {
  return build(
    kind,
    `Get updates from ${page.name} here?`,
    [
      `Someone asked for ${page.name}'s incidents and planned maintenance in this channel. Nothing more is posted until the link is opened.`,
    ],
    page.url,
    [["Confirm", confirmUrl]],
  );
}

/** What a channel reads once it is on the list. */
export function channelWelcomePayload(
  kind: ChannelKind,
  page: { name: string; url: string },
  unsubscribeUrl: string,
): Record<string, unknown> {
  return build(
    kind,
    `Updates from ${page.name}`,
    [`Incidents and planned maintenance on ${page.name} are posted here.`],
    page.url,
    [
      ["Status page", page.url],
      ["Stop these updates", unsubscribeUrl],
    ],
  );
}

/**
 * Whether the answer means the webhook or workflow is gone for good:
 * deleted, or its token no longer valid. Anything else may pass.
 */
export function channelGone(kind: ChannelKind, status: number): boolean {
  return kind === "discord"
    ? status === 401 || status === 404
    : status === 404 || status === 410;
}

export type ChannelPost =
  { ok: true } | { ok: false; error: Error; gone: boolean };

/** Posts one message to a channel. Never throws. */
export async function postToChannel(
  kind: ChannelKind,
  url: string,
  payload: Record<string, unknown>,
  fetchFn: typeof fetch = fetch,
): Promise<ChannelPost> {
  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
      redirect: "manual",
    });
    void res.body?.cancel().catch(() => {});
    if (res.ok) return { ok: true };
    return {
      ok: false,
      error: new Error(`answered ${res.status}`),
      gone: channelGone(kind, res.status),
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err : new Error(String(err)),
      gone: false,
    };
  }
}

/** What a channel's URL says about it before anything is posted. */
export interface ChannelFacts {
  /** What the list shows instead of the URL. */
  label: string;
  /** Says a channel is already on the list under another URL. */
  key: string | null;
}

/**
 * Asks Discord which webhook a URL is: its name, and the server and
 * channel it posts to. Null when Discord does not know it. Teams says
 * nothing about a workflow, so it gets a plain name.
 */
export async function channelFacts(
  kind: ChannelKind,
  url: string,
  fetchFn: typeof fetch = fetch,
): Promise<ChannelFacts | null> {
  if (kind === "teams") {
    // The same workflow pasted with other junk in its query is the same
    // channel. The key takes the signature too, so only someone holding
    // the whole address can match a row, and is a hash, since the
    // signature is the channel's secret.
    const parsed = new URL(url);
    const signatures = [...parsed.searchParams]
      .filter(([name]) => name.toLowerCase() === "sig")
      .map(([, value]) => value)
      .sort();
    return {
      label: "A Teams channel",
      key: `teams:${createHash("sha256")
        .update(workflowAddress(parsed))
        .update(`?sig=${signatures.join("&")}`)
        .digest("base64url")}`,
    };
  }
  try {
    const res = await fetchFn(url, {
      signal: AbortSignal.timeout(10_000),
      redirect: "manual",
    });
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      return null;
    }
    const body = (await res.json()) as {
      name?: string;
      guild_id?: string;
      channel_id?: string;
    };
    return {
      label: (body.name
        ? `${body.name} on Discord`
        : "A Discord channel"
      ).slice(0, 120),
      key:
        body.guild_id && body.channel_id
          ? `${body.guild_id}:${body.channel_id}`
          : null,
    };
  } catch {
    return null;
  }
}

/**
 * What the limit on confirmation messages counts a channel by: Discord's
 * server and channel, or a Teams workflow's address without its query, so
 * a changed query is no way round it. It is only charged for a message the
 * channel took, so nobody without the whole address can use it up.
 */
export function channelLimitKey(
  kind: ChannelKind,
  url: string,
  facts: ChannelFacts,
): string {
  if (kind === "discord") return `discord:${facts.key ?? url}`;
  return `teams:${workflowAddress(new URL(url))}`;
}

/**
 * A workflow's host and path in one spelling, whatever way they were
 * typed: escapes opened, repeated and trailing slashes dropped, lower case.
 * As near as we can tell to how Microsoft reads them, not a promise: the
 * limit this keys is a courtesy to the channel, since whoever holds the
 * address can post there without us.
 */
function workflowAddress(url: URL): string {
  let path = url.pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    // Left as typed.
  }
  return `${url.hostname}${path.replace(/\/+/g, "/").replace(/\/$/, "")}`.toLowerCase();
}

/** The page's Discord or Teams subscriber for a channel, by URL or by its key. */
export function channelSubscriber(
  db: Db,
  pageId: string,
  kind: ChannelKind,
  url: string,
  key: string | null,
): Subscriber | undefined {
  return db
    .select()
    .from(subscriber)
    .where(and(eq(subscriber.pageId, pageId), eq(subscriber.kind, kind)))
    .all()
    .find(
      (row) => row.email === url || (key !== null && row.externalId === key),
    );
}

/** Takes a channel off the list: one whose confirmation did not get through. */
export function dropChannelSubscriber(db: Db, id: string): void {
  db.delete(subscriber).where(eq(subscriber.id, id)).run();
}

/**
 * Records a channel on a page. Unconfirmed unless `confirmedAt` is given:
 * the visitor's paste waits for the link posted in the channel. Returns
 * the new row's id and token.
 */
export function insertChannelSubscriber(
  db: Db,
  input: {
    pageId: string;
    kind: ChannelKind;
    url: string;
    facts: ChannelFacts;
    monitorIds: string[];
    now: number;
    confirmedAt?: number | null;
  },
): { id: string; token: string } {
  const id = newId();
  const token = randomBytes(24).toString("base64url");
  db.insert(subscriber)
    .values({
      id,
      pageId: input.pageId,
      kind: input.kind,
      email: seal(input.url),
      label: input.facts.label,
      externalId: input.facts.key,
      token,
      monitorIds:
        input.monitorIds.length > 0 ? JSON.stringify(input.monitorIds) : null,
      confirmedAt: input.confirmedAt ?? null,
      createdAt: new Date(input.now),
    })
    .run();
  return { id, token };
}

/**
 * A channel the owner adds from the dashboard: confirmed at once, and told
 * so in the channel, which also shows the URL works. Nothing is kept when
 * the channel does not take the message.
 */
export async function addOwnerChannel(
  db: Db,
  input: {
    page: { id: string; name: string; url: string };
    kind: ChannelKind;
    url: string;
    monitorIds: string[];
    now: number;
    /** Confirmed subscribers the page may hold; overage lifts it. */
    cap: number;
    confirmed: number;
  },
  fetchFn: typeof fetch = fetch,
): Promise<{ ok: true; id: string; label: string } | { error: string }> {
  const name = CHANNEL_NAMES[input.kind];
  const facts = await channelFacts(input.kind, input.url, fetchFn);
  if (!facts) return { error: `${name} does not know that webhook.` };
  const existing = channelSubscriber(
    db,
    input.page.id,
    input.kind,
    input.url,
    facts.key,
  );
  if (existing?.confirmedAt != null)
    return { error: "That channel is already on the list." };
  if (input.confirmed >= input.cap)
    return {
      error: `The list is full at ${input.cap.toLocaleString("en-US")}. Add a block or turn overage on.`,
    };
  // A visitor's paste still waiting for its link gives way to the owner's.
  if (existing) dropChannelSubscriber(db, existing.id);
  const row = insertChannelSubscriber(db, {
    pageId: input.page.id,
    kind: input.kind,
    url: input.url,
    facts,
    monitorIds: input.monitorIds,
    now: input.now,
    confirmedAt: input.now,
  });
  const posted = await postToChannel(
    input.kind,
    input.url,
    channelWelcomePayload(input.kind, input.page, unsubscribeLink(row.token)),
    fetchFn,
  );
  if (!posted.ok) {
    dropChannelSubscriber(db, row.id);
    return {
      error: `${name} did not take the message (${posted.error.message}). Check the URL.`,
    };
  }
  return { ok: true, id: row.id, label: facts.label };
}

/** The unsubscribe link a channel's messages carry, on the app's own host. */
function unsubscribeLink(token: string): string {
  return `${env.appUrl.replace(/\/$/, "")}/unsubscribe?token=${token}`;
}

/**
 * A line to a channel about its own subscription: what it gets was changed,
 * or it gets nothing more. Anyone in the channel holds the links in its
 * messages, so a change made through them is said where everyone sees it.
 * Slack's channels too. Never throws; a channel already gone says nothing.
 */
export async function tellChannel(
  row: { kind: string; email: string },
  page: { name: string; url: string },
  line: string,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const title = `Updates from ${page.name}`;
  if (row.kind === "discord" || row.kind === "teams") {
    await postToChannel(
      row.kind,
      row.email,
      build(row.kind, title, [line], page.url, [["Status page", page.url]]),
      fetchFn,
    );
    return;
  }
  if (row.kind !== "slack") return;
  await fetchFn(row.email, {
    method: "POST",
    headers: { "content-type": "application/json" },
    // The page's name is the owner's: as text, never a mention or a link.
    body: JSON.stringify({ text: `*${escapeSlack(title)}*\n${line}` }),
    signal: AbortSignal.timeout(10_000),
    redirect: "manual",
  })
    .then((res) => void res.body?.cancel().catch(() => {}))
    .catch(() => {});
}
