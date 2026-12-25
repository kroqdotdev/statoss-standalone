"use server";

import { isAPIError } from "better-auth/api";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getDrizzle } from "@/db";
import { audit } from "@/lib/audit";
import { auth } from "@/lib/auth";
import { inviteId, invitePath } from "@/lib/invite-link";
import { requireSession } from "@/lib/session";
import { invitationById } from "@/lib/teams";

/** Why joining did not go through, for the page to say. */
function failure(err: unknown): string {
  const code = isAPIError(err)
    ? ((err.body as { code?: string } | undefined)?.code ?? "")
    : "";
  if (code.includes("MEMBERSHIP_LIMIT")) return "full";
  if (code.includes("VERIFICATION")) return "unverified";
  if (code.includes("NOT_FOUND")) return "gone";
  if (code.includes("ALREADY_A_MEMBER")) return "member";
  return "other";
}

/** Joins the team; the session then works in it. */
export async function acceptInvite(formData: FormData): Promise<void> {
  const session = await requireSession();
  const id = inviteId(formData.get("invitationId"));
  if (!id) redirect("/app");
  const found = invitationById(getDrizzle(), id, Date.now());
  try {
    await auth.api.acceptInvitation({
      headers: await headers(),
      body: { invitationId: id },
    });
  } catch (err) {
    if (!isAPIError(err)) console.error("[teams] accepting failed", err);
    redirect(`${invitePath(id)}?failed=${failure(err)}`);
  }
  if (found)
    await audit(found.teamId, session.user, "person.joined", {
      type: "person",
      id: session.user.id,
      label: session.user.email,
    });
  revalidatePath("/app", "layout");
  redirect("/app");
}

export async function declineInvite(formData: FormData): Promise<void> {
  await requireSession();
  const id = inviteId(formData.get("invitationId"));
  if (!id) redirect("/app");
  try {
    await auth.api.rejectInvitation({
      headers: await headers(),
      body: { invitationId: id },
    });
  } catch (err) {
    if (!isAPIError(err)) console.error("[teams] declining failed", err);
  }
  redirect("/app");
}
