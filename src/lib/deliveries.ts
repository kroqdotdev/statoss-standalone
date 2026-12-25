import { and, desc, eq, inArray, lt, lte } from "drizzle-orm";
import type { Db } from "@/db";
import { delivery, type Delivery } from "@/db/schema";
import { newId } from "./ids";
import { MailOffError } from "./mail-off";

/**
 * The delivery record. Every alert and every subscriber message leaves a
 * row per destination: sent, failed with the other side's answer, or
 * queued for another try. Queued rows are tried again by the scheduler
 * with backoff (see retryDeliveries); the row keeps what to send.
 */

/** How long after each failed try the next one runs. Four tries in all. */
export const BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;

/** Rows older than this are pruned. */
export const KEEP_MS = 30 * 24 * 60 * 60_000;

/**
 * Whether a failed send says something about the destination, rather
 * than about our side or the other side's mood. Nodemailer puts the SMTP
 * reply code on the error: 5xx is the server refusing this recipient or
 * message for good; 4xx is "try later", and anything without a code (a
 * timeout, a refused connection) is ours. A server without SMTP sends no
 * email until it is restarted, so trying again is no use. A webhook's
 * HTTP answer works the same way: 4xx other than 408 and 429 is final,
 * whatever the other side said with it ("answered 400: chat not found").
 */
export function refusedForGood(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err instanceof MailOffError) return true;
  const code = (err as { responseCode?: unknown }).responseCode;
  if (typeof code === "number") return code >= 500 && code < 600;
  const m = /answered (\d{3})(?:: .*)?$/.exec(err.message);
  if (m) {
    const status = Number(m[1]);
    return status >= 400 && status < 500 && status !== 408 && status !== 429;
  }
  return false;
}

/** The host of a URL, for the record; the URL itself may be a secret. */
export function targetOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export interface DeliveryInput {
  pageId: string;
  kind: "alert" | "subscriber";
  channel: string;
  target: string;
  /** alert: the destination's id, for a retry and for the tab that lists it. */
  destinationId?: string | null;
  subscriberId?: string | null;
  event: string;
  subject: string;
  /** What to send again if this try did not get through; null means it is not tried again. */
  payload: unknown;
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Records one try. Sent when it went through; failed when the other side
 * refused it; queued with a time for the next try otherwise. Returns the
 * row's status.
 */
/** A failed send: what went wrong, and, when the sender already knows, whether it was refused. */
export type SendOutcome =
  | { ok: true; messageId?: string | null }
  | { ok: false; error: unknown; refused?: boolean };

function refused(outcome: SendOutcome): boolean {
  return !outcome.ok && (outcome.refused ?? refusedForGood(outcome.error));
}

export function recordDelivery(
  db: Db,
  input: DeliveryInput,
  outcome: SendOutcome,
  now: number,
): Delivery["status"] {
  const status: Delivery["status"] = outcome.ok
    ? "sent"
    : refused(outcome) || input.payload === null
      ? "failed"
      : "queued";
  db.insert(delivery)
    .values({
      id: newId(),
      pageId: input.pageId,
      kind: input.kind,
      channel: input.channel,
      target: input.target,
      destinationId: input.destinationId ?? null,
      subscriberId: input.subscriberId ?? null,
      event: input.event,
      subject: input.subject,
      status,
      attempts: 1,
      nextAt: status === "queued" ? now + BACKOFF_MS[0] : null,
      answer: outcome.ok ? null : describe(outcome.error),
      payload: status === "queued" ? JSON.stringify(input.payload) : null,
      messageId: outcome.ok ? (outcome.messageId ?? null) : null,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return status;
}

/**
 * Queued rows whose next try is due, oldest first, claimed: their next
 * try moves out by the longest backoff, so a batch that outlives the tick
 * that started it is not picked up again by the next one. Settling sets
 * the real time.
 */
export function dueDeliveries(db: Db, now: number, limit = 50): Delivery[] {
  const rows = db
    .select()
    .from(delivery)
    .where(and(eq(delivery.status, "queued"), lte(delivery.nextAt, now)))
    .orderBy(delivery.nextAt)
    .limit(limit)
    .all();
  if (rows.length > 0)
    db.update(delivery)
      .set({ nextAt: now + BACKOFF_MS[BACKOFF_MS.length - 1] })
      .where(
        inArray(
          delivery.id,
          rows.map((r) => r.id),
        ),
      )
      .run();
  return rows;
}

/**
 * Settles a retried row: sent, another try later, or failed once the
 * tries are used up or the other side has refused it.
 */
export function settleDelivery(
  db: Db,
  row: Delivery,
  outcome: SendOutcome,
  now: number,
): Delivery["status"] {
  const attempts = row.attempts + 1;
  const again =
    !outcome.ok && !refused(outcome) && attempts <= BACKOFF_MS.length;
  const status: Delivery["status"] = outcome.ok
    ? "sent"
    : again
      ? "queued"
      : "failed";
  db.update(delivery)
    .set({
      status,
      attempts,
      nextAt: again ? now + BACKOFF_MS[attempts - 1] : null,
      answer: outcome.ok ? null : describe(outcome.error),
      payload: again ? row.payload : null,
      ...(outcome.ok ? { messageId: outcome.messageId ?? null } : {}),
      updatedAt: now,
    })
    .where(eq(delivery.id, row.id))
    .run();
  return status;
}

/** A queued row whose destination is gone: nothing to try again. */
export function abandonDelivery(db: Db, id: string, why: string, now: number) {
  db.update(delivery)
    .set({
      status: "failed",
      answer: why,
      payload: null,
      nextAt: null,
      updatedAt: now,
    })
    .where(eq(delivery.id, id))
    .run();
}

/** The page's record, newest first. */
export function listDeliveries(
  db: Db,
  pageId: string,
  kind: Delivery["kind"],
  limit = 40,
): Delivery[] {
  return db
    .select()
    .from(delivery)
    .where(and(eq(delivery.pageId, pageId), eq(delivery.kind, kind)))
    .orderBy(desc(delivery.createdAt))
    .limit(limit)
    .all();
}

/**
 * For each destination (a subscriber id, or a channel name for alerts),
 * the newest row, so a card can say "last send failed" when it did.
 */
export function latestByDestination(
  rows: Delivery[],
  key: (row: Delivery) => string | null,
): Map<string, Delivery> {
  const latest = new Map<string, Delivery>();
  for (const row of rows) {
    const k = key(row);
    if (k === null || latest.has(k)) continue;
    latest.set(k, row);
  }
  return latest;
}

/** Forgets rows past KEEP_MS. */
export function pruneDeliveries(db: Db, now: number): number {
  return db
    .delete(delivery)
    .where(lt(delivery.createdAt, now - KEEP_MS))
    .run().changes;
}
