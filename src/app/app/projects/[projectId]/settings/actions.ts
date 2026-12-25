"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { ActionState } from "@/app/app/actions";
import { and, eq } from "drizzle-orm";
import { getDrizzle } from "@/db";
import { statusPage } from "@/db/schema";
import { teamApp } from "@/lib/apps";
import { audit } from "@/lib/audit";
import {
  moveApp,
  movePage,
  removeProject,
  teamProject,
  updateProject,
} from "@/lib/projects";
import { requireTeam } from "@/lib/session";
import { canManage } from "@/lib/teams";

/**
 * A project's settings: its name, slug and colour, moving an app or a
 * status page into it, and removing it once it is empty. Each looks the
 * project, the app and the page up by the team's id, so nothing of another
 * team's is reached by its id.
 */

const MANAGERS_ONLY = "Only the team's owner and admins can change projects.";

/** The team's project the form names, for its owner and admins. */
async function ownedProject(formData: FormData) {
  const signed = await requireTeam();
  if (!canManage(signed.team)) return { error: MANAGERS_ONLY } as const;
  const project = teamProject(
    getDrizzle(),
    signed.team.id,
    String(formData.get("projectId") ?? ""),
  );
  if (!project) return { error: "That project is gone." } as const;
  return { ...signed, project };
}

/** The sidebar, the lists and every row's mark show the change. */
function refresh(): void {
  revalidatePath("/app", "layout");
}

export async function saveProject(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const owned = await ownedProject(formData);
  if ("error" in owned) return owned;
  const { session, team, project } = owned;
  const done = updateProject(getDrizzle(), team.id, project.id, {
    name: String(formData.get("name") ?? ""),
    slug: String(formData.get("slug") ?? ""),
    hue: String(formData.get("hue") ?? ""),
  });
  if ("error" in done) return { error: done.error };
  await audit(team.id, session.user, "project.changed", {
    type: "project",
    id: project.id,
    label: done.project.name,
  });
  refresh();
  return { ok: true };
}

/** Moves one of the team's apps into the project the form names. */
export async function moveAppTo(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const owned = await ownedProject(formData);
  if ("error" in owned) return owned;
  const { session, team, project } = owned;
  const appId = String(formData.get("appId") ?? "");
  const from = teamApp(getDrizzle(), team.id, appId)?.projectId ?? null;
  const done = moveApp(getDrizzle(), team.id, appId, project.id);
  if ("error" in done) return { error: "That app is gone." };
  await audit(
    team.id,
    session.user,
    "app.changed",
    { type: "app", id: appId },
    `moved to the project ${project.name}`,
  );
  refresh();
  // The row the message would stand in has gone from the screen: the
  // project it left says why it is still there.
  if (done.kept && from) redirect(`/app/projects/${from}?kept=on-call`);
  // The project it left went with it (its last app): its settings, where
  // this was done, are gone too, so go where the app is now.
  if (from && !teamProject(getDrizzle(), team.id, from))
    redirect(`/app/projects/${project.id}`);
  return { ok: true, message: `Moved to ${project.name}.` };
}

/** Moves one of the team's status pages, and the apps on it, into the project the form names. */
export async function movePageTo(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const owned = await ownedProject(formData);
  if ("error" in owned) return owned;
  const { session, team, project } = owned;
  const pageId = String(formData.get("pageId") ?? "");
  const from = ownedPageProject(team.id, pageId);
  const done = movePage(getDrizzle(), team.id, pageId, project.id);
  if ("error" in done) return { error: "That status page is gone." };
  await audit(
    team.id,
    session.user,
    "page.changed",
    { type: "page", id: pageId },
    `moved to the project ${project.name}`,
  );
  refresh();
  if (done.kept && from) redirect(`/app/projects/${from}?kept=on-call`);
  if (from && !teamProject(getDrizzle(), team.id, from))
    redirect(`/app/projects/${project.id}`);
  return { ok: true, message: `Moved to ${project.name}.` };
}

/** The project one of the team's status pages is in now, before a move. */
function ownedPageProject(teamId: string, pageId: string): string | null {
  return (
    getDrizzle()
      .select({ projectId: statusPage.projectId })
      .from(statusPage)
      .where(and(eq(statusPage.id, pageId), eq(statusPage.userId, teamId)))
      .get()?.projectId ?? null
  );
}

/** Removes a project that holds nothing, and goes to what is left. */
export async function deleteProject(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const owned = await ownedProject(formData);
  if ("error" in owned) return owned;
  const { session, team, project } = owned;
  // The button asked first, naming the on-call that goes with it.
  const done = removeProject(getDrizzle(), team.id, project.id, true);
  if ("error" in done) return { error: done.error };
  await audit(team.id, session.user, "project.removed", {
    type: "project",
    id: project.id,
    label: project.name,
  });
  refresh();
  redirect("/app/projects");
}
