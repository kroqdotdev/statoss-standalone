"use server";

import { serverLimits } from "@/lib/server-limits";
import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { notFound, redirect } from "next/navigation";
import { getDrizzle } from "@/db";
import { alert, statusPage } from "@/db/schema";
import type { ActionState } from "@/app/app/actions";
import { addAlertNote } from "@/lib/alert-records";
import { audit } from "@/lib/audit";
import { linkAlert, openIncidentFromAlert } from "@/lib/incident-alerts";
import { applyTo, removeSourceAndAlerts, snoozeTo } from "@/lib/intake";
import {
  createSource,
  nameProblem,
  onCallOn,
  renameSource,
  REPEAT_CHOICES,
  rotateSourceKey,
  setSourceRouting,
  sourceCount,
  sourceOnPage,
} from "@/lib/on-call";
import { setSourcePaging, teamPolicy } from "@/lib/escalation";
import { requireTeam } from "@/lib/session";
import { canManage } from "@/lib/teams";
import { onCallPageOf } from "@/lib/on-call-page";
import { PROJECT_PLACE } from "@/lib/on-call-views";

/**
 * The Alerts tab's actions. Each one checks that the page is the team's
 * and that the team has on-call, then names the person in the alert's
 * timeline.
 */

async function ownedPage(pageId: string) {
  const { session, team } = await requireTeam();
  const page = getDrizzle()
    .select()
    .from(statusPage)
    .where(and(eq(statusPage.id, pageId), eq(statusPage.userId, team.id)))
    .get();
  if (!page) redirect("/app");
  if (!onCallOn()) notFound();
  return { session, team, page };
}

async function ownedAlert(alertId: string) {
  const row = getDrizzle()
    .select()
    .from(alert)
    .where(eq(alert.id, alertId))
    .get();
  if (!row) redirect("/app");
  const owned = await ownedPage(row.pageId);
  return { ...owned, alert: row };
}

function refresh(pageId: string): void {
  revalidatePath(`/app/${pageId}`, "layout");
  revalidatePath("/app/on-call");
}

/** "Ana in the dashboard": who did it, as the timeline names them. */
function actor(session: { user: { id: string; name: string; email: string } }) {
  return {
    by: `${session.user.name || session.user.email} in the dashboard`,
    userId: session.user.id,
  };
}

const ACTS = {
  acknowledge: { audit: "alert.acknowledged", done: "Acknowledged." },
  unacknowledge: { audit: "alert.unacknowledged", done: "Back to triggered." },
  resolve: { audit: "alert.resolved", done: "Resolved." },
  snooze: { audit: "alert.snoozed", done: "Snoozed." },
} as const;

/** The snoozes the dashboard's buttons send, in minutes. */
const SNOOZE_MINUTES = new Set([60, 240, 1440]);

/** Acknowledge, unacknowledge, resolve or snooze ("snooze-60"), by the form's `act`. */
export async function actOnAlert(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const given = String(formData.get("act") ?? "");
  const minutes = given.startsWith("snooze-") ? Number(given.slice(7)) : null;
  const act = minutes !== null ? "snooze" : given;
  if (
    act !== "acknowledge" &&
    act !== "unacknowledge" &&
    act !== "resolve" &&
    !(act === "snooze" && minutes !== null && SNOOZE_MINUTES.has(minutes))
  )
    return { error: "Pick what to do." };
  const {
    session,
    team,
    page,
    alert: row,
  } = await ownedAlert(String(formData.get("alertId") ?? ""));
  const changed =
    act === "snooze"
      ? snoozeTo(getDrizzle(), row, minutes!, actor(session), Date.now())
      : applyTo(getDrizzle(), row, act, actor(session), Date.now());
  refresh(page.id);
  if (!changed)
    return {
      error:
        act === "resolve" || act === "snooze"
          ? "It was resolved already."
          : act === "acknowledge"
            ? "It was acknowledged or resolved already."
            : "It is not acknowledged.",
    };
  await audit(team.id, session.user, ACTS[act].audit, {
    type: "alert",
    id: row.id,
    label: `#${row.number} ${row.summary}`,
  });
  return { ok: true, message: ACTS[act].done };
}

/** The same from a row's menu, which keeps no state: the row shows the result. */
export async function actOnAlertFromMenu(formData: FormData): Promise<void> {
  await actOnAlert({}, formData);
}

export async function noteOnAlert(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const {
    session,
    page,
    alert: row,
  } = await ownedAlert(String(formData.get("alertId") ?? ""));
  const note = String(formData.get("note") ?? "");
  if (!addAlertNote(getDrizzle(), row.id, note, actor(session), Date.now()))
    return { error: "Write a note first." };
  refresh(page.id);
  return { ok: true, message: "Note added." };
}

/** Sources hold keys, so owners and admins look after them, as with API keys. */
const MANAGERS_ONLY = "Only the team's owner and admins can change sources.";

/**
 * Adds a source; its page then shows the key and where to send. From
 * On-call the form may name a project with no page yet ("project:<id>",
 * PROJECT_PLACE): the source goes on the project's on-call page, made
 * for it (src/lib/on-call-page.ts).
 */
export async function addSource(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const asked = String(formData.get("pageId") ?? "");
  if (asked.startsWith(PROJECT_PLACE)) {
    const { team } = await requireTeam();
    if (!onCallOn()) notFound();
    if (!canManage(team)) return { error: MANAGERS_ONLY };
    // The form's own problems first, so a refused source makes no page.
    const named = nameProblem(String(formData.get("name") ?? "").trim());
    if (named) return { error: named };
    const limit = serverLimits().alertSources;
    if (sourceCount(getDrizzle(), team.id) >= limit)
      return { error: `This server allows ${limit} sources.` };
    const made = onCallPageOf(
      getDrizzle(),
      team.id,
      asked.slice(PROJECT_PLACE.length),
    );
    if (!made) redirect("/app");
    return addSourceOn(made.id, formData);
  }
  return addSourceOn(asked, formData);
}

