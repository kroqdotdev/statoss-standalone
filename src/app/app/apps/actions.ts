"use server";

import { and, asc, eq, or, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getDrizzle } from "@/db";
import { app, project, statusPage } from "@/db/schema";
import { visiblePage } from "@/lib/page-visibility";
import type { ActionState } from "@/app/app/actions";
import {
  addKey,
  appByDsn,
  createApp,
  deleteApp,
  readDsn,
  revokeKey,
  setErrorsShare,
  setKeyProtection,
  setStar,
  teamApp,
  updateApp,
} from "@/lib/apps";
import { audit } from "@/lib/audit";
import { keyProtectionDetail } from "@/lib/dsn-protection";
import { wantKeyPush } from "@/lib/errors-sync";
import { defaultRuleWithApp, removeAppRules } from "@/lib/issue-alerts";
import { containing } from "@/lib/like";
import { removeAppLogRules } from "@/lib/log-alerts";
import {
  markerOf,
  projectPages,
  teamProject,
  teamProjects,
} from "@/lib/projects";
import { projectPath } from "@/lib/scope";
import { requireSession, sessionTeam, requireTeam } from "@/lib/session";
import { canManage } from "@/lib/teams";

/**
 * Apps' actions: made, changed, removed, keys added and revoked, starred,
 * and the command palette's search. Each looks things up by the team's id,
 * so nothing of another team's is reached by its id.
 */

const MANAGERS_ONLY = "Only the team's owner and admins can change apps.";

async function ownedApp(formData: FormData, managers = true) {
  const signed = await requireTeam();
  if (managers && !canManage(signed.team))
    return { error: MANAGERS_ONLY } as const;
  const a = teamApp(
    getDrizzle(),
    signed.team.id,
    String(formData.get("appId") ?? ""),
  );
  if (!a) return { error: "That app is gone." } as const;
  return { ...signed, app: a };
}

/** Pages show the change, and intake learns of new and revoked keys soon. */
function refresh(): void {
  revalidatePath("/app", "layout");
  wantKeyPush();
}

export async function newApp(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team } = await requireTeam();
  if (!canManage(team)) return { error: MANAGERS_ONLY };
  const db = getDrizzle();
  const pageId = String(formData.get("pageId") ?? "") || null;
  // The project chosen, looked up within the team; none is a new project,
  // or the project of the page the app shows on.
  const projectId = String(formData.get("projectId") ?? "") || null;
  if (projectId && !teamProject(db, team.id, projectId))
    return { error: "Pick one of the team's projects." };
  // An app shows on a page of its own project.
  if (
    projectId &&
    pageId &&
    !projectPages(db, projectId).some((p) => p.id === pageId)
  )
    return { error: "Pick a status page of that project." };
  const made = createApp(
    db,
    team.id,
    {
      name: String(formData.get("name") ?? ""),
      platform: String(formData.get("platform") ?? "") || null,
      pageId,
      projectId,
    },
    Date.now(),
  );
  if ("error" in made) return { error: made.error };
  defaultRuleWithApp(db, made.app, Date.now());
  await audit(team.id, session.user, "app.created", {
    type: "app",
    id: made.app.id,
    label: made.app.name,
  });
  refresh();
  redirect(`/app/apps/${made.app.id}/setup`);
}

export async function saveApp(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const owned = await ownedApp(formData);
  if ("error" in owned) return owned;
  const { session, team, app: a } = owned;
  const problem = updateApp(getDrizzle(), a, {
    name: String(formData.get("name") ?? ""),
    slug: String(formData.get("slug") ?? ""),
    platform: String(formData.get("platform") ?? "") || null,
    pageId: String(formData.get("pageId") ?? "") || null,
    repository: formData.has("repository")
      ? String(formData.get("repository"))
      : undefined,
  });
  if (problem) return { error: problem };
  await audit(team.id, session.user, "app.changed", {
    type: "app",
    id: a.id,
    label: String(formData.get("name") ?? "").trim() || a.name,
  });
  refresh();
  return { ok: true };
}

