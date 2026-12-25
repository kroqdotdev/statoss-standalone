import { and, eq } from "drizzle-orm";
import type { Db } from "@/db";
import { statusPage, subscriber } from "@/db/schema";
import { visiblePage } from "./page-visibility";
import {
  channelKindOf,
  insertChannelSubscriber,
  type ChannelFacts,
} from "./channel-subscribe";
import { env } from "./env";
import { readState, signState } from "./oauth-state";
import { seal } from "./secrets";
import { confirmWithRoom } from "./subscriber-room";

/**
 * "Add to Discord" on a public page. The visitor goes to Discord, picks a
 * server and a channel, and comes back to /api/discord/callback with a
 * code that is traded for a webhook into that channel: Discord's
 * webhook.incoming scope, which can post there and read nothing. The
 * webhook is the subscriber, as a pasted one is, but confirmed from the
 * start, since picking the channel on Discord is the confirmation.
 */

export function discordSubscribeEnabled(): boolean {
  return env.discord !== undefined;
}

/** Where Discord sends the visitor back to. Registered on the Discord app. */
export function discordRedirectUri(): string {
  return `${env.appUrl.replace(/\/$/, "")}/api/discord/callback`;
}

interface DiscordState {
  pageId: string;
  /** Monitor ids the visitor ticked. Empty means the whole page. */
  monitorIds: string[];
  exp: number;
}

export function signDiscordState(
  input: Omit<DiscordState, "exp">,
  now: number,
): string {
  return signState("discord-subscribe", input, now);
}

export function readDiscordState(
  state: string,
  now: number,
): DiscordState | null {
  return readState<DiscordState>("discord-subscribe", state, now);
}

/** Discord's consent screen, asking for one channel's webhook and nothing else. */
export function discordAuthorizeUrl(state: string): string {
  const url = new URL(`${env.discordApiUrl}/oauth2/authorize`);
  url.searchParams.set("client_id", env.discord?.clientId ?? "");
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "webhook.incoming");
  url.searchParams.set("redirect_uri", discordRedirectUri());
  url.searchParams.set("state", state);
  return url.toString();
}

export interface DiscordInstall {
  webhookUrl: string;
  facts: ChannelFacts;
}

/** Trades the code from Discord for the channel's webhook. Null when Discord says no. */
export async function exchangeDiscordCode(
  code: string,
  fetchFn: typeof fetch = fetch,
): Promise<DiscordInstall | null> {
  const discord = env.discord;
  if (!discord) return null;
  const res = await fetchFn(`${env.discordApiUrl}/api/oauth2/token`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      authorization: `Basic ${Buffer.from(`${discord.clientId}:${discord.clientSecret}`).toString("base64")}`,
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: discordRedirectUri(),
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const body = (await res.json().catch(() => null)) as {
    error?: string;
    webhook?: { url?: string; guild_id?: string; channel_id?: string };
  } | null;
  const url = body?.webhook?.url;
  if (!res.ok || !url || channelKindOf(url) !== "discord") {
    console.error(`[discord] code refused: ${body?.error ?? res.status}`);
    return null;
  }
  const { guild_id: guild, channel_id: channel } = body.webhook ?? {};
  return {
    webhookUrl: url,
    // The webhook takes the app's name, and the scope reads no channel
    // names, so the list says what it can.
    facts: {
      label: "A Discord channel",
      key: guild && channel ? `${guild}:${channel}` : null,
    },
  };
}

export type DiscordSubscribeResult = "added" | "already" | "full";

/**
 * Records the channel as a subscriber of the page, confirmed at once and
 * counted like an address would be. The
 * same channel added again keeps its one row and takes the new webhook
 * and the new ticks.
 */
export async function addDiscordSubscriber(
  db: Db,
  pageId: string,
  install: DiscordInstall,
  monitorIds: string[],
  now: number,
): Promise<{ result: DiscordSubscribeResult; token: string | null }> {
  const page = db
    .select({ id: statusPage.id })
    .from(statusPage)
    .where(and(eq(statusPage.id, pageId), visiblePage))
    .get();
  if (!page) return { result: "full", token: null };
  const existing = db
    .select()
    .from(subscriber)
    .where(and(eq(subscriber.pageId, pageId), eq(subscriber.kind, "discord")))
    .all()
    .find(
      (row) =>
        (install.facts.key !== null && row.externalId === install.facts.key) ||
        row.email === install.webhookUrl,
    );
  if (existing?.confirmedAt != null) {
    db.update(subscriber)
      .set({
        email: seal(install.webhookUrl),
        monitorIds: monitorIds.length > 0 ? JSON.stringify(monitorIds) : null,
        failures: 0,
      })
      .where(eq(subscriber.id, existing.id))
      .run();
    return { result: "already", token: existing.token };
  }
  // A paste still waiting for its link gives way: this is the channel's
  // own yes.
  if (existing)
    db.delete(subscriber).where(eq(subscriber.id, existing.id)).run();
  const row = insertChannelSubscriber(db, {
    pageId,
    kind: "discord",
    url: install.webhookUrl,
    facts: install.facts,
    monitorIds,
    now,
  });
  // The same gate an address passes when its link is clicked: room on the
  // page.
  const outcome = confirmWithRoom(db, row.token, now);
  if (outcome.status === "confirmed")
    return { result: "added", token: row.token };
  db.delete(subscriber).where(eq(subscriber.id, row.id)).run();
  return { result: "full", token: null };
}
