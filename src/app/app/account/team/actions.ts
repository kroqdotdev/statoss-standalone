"use server";

import { isAPIError } from "better-auth/api";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import type { ActionState } from "@/app/app/actions";
import { eq } from "drizzle-orm";
import { getDrizzle } from "@/db";
import { organization } from "@/db/schema";
import { audit, auditForgotten } from "@/lib/audit";
import { auth } from "@/lib/auth";
import { isRefused } from "@/lib/op-result";
import { requireSession, requireTeam } from "@/lib/session";
import { checkInvite } from "@/lib/team-ops";
import { env } from "@/lib/env";
import {
  cancelInvitesBy,
  canManage,
  hasTwoFactor,
  forgetMember,
  otherMemberships,
  pendingInvites,
  teamMembers,
  teamsOf,
} from "@/lib/teams";

/** The words for a refusal from the teams plugin, or a plain fallback. */
function refusal(err: unknown, fallback: string): string {
  if (!isAPIError(err)) {
    console.error("[teams]", err);
    return fallback;
  }
  const code = (err.body as { code?: string } | undefined)?.code ?? "";
  if (code.includes("ALREADY_A_MEMBER")) return "They are on the team already.";
  if (code.includes("ALREADY_INVITED"))
    return "They have an invitation already.";
  if (code.includes("INVITATION_LIMIT"))
    return "Too many invitations are waiting. Cancel one first.";
  if (code.includes("MEMBERSHIP_LIMIT")) return "The team is full.";
  return err.message || fallback;
}

function refresh() {
  revalidatePath("/app", "layout");
}

export async function inviteMember(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team } = await requireTeam();
  if (!canManage(team)) return { error: "The owner and admins invite people." };
  const db = getDrizzle();
  const checked = checkInvite(
    db,
    team,
    { email: formData.get("email"), role: formData.get("role") },
    Date.now(),
  );
  if (isRefused(checked)) return { error: checked.error };
  const { email, role, earlier } = checked;
  try {
    // The same role again is a reminder; another role is a new invitation.
    if (earlier && earlier.role !== role)
      await auth.api.cancelInvitation({
        headers: await headers(),
        body: { invitationId: earlier.id },
      });
    await auth.api.createInvitation({
      headers: await headers(),
      body: {
        email,
        role,
        organizationId: team.id,
        resend: earlier?.role === role,
      },
    });
  } catch (err) {
    return { error: refusal(err, "The invitation was not sent. Try again.") };
  }
  await audit(
    team.id,
    session.user,
    "person.invited",
    { type: "person", label: email },
    role,
  );
  refresh();
  return {
    ok: true,
    message: env.smtp
      ? `Invited ${email}.`
      : `Invitation for ${email} made. Copy its link from the list.`,
  };
}

export async function cancelInvite(formData: FormData): Promise<void> {
  const { session, team } = await requireTeam();
  if (!canManage(team)) return;
  const invitationId = String(formData.get("invitationId") ?? "");
  const invited = pendingInvites(getDrizzle(), team.id, Date.now()).find(
    (i) => i.id === invitationId,
  );
  try {
    await auth.api.cancelInvitation({
      headers: await headers(),
      body: { invitationId },
    });
    if (invited)
      await audit(team.id, session.user, "invitation.cancelled", {
        type: "person",
        label: invited.email,
      });
  } catch (err) {
    refusal(err, "");
  }
  refresh();
}

export async function removeMember(formData: FormData): Promise<void> {
  const { session, team } = await requireTeam();
  if (!canManage(team)) return;
  const target = teamMembers(getDrizzle(), team.id).find(
    (m) => m.memberId === String(formData.get("memberId") ?? ""),
  );
  // The owner stays; the plugin refuses too.
  if (!target || target.userId === team.id) return;
  try {
    await auth.api.removeMember({
      headers: await headers(),
      body: { memberIdOrEmail: target.memberId, organizationId: team.id },
    });
  } catch (err) {
    refusal(err, "");
    return;
  }
  const gone = forgetMember(getDrizzle(), team.id, target.userId);
  await audit(team.id, session.user, "person.removed", {
    type: "person",
    id: target.userId,
    label: target.email,
  });
  await auditForgotten(team.id, session.user, target.email, gone);
  refresh();
}

