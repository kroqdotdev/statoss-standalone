"use server";

import { requireTeam } from "@/lib/session";
import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getDrizzle } from "@/db";
import { ISSUE_PRIORITIES, statusPage, type IssuePriority } from "@/db/schema";
import { visiblePage } from "@/lib/page-visibility";
import type { ActionState } from "@/app/app/actions";
import { audit } from "@/lib/audit";
import { linkIssue, openIncidentFromIssue } from "@/lib/incident-alerts";
import { resolveIssueAlerts } from "@/lib/issue-alerts";
import {
  addComment,
  changeIssues,
  mergeIssues,
  teamIssue,
  teamIssues,
  type IssueChange,
} from "@/lib/issues";
import { onCallOn } from "@/lib/on-call";
import { newestRelease } from "@/lib/releases";
import { teamMembers } from "@/lib/teams";

/**
 * Issues' actions: resolve, archive, priority, assignee, reviewed,
 * comments and merges, on one issue or a selection. Anyone in the team may
 * triage. Issues are looked up through the team's apps, so an id of
 * another team's finds nothing.
 */

const DAY_MS = 24 * 60 * 60_000;

function idsOf(formData: FormData): string[] {
  return [
    ...new Set(
      formData
        .getAll("issueId")
        .map(String)
        .filter((s) => s !== ""),
    ),
  ].slice(0, 200);
}

/** The issue list is read again, with every project and inside each. */
function refresh(): void {
  revalidatePath("/app/issues", "layout");
  revalidatePath("/app/projects/[projectId]/issues", "page");
}

/** "Ana in Issues": who resolved an issue's alert, as its timeline names them. */
function actor(session: { user: { id: string; name: string; email: string } }) {
  return {
    by: `${session.user.name || session.user.email} in Issues`,
    userId: session.user.id,
  };
}

/** The change a form asks for, or why it cannot be made. */
function changeOf(
  formData: FormData,
  teamId: string,
  now: number,
): IssueChange | { error: string } {
  const what = String(formData.get("change") ?? "");
  switch (what) {
    case "resolve":
    case "unresolve":
    case "review":
      return { kind: what };
    case "resolve-next":
      // Each app's own newest release is filled in below.
      return { kind: "resolve-next", after: "" };
    case "archive":
      return { kind: "archive", until: null };
    case "archive-day":
      return { kind: "archive", until: now + DAY_MS };
    case "archive-week":
      return { kind: "archive", until: now + 7 * DAY_MS };
    case "priority": {
      const p = String(formData.get("priority") ?? "");
      if (!(ISSUE_PRIORITIES as readonly string[]).includes(p))
        return { error: "Pick high, medium or low." };
      return { kind: "priority", priority: p as IssuePriority };
    }
    case "assign": {
      const to = String(formData.get("assignee") ?? "");
      if (to === "") return { kind: "assign", userId: null, name: "" };
      const person = teamMembers(getDrizzle(), teamId).find(
        (m) => m.userId === to,
      );
      if (!person) return { error: "Pick someone in the team." };
      return {
        kind: "assign",
        userId: person.userId,
        name: person.name || person.email,
      };
    }
    default:
      return { error: "That is not something an issue can do." };
  }
}

export async function changeIssue(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team } = await requireTeam();
  const now = Date.now();
  const change = changeOf(formData, team.id, now);
  if ("error" in change) return { error: change.error };
  const db = getDrizzle();
  const issues = teamIssues(db, team.id, idsOf(formData));
  if (issues.length === 0) return { error: "Those issues are gone." };
  if (change.kind === "resolve-next")
    for (const appId of new Set(issues.map((i) => i.appId)))
      changeIssues(
        db,
        issues.filter((i) => i.appId === appId),
        { kind: "resolve-next", after: newestRelease(db, appId) ?? "" },
        session.user.id,
        now,
      );
  else changeIssues(db, issues, change, session.user.id, now);
  // An issue dealt with needs no alert: resolved or archived, its alerts go.
  if (change.kind === "resolve" || change.kind === "archive")
    resolveIssueAlerts(
      db,
      issues.map((i) => i.id),
      actor(session),
      now,
    );
  refresh();
  return { ok: true };
}

