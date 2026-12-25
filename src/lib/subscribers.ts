import { createHmac, randomBytes } from "node:crypto";
import { and, asc, count, eq, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { getDrizzle, type Db } from "@/db";
import { monitor, statusPage, subscriber, type Subscriber } from "@/db/schema";
import {
  confirmSubscriptionMessage,
  renderSubscriberMail,
  type SubscriberBrand,
  type SubscriberMessage,
} from "./emails/subscriber";
import { env } from "./env";
import { newId } from "./ids";
import { fetchPublic } from "./public-fetch";
import { seal } from "./secrets";
import { recordDelivery, refusedForGood, targetOf } from "./deliveries";
import { pageFrom, sendSubscriberMail, type SendMail } from "./mail";
import { mailLogoStamp } from "./page-assets";
import { mayView } from "./page-viewers";
import { recordAlert } from "./metrics";
import {
  CHANNEL_NAMES,
  channelUpdatePayload,
  postToChannel,
} from "./channel-subscribe";
import { slackSubscriberPayload, slackWebhookGone } from "./slack-subscribe";
import { follows, type Follower } from "./subscriber-reach";
import { liveMonitor } from "./monitor-live";

/** How many addresses one page can collect. */
/** Confirmed subscribers one page holds. */
export const MAX_SUBSCRIBERS = 1000;
/** A confirmation is not resent within this long of the last one. */
export const RESEND_AFTER_MS = 10 * 60_000;
/** Refused sends in a row before the address is dropped. */
const DROP_AFTER_FAILURES = 3;

export { refusedForGood } from "./deliveries";

/** An address that never confirms is forgotten after this long. */
const UNCONFIRMED_TTL_MS = 7 * 24 * 60 * 60_000;

export type SubscribeResult =
  | { status: "confirm"; token: string }
  | { status: "already" }
  | { status: "full" };

/**
 * Records an address on a page. A new or unconfirmed address gets a
 * confirmation email; one already confirmed is left alone (and told so
 * only in general terms, so the form cannot be used to test addresses).
 */
export function addSubscriber(
  db: Db,
  pageId: string,
  email: string,
  now: number,
  /** Monitor ids the visitor ticked. Empty means the whole page. */
  monitorIds: string[] = [],
  /** The most confirmed subscribers the page takes. */
  cap = MAX_SUBSCRIBERS,
): SubscribeResult {
  const normalized = email.trim().toLowerCase();
  const wanted = monitorIds.length > 0 ? JSON.stringify(monitorIds) : null;
  const existing = db
    .select()
    .from(subscriber)
    .where(and(eq(subscriber.pageId, pageId), eq(subscriber.email, normalized)))
    .get();
  if (existing) {
    if (existing.confirmedAt !== null) return { status: "already" };
    if (now - existing.createdAt.getTime() < RESEND_AFTER_MS)
      return { status: "already" };
    db.update(subscriber)
      .set({ createdAt: new Date(now), monitorIds: wanted })
      .where(eq(subscriber.id, existing.id))
      .run();
    return { status: "confirm", token: existing.token };
  }
  // Only confirmed addresses count, so junk sign-ups cannot fill a page.
  if (confirmedSubscriberCount(db, pageId) >= cap) return { status: "full" };
  const token = randomBytes(24).toString("base64url");
  db.insert(subscriber)
    .values({
      id: newId(),
      pageId,
      email: normalized,
      token,
      monitorIds: wanted,
      createdAt: new Date(now),
    })
    .run();
  return { status: "confirm", token };
}

/**
 * A webhook subscriber, added by the owner: confirmed at once, with a
 * secret that signs every POST. Returns the row, or null when the page is
 * full or the URL is already there.
 */
export function addWebhookSubscriber(
  db: Db,
  pageId: string,
  url: string,
  monitorIds: string[],
  now: number,
  cap: number = MAX_SUBSCRIBERS,
): Subscriber | null {
  if (subscriberByUrl(db, pageId, "webhook", url)) return null;
  if (confirmedSubscriberCount(db, pageId) >= cap) return null;
  const row = {
    id: newId(),
    pageId,
    kind: "webhook" as const,
    email: seal(url),
    token: randomBytes(24).toString("base64url"),
    secret: randomBytes(24).toString("base64url"),
    monitorIds: monitorIds.length > 0 ? JSON.stringify(monitorIds) : null,
    confirmedAt: now,
    createdAt: new Date(now),
  };
  db.insert(subscriber).values(row).run();
  return (
    db.select().from(subscriber).where(eq(subscriber.id, row.id)).get() ?? null
  );
}

/**
 * The page's webhook or Slack subscriber posting to `url`. The URLs are
 * sealed, so they are compared once read.
 */
export function subscriberByUrl(
  db: Db,
  pageId: string,
  kind: "webhook" | "slack",
  url: string,
): Subscriber | undefined {
  return db
    .select()
    .from(subscriber)
    .where(and(eq(subscriber.pageId, pageId), eq(subscriber.kind, kind)))
    .all()
    .find((row) => row.email === url);
}

/** The monitor ids a subscriber asked for, or null for the whole page. */
export function subscriberMonitorIds(row: {
  monitorIds: string | null;
}): string[] | null {
  if (!row.monitorIds) return null;
  try {
    const parsed: unknown = JSON.parse(row.monitorIds);
    return Array.isArray(parsed)
      ? parsed.filter((v): v is string => typeof v === "string")
      : null;
  } catch {
    return null;
  }
}

/**
 * Whether a subscriber wants to hear about an incident. One who picked
 * monitors hears about incidents naming any of them, and about
 * incidents on the whole page.
 */
export function wantsIncident(
  row: { monitorIds: string | null },
  incidentMonitorIds: string[] | undefined,
): boolean {
  return follows(subscriberMonitorIds(row), incidentMonitorIds);
}

/** What a webhook subscriber receives: the message, flat. */
export function subscriberWebhookPayload(
  page: { id: string; name: string; url: string },
  message: SubscriberMessage,
  now: number,
): Record<string, unknown> {
  return {
    event: "incident-update",
    page: page.name,
    pageUrl: page.url,
    subject: message.subject,
    heading: message.heading,
    paragraphs: message.paragraphs,
    url: message.url,
    at: now,
  };
}

/** "sha256=<hex>" over the raw body, the same scheme as the alert webhook. */
export function signSubscriberWebhook(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

/** Marks the address confirmed. Returns the page id, or null for a bad token. */
export function confirmSubscriber(
  db: Db,
  token: string,
  now: number,
): string | null {
  const row = db
    .select()
    .from(subscriber)
    .where(eq(subscriber.token, token))
    .get();
  if (!row) return null;
  if (row.confirmedAt === null)
    db.update(subscriber)
      .set({ confirmedAt: now })
      .where(eq(subscriber.id, row.id))
      .run();
  return row.pageId;
}

/** What an unsubscribe link points at: the page and the address, or null. */
export function subscriberByToken(
  db: Db,
  token: string,
): {
  pageId: string;
  pageName: string;
  email: string;
  kind: Subscriber["kind"];
  label: string | null;
  confirmedAt: number | null;
} | null {
  if (!token) return null;
  const row = db
    .select({
      pageId: subscriber.pageId,
      email: subscriber.email,
      kind: subscriber.kind,
      label: subscriber.label,
      confirmedAt: subscriber.confirmedAt,
      pageName: statusPage.name,
    })
    .from(subscriber)
    .innerJoin(statusPage, eq(subscriber.pageId, statusPage.id))
    .where(eq(subscriber.token, token))
    .get();
  return row ?? null;
}

/** Deletes the address. Returns the page id, or null for a bad token. */
export function removeSubscriber(db: Db, token: string): string | null {
  const row = db
    .select()
    .from(subscriber)
    .where(eq(subscriber.token, token))
    .get();
  if (!row) return null;
  db.delete(subscriber).where(eq(subscriber.id, row.id)).run();
  return row.pageId;
}

/** Drops addresses that were never confirmed within a week. Returns how many. */
export function pruneUnconfirmedSubscribers(db: Db, now: number): number {
  return db
    .delete(subscriber)
    .where(
      and(
        isNull(subscriber.confirmedAt),
        lt(subscriber.createdAt, new Date(now - UNCONFIRMED_TTL_MS)),
      ),
    )
    .run().changes;
}

/** The page's confirmed subscribers, for saying who a post will reach. */
export function confirmedFollowers(db: Db, pageId: string): Follower[] {
  return db
    .select({ kind: subscriber.kind, monitorIds: subscriber.monitorIds })
    .from(subscriber)
    .where(
      and(eq(subscriber.pageId, pageId), isNotNull(subscriber.confirmedAt)),
    )
    .all()
    .map((row) => ({ kind: row.kind, monitorIds: subscriberMonitorIds(row) }));
}

export function confirmedSubscriberCount(db: Db, pageId: string): number {
  return (
    db
      .select({ n: count() })
      .from(subscriber)
      .where(
        and(eq(subscriber.pageId, pageId), isNotNull(subscriber.confirmedAt)),
      )
      .get()?.n ?? 0
  );
}

/**
 * The links a page's mails carry. `base` is the page's public URL. The
 * confirm link sits under the page; the unsubscribe and manage links sit
 * on the app's own host, so they outlive a change of address or a lost
 * custom domain.
 */
export function subscriberLinks(base: string, token: string) {
  const root = base.replace(/\/$/, "");
  const app = env.appUrl.replace(/\/$/, "");
  return {
    confirm: `${root}/confirm?token=${token}`,
    unsubscribe: `${app}/unsubscribe?token=${token}`,
    manage: `${app}/subscription?token=${token}`,
  };
}

/**
 * The page's name and logo for the top of its subscribers' mail. The logo
 * only when it is an image every mail client shows.
 */
export function subscriberBrand(
  page: { id?: string; name: string; url: string },
  db?: Db,
): SubscriberBrand {
  const stamp = page.id ? mailLogoStamp(page.id, db) : null;
  return {
    name: page.name,
    logoUrl:
      stamp === null ? null : `${page.url.replace(/\/$/, "")}/logo?v=${stamp}`,
  };
}

export async function sendConfirmation(
  page: { id?: string; name: string; url: string },
  email: string,
  token: string,
  chosen: string[] = [],
  send: SendMail = sendSubscriberMail,
): Promise<void> {
  const { confirm } = subscriberLinks(page.url, token);
  await send({
    from: pageFrom(page.name),
    to: email,
    ...confirmSubscriptionMessage(page, confirm, chosen, subscriberBrand(page)),
  });
}

export interface NotifyOptions {
  /** The monitors the incident names; subscribers who chose others are skipped. */
  monitorIds?: string[];
  send?: SendMail;
  fetch?: typeof fetch;
  db?: Db;
  now?: number;
}

/**
 * Sends one message to every confirmed subscriber of a page who wants it:
 * one mail per address with its own unsubscribe link, one signed POST per
 * webhook. Refused sends count against the subscriber; three in a row and
 * it is dropped. Never throws.
 */
export async function mailSubscribers(
  page: { id: string; name: string; url: string },
  message: SubscriberMessage,
  opts: NotifyOptions = {},
): Promise<number> {
  const db = opts.db ?? getDrizzle();
  const rows = db
    .select()
    .from(subscriber)
    .where(
      and(eq(subscriber.pageId, page.id), isNotNull(subscriber.confirmedAt)),
    )
    .all()
    .filter((row) => wantsIncident(row, opts.monitorIds))
    .filter(reachesViewers(db, page.id));
  let sent = 0;
  for (const row of rows) {
    const outcome = await sendToSubscriber(row, page, message, opts);
    if (outcome.ok) sent++;
  }
  if (rows.length > 0)
    console.log(
      `[subscribers] "${message.subject}" sent to ${sent} of ${rows.length}`,
    );
  return sent;
}

/**
 * On a private page, who may still get its updates: addresses the page
 * allows, and the owner's own webhooks. A Slack channel added from the
 * page before it went private is left out, since its members are not the
 * page's viewers. On any other page, everyone.
 */
export function reachesViewers(
  db: Db,
  pageId: string,
): (row: Subscriber) => boolean {
  const page = db
    .select({
      id: statusPage.id,
      userId: statusPage.userId,
      isPrivate: statusPage.isPrivate,
      viewerDomains: statusPage.viewerDomains,
    })
    .from(statusPage)
    .where(eq(statusPage.id, pageId))
    .get();
  if (!page?.isPrivate) return () => true;
  return (row) =>
    row.kind === "webhook" ||
    (row.kind === "email" && mayView(db, page, row.email));
}

/** The record's name for a subscriber; a channel's webhook URL is a secret. */
export function subscriberTarget(row: Subscriber): string {
  switch (row.kind) {
    case "email":
      return row.email;
    case "webhook":
      return targetOf(row.email);
    case "slack":
      return row.label ?? "Slack";
    case "discord":
    case "teams":
      return row.label ?? CHANNEL_NAMES[row.kind];
  }
}

/**
 * One message to one subscriber, recorded in the delivery record. A
 * refused send counts against the subscriber; three in a row and it is
 * dropped. A send that did not get through is queued for another try.
 * Never throws; the outcome says what happened.
 */
export async function sendToSubscriber(
  row: Subscriber,
  page: { id: string; name: string; url: string },
  message: SubscriberMessage,
  opts: NotifyOptions = {},
  /** A retry settles its own row instead of adding one. */
  record: boolean = true,
): Promise<
  | { ok: true; messageId?: string | null }
  | { ok: false; error: unknown; gone?: boolean }
> {
  const send = opts.send ?? sendSubscriberMail;
  const fetchFn = opts.fetch ?? fetch;
  const db = opts.db ?? getDrizzle();
  const now = opts.now ?? Date.now();
  const { unsubscribe, manage } = subscriberLinks(page.url, row.token);
  const name = subscriberTarget(row);
  let outcome:
    | { ok: true; messageId?: string | null }
    | { ok: false; error: unknown; gone?: boolean };
  try {
    if (row.kind === "slack") {
      const res = await fetchFn(row.email, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(slackSubscriberPayload(message)),
        signal: AbortSignal.timeout(10_000),
        redirect: "manual",
      });
      void res.body?.cancel().catch(() => {});
      if (slackWebhookGone(res.status)) {
        // The app was removed from the channel: that is the unsubscribe.
        db.delete(subscriber).where(eq(subscriber.id, row.id)).run();
        console.log(`[subscribers] ${name} is gone from Slack, dropped`);
        recordAlert("slack", false);
        outcome = {
          ok: false,
          error: new Error(`answered ${res.status}`),
          gone: true,
        };
      } else {
        if (!res.ok) throw new Error(`answered ${res.status}`);
        recordAlert("slack", true);
        outcome = { ok: true };
      }
    } else if (row.kind === "discord" || row.kind === "teams") {
      const posted = await postToChannel(
        row.kind,
        row.email,
        channelUpdatePayload(row.kind, message, unsubscribe, manage),
        fetchFn,
      );
      if (!posted.ok && posted.gone) {
        // The webhook or workflow was deleted: that is the unsubscribe.
        db.delete(subscriber).where(eq(subscriber.id, row.id)).run();
        console.log(`[subscribers] ${name} is gone from ${row.kind}, dropped`);
        recordAlert(row.kind, false);
        outcome = { ok: false, error: posted.error, gone: true };
      } else {
        if (!posted.ok) throw posted.error;
        recordAlert(row.kind, true);
        outcome = { ok: true };
      }
    } else if (row.kind === "webhook") {
      const body = JSON.stringify(subscriberWebhookPayload(page, message, now));
      // Our own fetch goes to the address the guard resolved; a test's
      // stand-in is called as it is.
      const res = await (fetchFn === fetch ? fetchPublic : fetchFn)(row.email, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-statoss-event": "incident-update",
          "x-statoss-signature": signSubscriberWebhook(row.secret ?? "", body),
        },
        body,
        signal: AbortSignal.timeout(10_000),
        redirect: "manual",
      });
      void res.body?.cancel().catch(() => {});
      if (!res.ok) throw new Error(`answered ${res.status}`);
      recordAlert("webhook", true);
      outcome = { ok: true };
    } else {
      const id = await send({
        from: pageFrom(page.name),
        to: row.email,
        listUnsubscribe: unsubscribe,
        ...renderSubscriberMail(
          message,
          unsubscribe,
          page,
          subscriberBrand(page, db),
          manage,
        ),
      });
      outcome = { ok: true, messageId: typeof id === "string" ? id : null };
    }
  } catch (err) {
    console.error(`[subscribers] send to ${name} failed`, err);
    if (row.kind !== "email") recordAlert(row.kind, false);
    outcome = { ok: false, error: err };
  }
  const gone = !outcome.ok && outcome.gone === true;
  if (record && !gone)
    recordDelivery(
      db,
      {
        pageId: page.id,
        kind: "subscriber",
        channel: row.kind,
        target: name,
        subscriberId: row.id,
        event: "incident-update",
        subject: message.subject,
        payload: { page, message },
      },
      outcome,
      now,
    );
  if (outcome.ok) {
    if (row.failures > 0)
      db.update(subscriber)
        .set({ failures: 0 })
        .where(eq(subscriber.id, row.id))
        .run();
    return outcome;
  }
  // A timeout or an outage on our side says nothing about the address:
  // it is not counted, and the record tries it again.
  if (gone || !refusedForGood(outcome.error)) return outcome;
  // Counted in the database, not from the row read at the start: two
  // overlapping runs for the same page must not lose an increment.
  db.update(subscriber)
    .set({ failures: sql`${subscriber.failures} + 1` })
    .where(eq(subscriber.id, row.id))
    .run();
  db.delete(subscriber)
    .where(
      and(
        eq(subscriber.id, row.id),
        sql`${subscriber.failures} >= ${DROP_AFTER_FAILURES}`,
      ),
    )
    .run();
  return outcome;
}

