import type { Metadata } from "next";
import { mailState } from "@/app/app/mail";
import { eq } from "drizzle-orm";
import { getDrizzle } from "@/db";
import { organization } from "@/db/schema";
import { ConfirmButton } from "@/components/app/ConfirmButton";
import { FormSection } from "@/components/app/FormSection";
import {
  InviteForm,
  InviteRow,
  MemberRow,
  OtherTeamRow,
  TeamForm,
} from "@/components/app/TeamForms";
import { LocalTime } from "@/components/LocalTime";
import { env } from "@/lib/env";
import { invitePath } from "@/lib/invite-link";
import { requireTeam } from "@/lib/session";
import {
  canManage,
  otherMemberships,
  pendingInvites,
  teamMembers,
} from "@/lib/teams";
import { leaveTeam } from "./actions";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Members" };

export default async function TeamPage() {
  const { session, team } = await requireTeam();
  const db = getDrizzle();
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const people = teamMembers(db, team.id);
  const invites = pendingInvites(db, team.id, now);
  const elsewhere = otherMemberships(db, session.user.id);
  const manage = canManage(team);
  const owner = team.role === "owner";
  const requireTwoFactor =
    db
      .select({ on: organization.requireTwoFactor })
      .from(organization)
      .where(eq(organization.id, team.id))
      .get()?.on === true;
  // Without mail nobody is told: the invitation's link is copied by hand.
  const mail = env.smtp !== undefined;

  return (
    <>
      <FormSection
        title="People"
        description={`${people.length} ${people.length === 1 ? "person" : "people"}.`}
      >
        <ul className="sheet sheet-list">
          {people.map((m) => (
            <MemberRow
              key={m.memberId}
              member={m}
              you={m.userId === session.user.id}
              manage={manage}
            />
          ))}
          {manage &&
            invites.map((i) => (
              <InviteRow
                key={i.id}
                invite={i}
                link={mail ? null : `${env.appUrl}${invitePath(i.id)}`}
                until={
                  <LocalTime
                    ts={i.expiresAt.getTime()}
                    style="dateTime"
                    now={now}
                  />
                }
              />
            ))}
        </ul>
      </FormSection>

      {manage && (
        <FormSection
          title="Invite"
          description={"The invitation is open for seven days."}
        >
          <InviteForm mail={mailState(session.user)} />
        </FormSection>
      )}

      <FormSection title="Team" description="The name on pages and emails.">
        <TeamForm
          name={team.name}
          owner={owner}
          twoFactor={manage ? { required: requireTwoFactor } : null}
        />
      </FormSection>

      {team.id === session.user.id && elsewhere.length > 0 && (
        <FormSection title="Other teams">
          <ul className="sheet sheet-list">
            {elsewhere.map((t) => (
              <OtherTeamRow key={t.id} team={t} />
            ))}
          </ul>
        </FormSection>
      )}

      {team.id !== session.user.id && (
        <FormSection
          title="Leave the team"
          description={`You stop seeing ${team.name}'s pages, and the API keys you made for it stop working. The dashboard goes back to your own team.`}
          danger
        >
          <form action={leaveTeam}>
            <input type="hidden" name="teamId" value={team.id} />
            <ConfirmButton
              question={`Leave ${team.name}?`}
              yes="Yes, leave"
              className="btn-danger"
            >
              Leave {team.name}
            </ConfirmButton>
          </form>
        </FormSection>
      )}
    </>
  );
}
