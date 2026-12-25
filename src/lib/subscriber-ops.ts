import { serverLimits } from "./server-limits";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db";
import { monitor, statusPage, subscriber, type StatusPage } from "@/db/schema";
import {
  addOwnerChannel,
  CHANNEL_NAMES,
  channelKindOf,
  type ChannelKind,
} from "./channel-subscribe";
import { mayMail } from "./mail-guard";
import { refused, type Refused } from "./op-result";
import { pageUrl } from "./pages";
import {
  addSubscriber,
  addWebhookSubscriber,
  confirmedSubscriberCount,
  sendConfirmation,
  subscriberByUrl,
} from "./subscribers";
import { liveMonitor } from "./monitor-live";

/**
 * Subscribers of a page, as the dashboard and the API change them: the
 * owner's webhooks and channels, removing one, and starting an address's
 * double opt-in, which the public subscribe form shares. The caller adds
 * its own authorisation, audit entry and answer.
 */

/**
 * How the audit log names a subscriber: the address, the channel, or a
 * webhook's host (its URL is a secret).
 */
export function subscriberLabel(row: {
  kind: string;
  email: string;
  label: string | null;
}): string {
  if (row.kind === "email") return row.email;
  if (row.kind !== "webhook") return row.label ?? row.kind;
  try {
    return new URL(row.email).host;
  } catch {
    return "webhook";
  }
}

/** A subscriber of one of the team's pages, with the page's name, or undefined. */
export function ownedSubscriber(db: Db, teamId: string, id: string) {
  return db
    .select({
      id: subscriber.id,
      pageId: subscriber.pageId,
      kind: subscriber.kind,
      email: subscriber.email,
      label: subscriber.label,
      pageName: statusPage.name,
    })
    .from(subscriber)
    .innerJoin(statusPage, eq(statusPage.id, subscriber.pageId))
    .where(and(eq(subscriber.id, id), eq(statusPage.userId, teamId)))
    .get();
}

/** Removes one subscriber from a page of the team's; the row it was, or undefined. */
export function removeOwnedSubscriber(db: Db, teamId: string, id: string) {
  const row = ownedSubscriber(db, teamId, id);
  if (row) db.delete(subscriber).where(eq(subscriber.id, row.id)).run();
  return row;
}

const urlSchema = z
  .string()
  .trim()
  .pipe(z.url("Enter a full URL."))
  .refine((u) => /^https:\/\//i.test(u), "The URL has to use https.");

export type OwnerSubscriber =
  | { kind: "channel"; channel: ChannelKind; id: string; label: string }
  | { kind: "webhook"; id: string; host: string; secret: string };

/**
 * Adds a webhook that receives every incident update as signed JSON, or a
 * Discord or Teams channel when the URL is one of theirs. Only the team
 * can add a webhook, so the form on the public page cannot be turned into
 * a way of making us POST to strangers. `ticked` names the monitors the
 * subscriber follows (others are dropped); none is the whole page.
 */
export async function addOwnerSubscriber(
  db: Db,
  team: { id: string },
  page: StatusPage,
  rawUrl: unknown,
  ticked: string[],
  now: number,
): Promise<Refused | OwnerSubscriber> {
  const limits = serverLimits();
  const parsed = urlSchema.safeParse(rawUrl);
  if (!parsed.success)
    return refused(
      "bad_request",
      parsed.error.issues[0]?.message ?? "Enter a URL.",
    );
  const wanted = new Set(ticked);
  const monitorIds = db
    .select({ id: monitor.id })
    .from(monitor)
    .where(and(eq(monitor.pageId, page.id), liveMonitor))
    .all()
    .map((m) => m.id)
    .filter((id) => wanted.has(id));
  const kind = channelKindOf(parsed.data);
  const cap = limits.subscribersPerPage;
  if (kind) {
    // A channel's members are not a private page's viewers.
    if (page.isPrivate)
      return refused(
        "bad_request",
        "A private page's updates go to its viewers by email and to webhooks.",
      );
    const added = await addOwnerChannel(db, {
      page: { id: page.id, name: page.name, url: pageUrl(page) },
      kind,
      url: parsed.data,
      monitorIds,
      now,
      cap,
      confirmed: confirmedSubscriberCount(db, page.id),
    });
    if ("error" in added)
      return refused(
        added.error === "That channel is already on the list."
          ? "conflict"
          : added.error.startsWith("The list is full")
            ? "limit_reached"
            : "bad_request",
        added.error,
      );
    return { kind: "channel", channel: kind, id: added.id, label: added.label };
  }
  if (subscriberByUrl(db, page.id, "webhook", parsed.data))
    return refused("conflict", "That URL is already on the list.");
  const row = addWebhookSubscriber(
    db,
    page.id,
    parsed.data,
    monitorIds,
    now,
    cap,
  );
  if (!row)
    return refused(
      "limit_reached",
      `The list is full at ${cap.toLocaleString("en-US")}. The server's admin can raise the limit.`,
    );
  return {
    kind: "webhook",
    id: row.id,
    host: new URL(parsed.data).host,
    secret: row.secret ?? "",
  };
}

/** What the dashboard says after an owner added a channel. */
export function channelAddedMessage(channel: ChannelKind): string {
  return `${CHANNEL_NAMES[channel]} channel added. A message there says so.`;
}

export type Subscription =
  | { status: "full" }
  | { status: "already" }
  | {
      status: "confirm";
      /** The mail guard holds this address's confirmation back for now. */
      held: boolean;
      /** Mails the confirmation link. */
      send: () => Promise<void>;
    };

/**
 * Starts an address's double opt-in on a page: records it unconfirmed and
 * says whether its confirmation mail may go. The public subscribe form and
 * the API both use it; an address is never confirmed here, only by its
 * link. `chosenNames` are the monitors it asked for, for the mail.
 */
export function startSubscription(
  db: Db,
  page: Pick<StatusPage, "id" | "name" | "slug" | "customDomain">,
  email: string,
  monitorIds: string[],
  chosenNames: string[],
  now: number,
): Subscription {
  const result = addSubscriber(
    db,
    page.id,
    email,
    now,
    monitorIds,
    serverLimits().subscribersPerPage,
  );
  if (result.status !== "confirm") return { status: result.status };
  // An address that has had its few confirmations for now gets none, and
  // the same answer, so the form cannot be used to flood someone's inbox.
  const held = !mayMail("subscription", email, now);
  const target = { id: page.id, name: page.name, url: pageUrl(page) };
  return {
    status: "confirm",
    held,
    send: () => sendConfirmation(target, email, result.token, chosenNames),
  };
}