export async function changeRole(formData: FormData): Promise<void> {
  const { session, team } = await requireTeam();
  if (!canManage(team)) return;
  const role = formData.get("role") === "admin" ? "admin" : "member";
  const target = teamMembers(getDrizzle(), team.id).find(
    (m) => m.memberId === String(formData.get("memberId") ?? ""),
  );
  if (!target || target.userId === team.id) return;
  try {
    await auth.api.updateMemberRole({
      headers: await headers(),
      body: { memberId: target.memberId, role, organizationId: team.id },
    });
  } catch (err) {
    refusal(err, "");
    refresh();
    return;
  }
  if (target.role !== role)
    await audit(
      team.id,
      session.user,
      "role.changed",
      { type: "person", id: target.userId, label: target.email },
      `${target.role} to ${role}`,
    );
  // An admin made a member: the invitations they sent go.
  if (role === "member")
    await auditForgotten(team.id, session.user, target.email, {
      invitations: cancelInvitesBy(getDrizzle(), team.id, target.userId),
      keys: [],
    });
  refresh();
}

/**
 * Leaves a team the person is in, the one they work in or another; never
 * their own.
 */
export async function leaveTeam(formData: FormData): Promise<void> {
  const session = await requireSession();
  const teamId = String(formData.get("teamId") ?? "");
  const db = getDrizzle();
  if (
    teamId === session.user.id ||
    !otherMemberships(db, session.user.id).some((t) => t.id === teamId)
  )
    redirect("/app/account/team");
  try {
    await auth.api.leaveOrganization({
      headers: await headers(),
      body: { organizationId: teamId },
    });
  } catch (err) {
    refusal(err, "");
    redirect("/app/account/team");
  }
  const gone = forgetMember(db, teamId, session.user.id);
  await audit(teamId, session.user, "person.left", {
    type: "person",
    id: session.user.id,
    label: session.user.email,
  });
  await auditForgotten(teamId, session.user, session.user.email, gone);
  refresh();
  redirect("/app");
}

export async function renameTeam(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team } = await requireTeam();
  if (team.role !== "owner") return { error: "The owner names the team." };
  const name = z
    .string()
    .trim()
    .min(1, "Name the team.")
    .max(60, "Keep the name to 60 characters.")
    .safeParse(formData.get("name"));
  if (!name.success)
    return { error: name.error.issues[0]?.message ?? "Check the name." };
  try {
    await auth.api.updateOrganization({
      headers: await headers(),
      body: { data: { name: name.data }, organizationId: team.id },
    });
  } catch (err) {
    return { error: refusal(err, "The name was not saved. Try again.") };
  }
  await audit(team.id, session.user, "team.renamed", {
    type: "team",
    id: team.id,
    label: name.data,
  });
  refresh();
  return { ok: true, message: "Saved." };
}

/** Works in another of the person's teams from now on. */
export async function switchTeam(formData: FormData): Promise<void> {
  const session = await requireSession();
  const id = String(formData.get("teamId") ?? "");
  if (!teamsOf(getDrizzle(), session.user.id).some((t) => t.id === id))
    redirect("/app");
  await auth.api.setActiveOrganization({
    headers: await headers(),
    body: { organizationId: id },
  });
  refresh();
  redirect("/app");
}

/**
 * Owners and admins require two-factor sign-in for the team, having it
 * themselves. People without it then work only in their own team until
 * they set it up.
 */
export async function setTwoFactorRequired(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team } = await requireTeam();
  if (!canManage(team)) return { error: "The owner and admins set this." };
  const on = formData.get("required") === "on";
  const db = getDrizzle();
  if (on && !hasTwoFactor(db, session.user.id))
    return {
      error:
        "Set up two-factor sign-in for yourself first, under Settings, Security.",
    };
  db.update(organization)
    .set({ requireTwoFactor: on })
    .where(eq(organization.id, team.id))
    .run();
  await audit(
    team.id,
    session.user,
    "team.two-factor",
    undefined,
    on ? "required" : "not required",
  );
  refresh();
  return { ok: true, message: on ? "Required." : "Not required." };
}

/**
 * The team as one form: its name, which the owner sets, and whether
 * two-factor sign-in is required, which the owner and admins set. Each
 * field is read only when the form carried it.
 */
export async function saveTeam(
  prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { team } = await requireTeam();
  // A save that changes nothing writes nothing: no rename call, no audit row.
  if (
    formData.has("name") &&
    String(formData.get("name") ?? "").trim() !== team.name
  ) {
    const named = await renameTeam(prev, formData);
    if (named.error) return named;
  }
  if (formData.has("twoFactorShown")) {
    const current =
      getDrizzle()
        .select({ on: organization.requireTwoFactor })
        .from(organization)
        .where(eq(organization.id, team.id))
        .get()?.on === true;
    if ((formData.get("required") === "on") !== current) {
      const set = await setTwoFactorRequired(prev, formData);
      if (set.error) return set;
    }
  }
  return { ok: true, message: "Saved." };
}