export async function removeApp(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const owned = await ownedApp(formData);
  if ("error" in owned) return owned;
  const { session, team, app: a } = owned;
  const db = getDrizzle();
  // Its rules' open alerts are resolved while the rules can still be read.
  removeAppRules(db, a.id, Date.now());
  removeAppLogRules(db, a.id, Date.now());
  const kept = deleteApp(db, a);
  await audit(team.id, session.user, "app.removed", {
    type: "app",
    id: a.id,
    label: a.name,
  });
  refresh();
  // A project only its on-call's sources or alerts keep says so on its own screen.
  if (kept && a.projectId)
    redirect(`/app/projects/${a.projectId}?kept=on-call`);
  redirect("/app/apps");
}

/** The same from the apps list's menu, which keeps no state: the list shows the result. */
export async function removeAppFromMenu(formData: FormData): Promise<void> {
  await removeApp({}, formData);
}

export async function newKey(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const owned = await ownedApp(formData);
  if ("error" in owned) return owned;
  const { session, team, app: a } = owned;
  const made = addKey(
    getDrizzle(),
    a,
    String(formData.get("label") ?? ""),
    Date.now(),
  );
  if ("error" in made) return { error: made.error };
  await audit(
    team.id,
    session.user,
    "app.key",
    { type: "app", id: a.id, label: a.name },
    keyProtectionDetail(made),
  );
  refresh();
  return { ok: true, message: "Key added." };
}

export async function dropKey(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const owned = await ownedApp(formData);
  if ("error" in owned) return owned;
  const { session, team, app: a } = owned;
  const problem = revokeKey(
    getDrizzle(),
    a,
    String(formData.get("key") ?? ""),
    Date.now(),
  );
  if (problem) return { error: problem };
  await audit(team.id, session.user, "app.key-revoked", {
    type: "app",
    id: a.id,
    label: a.name,
  });
  refresh();
  return { ok: true, message: "Revoked. Events sent with it are refused." };
}

/** What saving a key's protection answers: the list as it is kept, cleaned, for the box to show. */
export interface KeyProtectionState extends ActionState {
  websites?: string[];
}

/**
 * A key's allowed websites (text, one per line) and its events a minute.
 * Intake hears with the next key push, which refresh() asks for. The answer
 * carries the saved list, which can differ from what was typed.
 */
export async function saveKeyProtection(
  _prev: KeyProtectionState,
  formData: FormData,
): Promise<KeyProtectionState> {
  const owned = await ownedApp(formData);
  if ("error" in owned) return owned;
  const { session, team, app: a } = owned;
  const rate = String(formData.get("ratePerMinute") ?? "").trim();
  const done = setKeyProtection(
    getDrizzle(),
    a,
    String(formData.get("key") ?? ""),
    {
      allowedWebsites: String(formData.get("websites") ?? ""),
      ratePerMinute: rate === "" ? Number.NaN : Number(rate),
    },
  );
  if ("error" in done) return { error: done.error };
  await audit(
    team.id,
    session.user,
    "app.key-protection",
    { type: "app", id: a.id, label: a.name },
    keyProtectionDetail(done),
  );
  refresh();
  return { ok: true, message: "Saved.", websites: done.allowedOrigins };
}

/** The share of the team's monthly errors the app may use, in percent. */
export async function saveErrorsShare(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const owned = await ownedApp(formData);
  if ("error" in owned) return owned;
  const { session, team, app: a } = owned;
  const share = String(formData.get("share") ?? "").trim();
  const problem = setErrorsShare(
    getDrizzle(),
    a,
    share === "" ? Number.NaN : Number(share),
  );
  if (problem) return { error: problem };
  await audit(
    team.id,
    session.user,
    "app.changed",
    { type: "app", id: a.id, label: a.name },
    `share of the team's monthly errors: ${share}%`,
  );
  refresh();
  return { ok: true, message: "Saved." };
}

