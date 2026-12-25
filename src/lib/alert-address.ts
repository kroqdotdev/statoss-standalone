import { and, asc, eq, isNull } from "drizzle-orm";
import type { Db } from "@/db";
import {
  alertDestination,
  pageAlertDestination,
  statusPage,
  user,
} from "@/db/schema";
import { alertAddressEmail } from "./emails/account";
import { env } from "./env";
import { alertsFrom, sendMail, type SendMail } from "./mail";
import { mayMail } from "./mail-guard";

/**
 * An alert address other than the account's own is confirmed from that
 * mailbox before alerts go there, so an account cannot point its alerts
 * at a stranger. Until the link is used the address is listed as waiting
 * and nothing is sent to it. Addresses a page had before destinations
 * moved to the account came across confirmed.
 */

export function alertConfirmLink(token: string): string {
  return `${env.appUrl.replace(/\/$/, "")}/alerts/confirm?token=${encodeURIComponent(token)}`;
}

/** Whose alerts an address is asked to take: the pages that tick it, and the account. */
export interface AlertSource {
  pages: string[];
  ownerEmail: string;
}

/**
 * Sends the link, within the limits per address and per account (five a
 * day). False when held back.
 */
export async function sendAlertAddressLink(
  source: AlertSource,
  address: string,
  token: string,
  account: string,
  send: SendMail = sendMail,
  now: number = Date.now(),
): Promise<boolean> {
  if (!mayMail("alert-address", address, now, account)) return false;
  await send({
    from: alertsFrom(),
    to: address,
    ...alertAddressEmail(source, alertConfirmLink(token)),
  });
  return true;
}

/** The address a link belongs to and whose alerts it asks for, for the confirm page. */
export function alertAddressByToken(
  db: Db,
  token: string,
): ({ destinationId: string; address: string } & AlertSource) | null {
  if (!token) return null;
  const row = db
    .select({
      id: alertDestination.id,
      address: alertDestination.target,
      ownerEmail: user.email,
    })
    .from(alertDestination)
    .innerJoin(user, eq(user.id, alertDestination.userId))
    .where(
      and(
        eq(alertDestination.token, token),
        eq(alertDestination.kind, "email"),
        isNull(alertDestination.confirmedAt),
      ),
    )
    .get();
  if (!row) return null;
  return {
    destinationId: row.id,
    address: row.address,
    pages: tickingPages(db, row.id),
    ownerEmail: row.ownerEmail,
  };
}

/** The names of the pages that tick a destination, oldest first. */
export function tickingPages(db: Db, destinationId: string): string[] {
  return db
    .select({ name: statusPage.name })
    .from(pageAlertDestination)
    .innerJoin(statusPage, eq(statusPage.id, pageAlertDestination.pageId))
    .where(eq(pageAlertDestination.destinationId, destinationId))
    .orderBy(asc(statusPage.createdAt))
    .all()
    .map((p) => p.name);
}

/** Uses the link: the address starts getting the alerts of the pages that tick it. */
export function confirmAlertAddress(
  db: Db,
  token: string,
  now: number = Date.now(),
): ({ address: string } & AlertSource) | null {
  const found = alertAddressByToken(db, token);
  if (!found) return null;
  db.update(alertDestination)
    .set({ confirmedAt: new Date(now), token: null })
    .where(eq(alertDestination.id, found.destinationId))
    .run();
  return found;
}
