"use server";

import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import type { ActionState } from "@/app/app/actions";
import { getDrizzle } from "@/db";
import { onlyAdmin } from "@/lib/admin";
import { auth } from "@/lib/auth";
import { deleteAccount as deleteAccountFully } from "@/lib/account-deletion";
import { requireSession } from "@/lib/session";

/** The profile: the person's name. */
export async function saveProfile(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const session = await requireSession();
  const parsed = z
    .string()
    .trim()
    .min(1, "Enter a name.")
    .max(80)
    .safeParse(formData.get("name"));
  if (!parsed.success)
    return { error: parsed.error.issues[0]?.message ?? "Check the name." };
  if (parsed.data !== session.user.name)
    await auth.api.updateUser({
      body: { name: parsed.data },
      headers: await headers(),
    });
  revalidatePath("/app", "layout");
  return { ok: true };
}

/**
 * For accounts created through Google or GitHub, which have no password yet.
 * Afterwards the account can also log in with email and password.
 */
export async function setPassword(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  await requireSession();
  const parsed = z
    .string()
    .min(10, "Use at least 10 characters.")
    .max(128, "Use at most 128 characters.")
    .safeParse(formData.get("password"));
  if (!parsed.success)
    return { error: parsed.error.issues[0]?.message ?? "Check the password." };
  try {
    await auth.api.setPassword({
      body: { newPassword: parsed.data },
      headers: await headers(),
    });
  } catch {
    return {
      error:
        "The password was not saved. If you already have one, change it instead.",
    };
  }
  revalidatePath("/app/account/security");
  return { ok: true };
}

/**
 * Removes the account and everything under it: sessions, sign-in methods,
 * its own team with that team's pages, monitors and history. The email
 * address has to be typed first.
 */
export async function deleteAccount(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  // The person's own account and team, whichever team they work in.
  const session = await requireSession();
  const typed = String(formData.get("email") ?? "")
    .trim()
    .toLowerCase();
  if (typed !== session.user.email.toLowerCase())
    return { error: "Type the account's email address to confirm." };
  if (onlyAdmin(session.user.email))
    return {
      error:
        "You are the server's only admin, so this account cannot be deleted yet. Make another account an admin first, with the command admin make-admin on the server.",
    };
  try {
    await auth.api.signOut({ headers: await headers() });
  } catch (err) {
    // The session goes with the user row either way; a failed sign-out only
    // leaves a cookie that no longer matches anything.
    console.warn("[account] sign-out before deletion failed", err);
  }
  await deleteAccountFully(getDrizzle(), {
    id: session.user.id,
    email: session.user.email,
  });
  redirect("/login?notice=deleted");
}