async function addSourceOn(
  pageId: string,
  formData: FormData,
): Promise<ActionState> {
  const { session, team, page } = await ownedPage(pageId);
  if (!canManage(team)) return { error: MANAGERS_ONLY };
  const made = createSource(
    getDrizzle(),
    page,
    { name: String(formData.get("name") ?? "") },
    Date.now(),
  );
  if ("error" in made) return { error: made.error };
  await audit(team.id, session.user, "source.created", {
    type: "alert-source",
    id: made.source.id,
    label: made.source.name,
  });
  refresh(page.id);
  redirect(`/app/${page.id}/alerts/sources/${made.source.id}`);
}

async function ownedSource(formData: FormData) {
  const owned = await ownedPage(String(formData.get("pageId") ?? ""));
  const source = sourceOnPage(
    getDrizzle(),
    owned.page.id,
    String(formData.get("sourceId") ?? ""),
  );
  if (!source) redirect(`/app/${owned.page.id}/alerts/sources`);
  return { ...owned, source, manager: canManage(owned.team) };
}

/** The source's name, where its alerts go, and how often they repeat. */
export async function saveSource(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team, page, source, manager } = await ownedSource(formData);
  if (!manager) return { error: MANAGERS_ONLY };
  const db = getDrizzle();
  const repeatMinutes = Number(formData.get("repeatMinutes") ?? NaN);
  // Checked before anything is written, so a bad form changes nothing.
  if (!(REPEAT_CHOICES as readonly number[]).includes(repeatMinutes))
    return { error: "Pick how often an alert repeats." };
  // Who it pages: the page's policy, one of the
  // team's, or nobody.
  const paging = formData.get("paging");
  const pages = typeof paging === "string" && onCallOn();
  if (
    pages &&
    paging !== "page" &&
    paging !== "none" &&
    !teamPolicy(db, team.id, paging)
  )
    return { error: "Pick one of the team's policies." };
  const renamed = renameSource(
    db,
    source.id,
    String(formData.get("name") ?? ""),
  );
  if (renamed) return { error: renamed };
  const problem = setSourceRouting(db, source, team.id, {
    ownRouting: formData.get("routing") === "own",
    repeatMinutes,
    destinationIds: formData.getAll("destination").map(String),
    memberIds: formData.getAll("member").map(String),
    groupMinutes: Number(formData.get("groupMinutes") ?? 0),
  });
  if (problem) return { error: problem };
  if (pages) setSourcePaging(db, source, team.id, paging);
  await audit(team.id, session.user, "source.changed", {
    type: "alert-source",
    id: source.id,
    label: String(formData.get("name") ?? source.name),
  });
  refresh(page.id);
  return { ok: true };
}

export async function rotateKey(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team, page, source, manager } = await ownedSource(formData);
  if (!manager) return { error: MANAGERS_ONLY };
  rotateSourceKey(getDrizzle(), source.id);
  await audit(team.id, session.user, "source.key", {
    type: "alert-source",
    id: source.id,
    label: source.name,
  });
  refresh(page.id);
  return {
    ok: true,
    message: "New key made. The old one no longer works; update your senders.",
  };
}

/** Removes the source and resolves its alerts; the page it was on, for the redirect. */
async function removeSourceNow(
  formData: FormData,
): Promise<{ pageId: string } | { error: string }> {
  const { session, team, page, source, manager } = await ownedSource(formData);
  if (!manager) return { error: MANAGERS_ONLY };
  removeSourceAndAlerts(getDrizzle(), source.id, Date.now());
  await audit(team.id, session.user, "source.removed", {
    type: "alert-source",
    id: source.id,
    label: source.name,
  });
  refresh(page.id);
  return { pageId: page.id };
}

export async function removeSource(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const done = await removeSourceNow(formData);
  if ("error" in done) return done;
  redirect(`/app/${done.pageId}/alerts/sources`);
}

/** The same from a source row's menu, which stays on its list. */
export async function removeSourceFromMenu(formData: FormData): Promise<void> {
  await removeSourceNow(formData);
}

/**
 * Opens an incident from an alert, internal unless the box was unticked,
 * and links them. A public one tells subscribers as any opened incident.
 */
export async function incidentFromAlert(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const {
    session,
    team,
    page,
    alert: row,
  } = await ownedAlert(String(formData.get("alertId") ?? ""));
  const made = openIncidentFromAlert(
    getDrizzle(),
    page,
    row,
    {
      authorId: session.user.id,
      title: String(formData.get("title") ?? ""),
      status: "investigating",
      impact: String(formData.get("impact") ?? "partial"),
      message: String(formData.get("message") ?? ""),
      monitorIds: row.monitorId ? [row.monitorId] : [],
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
  refresh(page.id);
  redirect(`/app/${page.id}/incidents/${made.incident.id}`);
}

/** Adds an alert to an incident already open on its page. */
export async function addAlertToIncident(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const {
    session,
    team,
    page,
    alert: row,
  } = await ownedAlert(String(formData.get("alertId") ?? ""));
  const incidentId = String(formData.get("incidentId") ?? "");
  if (!linkAlert(getDrizzle(), incidentId, row.id, Date.now()))
    return { error: "Pick an open incident on this page." };
  await audit(
    team.id,
    session.user,
    "incident.alert-added",
    {
      type: "incident",
      id: incidentId,
      label: `#${row.number} ${row.summary}`,
    },
    page.name,
  );
  refresh(page.id);
  return { ok: true, message: "Added." };
}
