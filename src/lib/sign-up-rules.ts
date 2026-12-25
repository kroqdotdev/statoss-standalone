import { and, eq, gt } from "drizzle-orm";
import type { Db } from "@/db";
import { invitation, organization } from "@/db/schema";
import { configFileStatus } from "./config-file";
import { env } from "./env";
import { firstRun } from "./admin";
import { setting } from "./settings";

/**
 * Who may make an account. The first one always may, and so may an address
 * in ADMIN_EMAILS that is confirmed; after that it is up to the server's
 * sign-up setting: only addresses a team has invited, or anyone.
 */

/** The open invitations for an address. */
export function openInvitationsFor(
  db: Db,
  email: string,
  now = Date.now(),
): Array<{ id: string; teamId: string }> {
  return db
    .select({ id: invitation.id, teamId: invitation.organizationId })
    .from(invitation)
    .innerJoin(organization, eq(organization.id, invitation.organizationId))
    .where(
      and(
        eq(invitation.email, email.trim().toLowerCase()),
        eq(invitation.status, "pending"),
        gt(invitation.expiresAt, new Date(now)),
      ),
    )
    .all();
}

/** What a sign-up brings to show that the address is the person's own. */
export interface SignUpProof {
  /**
   * The address is confirmed: by the link mailed to it before the account
   * can be used, or by Google or GitHub.
   */
  confirmed: boolean;
  /** The id in the invitation link the person followed, if any. */
  invite?: string | null;
}

/**
 * Why nobody can make the first account in the browser, or null. The
 * server's files describe an admin or pages, but could not be applied: the
 * account they would have made is missing, and must not go to whoever
 * finds the sign-up form first.
 */
export function setupTrouble(db: Db): string | null {
  if (!firstRun(db)) return null;
  if (!configFileStatus()?.error && !process.env.ADMIN_EMAIL?.trim())
    return null;
  return "The first account cannot be made here yet: the server's configuration has a mistake, or the account ADMIN_EMAIL names could not be made. The server's log says what to fix.";
}

/** Why an address may not sign up, or null when it may. */
export function signUpRefused(
  db: Db,
  email: string,
  { confirmed, invite }: SignUpProof,
): string | null {
  if (firstRun(db)) return setupTrouble(db);
  // Whoever named an admin's address would be an admin, and an invitation
  // proves nothing: anyone with a team can write one.
  if (env.adminEmails.includes(email.trim().toLowerCase()) && !confirmed)
    return "This is an admin's address, and this server cannot confirm it without a mail server. Make the account on the server with the command admin create.";
  if (setting("signup") === "open") return null;
  const open = openInvitationsFor(db, email);
  if (confirmed ? open.length > 0 : open.some((i) => i.id === invite))
    return null;
  if (open.length > 0)
    return "This address has an invitation. Open the link in the invitation to make the account.";
  return "This server takes new accounts by invitation only. Ask someone on the team to invite this address.";
}

/** Whether the sign-up form is worth showing to someone without an invitation. */
export function signUpOpen(db: Db): boolean {
  if (firstRun(db)) return setupTrouble(db) === null;
  return setting("signup") === "open";
}
