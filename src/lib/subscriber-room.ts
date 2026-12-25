import { eq } from "drizzle-orm";
import type { Db } from "@/db";
import { subscriber } from "@/db/schema";
import { serverLimits } from "./server-limits";
import { confirmedSubscriberCount, confirmSubscriber } from "./subscribers";

export type ConfirmOutcome =
  | { status: "confirmed"; pageId: string }
  | { status: "full"; pageId: string }
  | { status: "invalid" };

/** Whether a page takes one more confirmed subscriber. */
export function hasRoom(db: Db, pageId: string): boolean {
  return (
    confirmedSubscriberCount(db, pageId) < serverLimits().subscribersPerPage
  );
}

/**
 * Confirms an address if the page has room for it. A full page leaves the
 * address pending and tells the visitor so.
 */
export function confirmWithRoom(
  db: Db,
  token: string,
  now: number,
): ConfirmOutcome {
  const row = db
    .select({ pageId: subscriber.pageId, confirmedAt: subscriber.confirmedAt })
    .from(subscriber)
    .where(eq(subscriber.token, token))
    .get();
  if (!row) return { status: "invalid" };
  if (row.confirmedAt !== null)
    return { status: "confirmed", pageId: row.pageId };
  if (!hasRoom(db, row.pageId)) return { status: "full", pageId: row.pageId };
  confirmSubscriber(db, token, now);
  return { status: "confirmed", pageId: row.pageId };
}