/** The same from a key's menu, which keeps no state: the row reads Revoked. */
export async function dropKeyFromMenu(formData: FormData): Promise<void> {
  await dropKey({}, formData);
}

/** Stars are each person's own: anyone in the team may star. */
export async function starApp(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const owned = await ownedApp(formData, false);
  if ("error" in owned) return owned;
  const { session, app: a } = owned;
  setStar(getDrizzle(), session.user.id, a.id, formData.get("on") === "1");
  refresh();
  return { ok: true };
}

/** The same from an app's row menu. */
export async function starAppFromMenu(formData: FormData): Promise<void> {
  await starApp({}, formData);
}

export interface PaletteHit {
  kind: "project" | "app" | "page" | "dsn";
  label: string;
  detail: string;
  href: string;
}

/**
 * What the command palette finds for some text: the team's projects and
 * pages by name, the app a pasted DSN belongs to and its apps by name,
 * each with its project.
 */
export async function paletteSearch(text: string): Promise<PaletteHit[]> {
  const team = sessionTeam(await requireSession());
  const db = getDrizzle();
  const q = String(text ?? "")
    .trim()
    .slice(0, 200);
  if (q === "") return [];
  const hits: PaletteHit[] = [];
  if (readDsn(q)) {
    const found = appByDsn(db, team.id, q);
    hits.push(
      found
        ? {
            kind: "dsn",
            label: found.name,
            detail: "The app this DSN belongs to",
            href: `/app/apps/${found.id}`,
          }
        : {
            kind: "dsn",
            label: "No app of this team has that DSN",
            detail: "Apps",
            href: "/app/apps",
          },
    );
    return hits;
  }
  // What was typed is text: % and _ in it are not wildcards.
  const pattern = containing(q);
  for (const p of db
    .select({ id: project.id, name: project.name })
    .from(project)
    .where(
      and(
        eq(project.teamId, team.id),
        sql`${project.name} LIKE ${pattern} ESCAPE '\\'`,
      ),
    )
    .orderBy(asc(project.name))
    .limit(8)
    .all())
    hits.push({
      kind: "project",
      label: p.name,
      detail: "Project",
      href: projectPath(p.id),
    });
  const projects = markerOf(teamProjects(db, team.id));
  for (const a of db
    .select({
      id: app.id,
      name: app.name,
      slug: app.slug,
      projectId: app.projectId,
    })
    .from(app)
    .where(
      and(
        eq(app.teamId, team.id),
        or(
          sql`${app.name} LIKE ${pattern} ESCAPE '\\'`,
          sql`${app.slug} LIKE ${pattern} ESCAPE '\\'`,
        ),
      ),
    )
    .orderBy(asc(app.name))
    .limit(8)
    .all()) {
    const owner = projects.project(a.projectId)?.name;
    hits.push({
      kind: "app",
      label: a.name,
      detail: owner ? `App in ${owner}, ${a.slug}` : `App, ${a.slug}`,
      href: `/app/apps/${a.id}`,
    });
  }
  for (const p of db
    .select({
      id: statusPage.id,
      name: statusPage.name,
      slug: statusPage.slug,
      projectId: statusPage.projectId,
    })
    .from(statusPage)
    .where(
      and(
        eq(statusPage.userId, team.id),
        // A project's on-call page is not a status page to go to.
        visiblePage,
        sql`${statusPage.name} LIKE ${pattern} ESCAPE '\\'`,
      ),
    )
    .orderBy(asc(statusPage.name))
    .limit(8)
    .all()) {
    // Its project is named where that says more than the page's own name.
    const owner = projects.project(p.projectId)?.name;
    hits.push({
      kind: "page",
      label: p.name,
      detail:
        owner && owner !== p.name ? `Status page in ${owner}` : "Status page",
      href: `/app/${p.id}`,
    });
  }
  return hits;
}
