"use server";

import { requireTeam } from "@/lib/session";
import { revalidatePath } from "next/cache";
import type { ActionState } from "@/app/app/actions";
import { getDrizzle } from "@/db";
import { audit } from "@/lib/audit";
import { wantKeyPush } from "@/lib/errors-sync";
import { formatBytes } from "@/lib/format";
import { saveLogsSettings } from "@/lib/logs-settings";
import { canManage } from "@/lib/teams";

/**
 * Settings, Logs: the daily cap and the retention of the team the session
 * works in, changed by its owner and admins. Intake hears of a change
 * with the next key push, which this asks for at once.
 */

const MIB = 1024 ** 2;

export async function saveLogsLimits(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team } = await requireTeam();
  if (!canManage(team))
    return { error: "The owner and admins set the cap and retention." };
  const mb = String(formData.get("capMb") ?? "").trim();
  const days = String(formData.get("retentionDays") ?? "").trim();
  const done = saveLogsSettings(
    getDrizzle(),
    team.id,
    session.user.id,
    {
      dailyCapBytes: mb === "" ? Number.NaN : Number(mb) * MIB,
      retentionDays: Number(days),
    },
    Date.now(),
  );
  if ("error" in done) return done;
  wantKeyPush();
  const { settings, before } = done;
  if (
    settings.dailyCapBytes !== before.dailyCapBytes ||
    settings.retentionDays !== before.retentionDays
  )
    await audit(
      team.id,
      session.user,
      "logs.changed",
      { type: "logs" },
      `${formatBytes(settings.dailyCapBytes)} a day, kept ${settings.retentionDays} days`,
    );
  revalidatePath("/app/account/logs");
  return { ok: true };
}
