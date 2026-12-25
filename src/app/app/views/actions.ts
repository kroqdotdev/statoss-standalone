"use server";

import { requireTeam } from "@/lib/session";
import { revalidatePath } from "next/cache";
import { getDrizzle } from "@/db";
import type { ViewArea } from "@/db/schema";
import type { ActionState } from "@/app/app/actions";
import {
  createView,
  getView,
  isViewArea,
  removeView as dropView,
  updateView,
  type ViewOut,
} from "@/lib/saved-views";
import { projectPath } from "@/lib/scope";

/**
 * Saved views in Logs, Issues and Explore:
 * made, renamed and removed by anyone on the team. Each looks the view up
 * by the team's id, so no view of another team's is reached by its id. A
 * view saved inside a project names it in its filters; createView checks
 * the project is the team's.
 */

const GONE = "That view is gone.";

/** The screen that lists a view is read again: its area, in its project or in every one. */
function refresh(view: Pick<ViewOut, "area" | "filters">): void {
  revalidatePath(`/app/${view.area}`);
  if (view.filters.project)
    revalidatePath(projectPath(view.filters.project, view.area));
}

/** The team, for an area: Logs need logs, the others errors. */
async function areaTeam(area: ViewArea) {
  return area === "logs" ? requireTeam() : requireTeam();
}

/** The team's view the form names, with the team; an error when there is none. */
async function teamView(formData: FormData) {
  const signed = await requireTeam();
  const view = getView(
    getDrizzle(),
    signed.team.id,
    String(formData.get("viewId") ?? ""),
  );
  if (!view) return { error: GONE } as const;
  return { ...signed, view };
}

export async function saveView(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const area = String(formData.get("area") ?? "");
  if (!isViewArea(area)) return { error: "Pick Logs, Issues or Explore." };
  const { session, team } = await areaTeam(area);
  const made = createView(
    getDrizzle(),
    team.id,
    session.user.id,
    {
      area,
      name: formData.get("name"),
      query: String(formData.get("query") ?? ""),
      filters: String(formData.get("filters") ?? "{}"),
    },
    Date.now(),
  );
  if ("error" in made) return { error: made.error };
  refresh(made.view);
  return { ok: true, message: `Saved ${made.view.name}.` };
}

export async function renameView(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const found = await teamView(formData);
  if ("error" in found) return { error: found.error };
  const changed = updateView(
    getDrizzle(),
    found.team.id,
    found.view.id,
    { name: formData.get("name") },
    Date.now(),
  );
  if (changed === null) return { error: GONE };
  if ("error" in changed) return { error: changed.error };
  refresh(found.view);
  return { ok: true, message: "Renamed." };
}

export async function removeView(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const found = await teamView(formData);
  if ("error" in found) return { error: found.error };
  if (!dropView(getDrizzle(), found.team.id, found.view.id))
    return { error: GONE };
  refresh(found.view);
  return { ok: true, message: "Removed." };
}