export async function commentIssue(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team } = await requireTeam();
  const db = getDrizzle();
  const found = teamIssue(db, team.id, String(formData.get("issueId") ?? ""));
  if (!found) return { error: "That issue is gone." };
  const problem = addComment(
    db,
    found.issue.id,
    session.user.id,
    String(formData.get("body") ?? ""),
    Date.now(),
  );
  if (problem) return { error: problem };
  refresh();
  return { ok: true };
}

export async function mergeIssueGroup(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team } = await requireTeam();
  const db = getDrizzle();
  const issues = teamIssues(db, team.id, idsOf(formData));
  const now = Date.now();
  // The alerts of the issues merged away go first, while they can be read.
  const into = [...issues].sort((a, b) => a.num - b.num)[0];
  if (issues.length >= 2 && issues.every((i) => i.appId === into.appId))
    resolveIssueAlerts(
      db,
      issues.filter((i) => i.id !== into.id).map((i) => i.id),
      actor(session),
      now,
    );
  const problem = mergeIssues(db, issues, session.user.id, now);
  if (problem) return { error: problem };
  // A merge cannot be undone, so it goes in the team's audit log.
  await audit(team.id, session.user, "issues.merged", {
    type: "issue",
    id: into.id,
    label: `${into.title} (${issues.length} issues)`,
  });
  refresh();
  return { ok: true, message: "Merged." };
}

/**
 * Opens an incident from an issue on one of the team's pages, internal
 * unless the box was unticked, and links them.
 */
export async function incidentFromIssue(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team } = await requireTeam();
  if (!onCallOn()) return { error: "Incidents from issues come with on-call." };
  const db = getDrizzle();
  const found = teamIssue(db, team.id, String(formData.get("issueId") ?? ""));
  if (!found) return { error: "That issue is gone." };
  const page = db
    .select()
    .from(statusPage)
    .where(
      and(
        eq(statusPage.id, String(formData.get("pageId") ?? "")),
        eq(statusPage.userId, team.id),
        visiblePage,
      ),
    )
    .get();
  if (!page) return { error: "Pick one of the team's pages." };
  const made = openIncidentFromIssue(
    db,
    page,
    found.issue,
    {
      authorId: session.user.id,
      title: String(formData.get("title") ?? ""),
      status: "investigating",
      impact: String(formData.get("impact") ?? "partial"),
      message: String(formData.get("message") ?? ""),
      monitorIds: [],
      internal: formData.get("internal") === "on",
      notify: formData.get("internal") !== "on",
    },
    Date.now(),
  );
  if ("error" in made) return { error: made.error };
  await audit(
    team.id,
    session.user,
    "incident.opened",
    { type: "incident", id: made.incident.id, label: made.incident.title },
    page.name,
  );
  revalidatePath(`/app/${page.id}`, "layout");
  refresh();
  redirect(`/app/${page.id}/incidents/${made.incident.id}`);
}

/** Adds an issue to an incident open on one of the team's pages. */
export async function addIssueToIncident(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team } = await requireTeam();
  if (!onCallOn()) return { error: "Incidents from issues come with on-call." };
  const db = getDrizzle();
  const found = teamIssue(db, team.id, String(formData.get("issueId") ?? ""));
  if (!found) return { error: "That issue is gone." };
  const incidentId = String(formData.get("incidentId") ?? "");
  if (!linkIssue(db, incidentId, found.issue, Date.now()))
    return { error: "Pick an open incident." };
  await audit(team.id, session.user, "incident.issue-added", {
    type: "incident",
    id: incidentId,
    label: found.issue.title,
  });
  refresh();
  return { ok: true, message: "Added." };
}
