"use server";

import { requireTeam } from "@/lib/session";
import { revalidatePath } from "next/cache";
import { getDrizzle } from "@/db";
import type { ActionState } from "@/app/app/actions";
import {
  SchemaError,
  applyChanges,
  readChanges,
  undoChange,
  type Actor,
  type Applied,
} from "@/lib/app-schema";
import { teamApp } from "@/lib/apps";
import { audit } from "@/lib/audit";
import { canManage } from "@/lib/teams";

/**
 * An app's levels, categories, fields and rules, changed and undone from
 * the dashboard by the team's owner and admins. The
 * app is looked up by the team's id, and a change by its app's, so nothing
 * of another team's is reached by its id. A change to the rules is read
 * into the app's issues by the scheduler's next errors tick
 * (rereadChanged in src/lib/schema-sync.ts), not here.
 */

const MANAGERS_ONLY =
  "Only the team's owner and admins can change levels, categories and fields.";

async function ownedApp(formData: FormData) {
  const signed = await requireTeam();
  if (!canManage(signed.team)) return { error: MANAGERS_ONLY } as const;
  const a = teamApp(
    getDrizzle(),
    signed.team.id,
    String(formData.get("appId") ?? ""),
  );
  if (!a) return { error: "That app is gone." } as const;
  const { user } = signed.session;
  const actor: Actor = { id: user.id, label: user.email, via: "dashboard" };
  return { ...signed, app: a, actor };
}

function refresh(appId: string): void {
  revalidatePath(`/app/apps/${appId}/schema`);
  revalidatePath(`/app/apps/${appId}`);
}

/** Applies a list of changes, as JSON in the form's "changes". */
export async function changeSchema(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const owned = await ownedApp(formData);
  if ("error" in owned) return owned;
  const { session, team, app: a, actor } = owned;
  let raw: unknown;
  try {
    raw = JSON.parse(String(formData.get("changes") ?? ""));
  } catch {
    return { error: "Those changes do not read." };
  }
  let applied: Applied;
  try {
    const changes = readChanges(raw);
    applied = applyChanges(getDrizzle(), a, changes, actor, Date.now());
  } catch (err) {
    if (!(err instanceof SchemaError)) throw err;
    // The dashboard sends one change at a time; its number says nothing.
    const one = Array.isArray(raw) && raw.length === 1;
    return {
      error: one ? err.message.replace(/^Change 1: /, "") : err.message,
    };
  }
  await audit(
    team.id,
    session.user,
    "schema.changed",
    { type: "app", id: a.id, label: a.name },
    applied.change.summary,
  );
  refresh(a.id);
  return { ok: true };
}

/** Undoes one of the app's changes, named by the form's "changeId". */
export async function undoSchema(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const owned = await ownedApp(formData);
  if ("error" in owned) return owned;
  const { session, team, app: a, actor } = owned;
  let applied: Applied;
  try {
    applied = undoChange(
      getDrizzle(),
      a,
      String(formData.get("changeId") ?? ""),
      actor,
      Date.now(),
    );
  } catch (err) {
    if (!(err instanceof SchemaError)) throw err;
    return { error: err.message };
  }
  await audit(
    team.id,
    session.user,
    "schema.undone",
    { type: "app", id: a.id, label: a.name },
    applied.change.summary,
  );
  refresh(a.id);
  return { ok: true, message: "Undone." };
}
