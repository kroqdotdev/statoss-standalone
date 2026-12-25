import { serverLimits } from "./server-limits";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db";
import { invitation, member, type TeamRole } from "@/db/schema";
import { env } from "./env";
import { newId } from "./ids";
import { sendInvitationMail } from "./invitations";
import { couldMail } from "./mail-guard";
import { refused, type Refused } from "./op-result";
import {
  forgetMember,
  INVITATION_DAYS,
  MAX_PENDING_INVITES,
  pendingInvites,
  teamMembers,
  type PendingInvite,
  type TeamMember,
} from "./teams";

/**
 * Inviting people to a team and looking after them, as the dashboard
 * (Settings, Members) and the API do it. The dashboard's invitation goes
 * through the teams plugin, which needs a signed-in person; the API has a
 * key, so the invitation, the role and the removal are written here with
 * the same rules and the same mail. The caller has already checked that
 * the person may manage the team.
 */

const inviteSchema = z.object({
  email: z
    .string()
    .trim()
    .toLowerCase()
    .pipe(z.email("Enter a full address, like you@example.com.")),
  role: z.enum(["admin", "member"], { error: "Pick admin or member." }),
});

/** An invitation that has been checked and may go out. */
export interface CheckedInvite {
  email: string;
  role: "admin" | "member";
  /** The invitation still waiting for this address, which a new one replaces or renews. */
  earlier: PendingInvite | undefined;
}

/**
 * The checks before inviting `email` as `role`: the address is whole and not
 * yet on the team, there is room, and the mail guard has room for another
 * invitation.
 */
export function checkInvite(
  db: Db,
  team: { id: string; role: TeamRole },
  input: { email: unknown; role: unknown },
  now: number,
): Refused | CheckedInvite {
  const limits = serverLimits();
  const parsed = inviteSchema.safeParse(input);
  if (!parsed.success)
    return refused(
      "bad_request",
      parsed.error.issues[0]?.message ?? "Check the form.",
    );
  const { email, role } = parsed.data;
  const people = teamMembers(db, team.id);
  if (people.some((m) => m.email.toLowerCase() === email))
    return refused("conflict", "They are on the team already.");
  const waiting = pendingInvites(db, team.id, now);
  const earlier = waiting.find((i) => i.email.toLowerCase() === email);
  if (!earlier && people.length + waiting.length >= limits.maxTeam)
    return refused(
      "limit_reached",
      `A team can have ${limits.maxTeam} people on this server.`,
    );
  if (env.smtp && !couldMail("invitation", email, now, team.id))
    return refused(
      "rate_limited",
      "Too many invitations for now. Try again tomorrow.",
    );
  return { email, role, earlier };
}

export interface Invited {
  id: string;
  email: string;
  role: string;
  expiresAt: Date;
  /** Whether the invitation mail went. Without a mail server it did not. */
  mailed: boolean;
}

/**
 * Invites by writing the invitation as the teams plugin does and mailing
 * the same message. The same role again is a reminder with a fresh week;
 * another role is a new invitation, and the earlier one is cancelled.
 */
export async function createInvitation(
  db: Db,
  team: { id: string; name: string },
  inviter: { id: string; name: string; email: string },
  checked: CheckedInvite,
  now: number,
): Promise<Refused | Invited> {
  const { email, role, earlier } = checked;
  const expiresAt = new Date(now + INVITATION_DAYS * 24 * 60 * 60_000);
  const mail = (id: string) =>
    sendInvitationMail({
      id,
      email,
      role,
      teamId: team.id,
      teamName: team.name,
      inviterName: inviter.name || inviter.email,
    });
  if (earlier && earlier.role === role) {
    db.update(invitation)
      .set({ expiresAt })
      .where(eq(invitation.id, earlier.id))
      .run();
    return {
      id: earlier.id,
      email,
      role,
      expiresAt,
      mailed: await mail(earlier.id),
    };
  }
  if (earlier)
    db.update(invitation)
      .set({ status: "canceled" })
      .where(eq(invitation.id, earlier.id))
      .run();
  if (pendingInvites(db, team.id, now).length >= MAX_PENDING_INVITES)
    return refused(
      "limit_reached",
      "Too many invitations are waiting. Cancel one first.",
    );
  const id = newId();
  db.insert(invitation)
    .values({
      id,
      organizationId: team.id,
      email,
      role,
      status: "pending",
      expiresAt,
      createdAt: new Date(now),
      inviterId: inviter.id,
    })
    .run();
  return { id, email, role, expiresAt, mailed: await mail(id) };
}

/** Cancels an invitation that is still open; the address it was for. */
export function cancelInvitation(
  db: Db,
  teamId: string,
  invitationId: string,
  now: number,
): Refused | { email: string } {
  const invited = pendingInvites(db, teamId, now).find(
    (i) => i.id === invitationId,
  );
  if (!invited) return refused("not_found", "No such open invitation.");
  db.update(invitation)
    .set({ status: "canceled" })
    .where(
      and(eq(invitation.id, invited.id), eq(invitation.organizationId, teamId)),
    )
    .run();
  return { email: invited.email };
}

/** A person of the team by member id, or a refusal; never the owner. */
function otherMember(
  db: Db,
  teamId: string,
  memberId: string,
  ownerWords: string,
): Refused | TeamMember {
  const target = teamMembers(db, teamId).find((m) => m.memberId === memberId);
  if (!target) return refused("not_found", "No such member of the team.");
  if (target.userId === teamId) return refused("forbidden", ownerWords);
  return target;
}

/** Makes a member an admin or an admin a member. The owner's role does not change. */
export function setMemberRole(
  db: Db,
  teamId: string,
  memberId: string,
  role: "admin" | "member",
): Refused | { target: TeamMember; changed: boolean } {
  const target = otherMember(
    db,
    teamId,
    memberId,
    "The owner's role does not change.",
  );
  if ("error" in target) return target;
  if (target.role !== role)
    db.update(member)
      .set({ role })
      .where(
        and(eq(member.id, target.memberId), eq(member.organizationId, teamId)),
      )
      .run();
  return { target, changed: target.role !== role };
}

/**
 * Removes a person from the team: their boxes on its pages' alerts, the
 * API keys they made and the invitations they sent go with them. The owner
 * stays.
 */
export function removeTeamMember(
  db: Db,
  teamId: string,
  memberId: string,
): Refused | { target: TeamMember; gone: ReturnType<typeof forgetMember> } {
  const target = otherMember(
    db,
    teamId,
    memberId,
    "The owner stays on the team.",
  );
  if ("error" in target) return target;
  db.delete(member)
    .where(
      and(eq(member.id, target.memberId), eq(member.organizationId, teamId)),
    )
    .run();
  return { target, gone: forgetMember(db, teamId, target.userId) };
}