/** What the page that changes what a subscriber gets shows, by their link's token. */
export function subscriptionByToken(
  db: Db,
  token: string,
): {
  row: Subscriber;
  page: {
    id: string;
    name: string;
    userId: string;
    isPrivate: boolean;
    viewerDomains: string[];
  };
  monitors: Array<{ id: string; name: string; group: string | null }>;
} | null {
  if (!token) return null;
  const row = db
    .select()
    .from(subscriber)
    .where(eq(subscriber.token, token))
    .get();
  if (!row) return null;
  const page = db
    .select({
      id: statusPage.id,
      name: statusPage.name,
      userId: statusPage.userId,
      isPrivate: statusPage.isPrivate,
      viewerDomains: statusPage.viewerDomains,
    })
    .from(statusPage)
    .where(eq(statusPage.id, row.pageId))
    .get();
  if (!page) return null;
  const monitors = db
    .select({ id: monitor.id, name: monitor.name, group: monitor.groupName })
    .from(monitor)
    .where(and(eq(monitor.pageId, page.id), liveMonitor))
    .orderBy(asc(monitor.position), asc(monitor.createdAt))
    .all();
  return { row, page, monitors };
}

/**
 * Sets what a subscriber follows: some of the page's monitors, or the
 * whole page when none or all of them are ticked. Ids from another page
 * are dropped.
 */
export function setSubscriberMonitors(
  db: Db,
  token: string,
  ticked: string[],
): boolean {
  const found = subscriptionByToken(db, token);
  if (!found) return false;
  const wanted = new Set(ticked);
  const chosen = found.monitors.filter((m) => wanted.has(m.id));
  const monitorIds =
    chosen.length === 0 || chosen.length === found.monitors.length
      ? null
      : JSON.stringify(chosen.map((m) => m.id));
  db.update(subscriber)
    .set({ monitorIds })
    .where(eq(subscriber.id, found.row.id))
    .run();
  return true;
}
