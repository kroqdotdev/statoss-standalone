"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { getDrizzle } from "@/db";
import { apiKey } from "@/db/schema";
import type { ActionState } from "@/app/app/actions";
import { createTeamKey, deleteApiKey } from "@/lib/api-keys";
import { audit } from "@/lib/audit";
import { isRefused } from "@/lib/op-result";
import { requireTeam } from "@/lib/session";
import { canManage } from "@/lib/teams";

/** Mints a key. The secret comes back once, in the message. */
export async function createKey(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team } = await requireTeam();
  if (!canManage(team))
    return { error: "The owner and admins manage API keys." };
  const access = formData.get("access") === "write" ? "write" : "read";
  const pageId = String(formData.get("pageId") ?? "");
  const result = createTeamKey(
    getDrizzle(),
    team,
    {
      name: String(formData.get("name") ?? ""),
      access,
      pageId: pageId === "" ? null : pageId,
      createdBy: session.user.id,
    },
    Date.now(),
  );
  if (isRefused(result)) return { error: result.error };
  await audit(
    team.id,
    session.user,
    "api-key.created",
    {
      type: "api-key",
      id: result.row.id,
      label: `${result.row.name} (${result.row.prefix}...)`,
    },
    access,
  );
  revalidatePath("/app/account/keys");
  return { ok: true, message: result.secret };
}

export async function revokeKey(formData: FormData): Promise<void> {
  const { session, team } = await requireTeam();
  if (!canManage(team)) return;
  const db = getDrizzle();
  const key = db
    .select()
    .from(apiKey)
    .where(
      and(
        eq(apiKey.id, String(formData.get("keyId") ?? "")),
        eq(apiKey.userId, team.id),
      ),
    )
    .get();
  if (key && deleteApiKey(db, team.id, key.id))
    await audit(team.id, session.user, "api-key.revoked", {
      type: "api-key",
      id: key.id,
      label: `${key.name} (${key.prefix}...)`,
    });
  revalidatePath("/app/account/keys");
}
