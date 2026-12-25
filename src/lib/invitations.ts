import { invitationEmail } from "./emails/account";
import { logLinkInDev } from "./dev-links";
import { env } from "./env";
import { noreplyFrom, sendMail } from "./mail";
import { mayMail } from "./mail-guard";

/**
 * The mail that invites someone to a team. The teams plugin sends it when
 * the dashboard invites, and the API sends it the same way, so both go
 * through the mail guard's limits and read alike.
 */

export interface InvitationMail {
  id: string;
  email: string;
  role: string;
  teamId: string;
  teamName: string;
  /** The inviter's name, or their address when they have none. */
  inviterName: string;
}

/** Where an invitation is opened. */
export function invitationLink(id: string): string {
  return `${env.appUrl}/invite/${id}`;
}

/**
 * Mails the invitation. False when the guard held it back or there is no
 * mail server, where the dashboard shows the link to copy; true once it went.
 */
export async function sendInvitationMail(
  invite: InvitationMail,
): Promise<boolean> {
  const url = invitationLink(invite.id);
  logLinkInDev("invitation", url);
  if (!env.smtp) return false;
  if (!mayMail("invitation", invite.email, Date.now(), invite.teamId))
    return false;
  await sendMail({
    from: noreplyFrom(),
    to: invite.email,
    ...invitationEmail(
      {
        // Names are the users' own; the subject keeps them short.
        inviter: invite.inviterName.slice(0, 40),
        team: invite.teamName.slice(0, 60),
        role: invite.role,
      },
      url,
    ),
  });
  return true;
}
