"use server";

import { revalidatePath } from "next/cache";
import { getDrizzle } from "@/db";
import { clearSetting, saveSetting } from "@/db/settings";
import { isAdmin } from "@/lib/admin";
import { audit } from "@/lib/audit";
import { requireTeam } from "@/lib/session";
import {
  isSettingKey,
  resolveSetting,
  SETTINGS,
  type AnyValue,
  type SettingKey,
} from "@/lib/settings";
import type { ActionState } from "../actions";

/**
 * The Server screen's two actions: save a setting, or forget the
 * dashboard's value so the default counts again. Only the admin may, and
 * only for a setting neither the environment nor config.yaml decides: the
 * screen draws no form for those, and a stale one is refused here.
 */

function shown(value: AnyValue): string {
  if (Array.isArray(value)) return value.length ? value.join(", ") : "none";
  if (typeof value === "boolean") return value ? "on" : "off";
  return value === "" ? "empty" : String(value);
}

async function adminFor(key: string): Promise<
  | { error: string }
  | {
      key: SettingKey;
      session: Awaited<ReturnType<typeof requireTeam>>["session"];
      teamId: string;
    }
> {
  const { session, team } = await requireTeam();
  if (!isAdmin(session.user))
    return { error: "Only the server's admin can change its settings." };
  if (!isSettingKey(key)) return { error: "There is no such setting." };
  const { origin } = resolveSetting(key);
  if (origin === "environment")
    return {
      error: `${SETTINGS[key].label} is set by ${SETTINGS[key].env} in the environment. Change it there.`,
    };
  if (origin === "file")
    return {
      error: `${SETTINGS[key].label} is set in config.yaml. Change it there.`,
    };
  return { key, session, teamId: team.id };
}

/** The value a form sent: a list is one per line, a switch is on when ticked. */
function given(key: SettingKey, formData: FormData): unknown {
  const def = SETTINGS[key];
  if (def.type === "bool") return formData.get("value") === "on";
  const raw = String(formData.get("value") ?? "");
  if (def.type === "list") return raw.split(/[\n,]/);
  return raw;
}

export async function saveServerSetting(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const who = await adminFor(String(formData.get("key") ?? ""));
  if ("error" in who) return { error: who.error };
  const { key, session, teamId } = who;
  const before = resolveSetting(key).value;
  const saved = saveSetting(
    getDrizzle(),
    key,
    given(key, formData),
    session.user.id,
    Date.now(),
  );
  if ("error" in saved) return { error: saved.error };
  await audit(
    teamId,
    session.user,
    "server.changed",
    { type: "setting", id: key, label: SETTINGS[key].label },
    `${shown(before)} to ${shown(saved.value)}`,
  );
  revalidatePath("/", "layout");
  return { ok: true, message: "Saved." };
}

export async function resetServerSetting(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const who = await adminFor(String(formData.get("key") ?? ""));
  if ("error" in who) return { error: who.error };
  const { key, session, teamId } = who;
  const before = resolveSetting(key).value;
  clearSetting(getDrizzle(), key);
  await audit(
    teamId,
    session.user,
    "server.changed",
    { type: "setting", id: key, label: SETTINGS[key].label },
    `${shown(before)} to the default, ${shown(SETTINGS[key].default as AnyValue)}`,
  );
  revalidatePath("/", "layout");
  return { ok: true, message: "Back to the default." };
}
