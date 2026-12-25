"use server";

import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getDrizzle, getSqlite } from "@/db";
import { incident } from "@/db/schema";
import { pageMonitors } from "@/lib/dashboard-data";
import { formatDuration } from "@/lib/format";
import {
  draftsEnabled,
  incidentEvidence,
  plainDraft,
  returnDraftSlot,
  takeDraftSlot,
  writeDraft,
  DRAFTS_PER_DAY,
  type DraftKind,
  type DraftReply,
} from "@/lib/drafts";
import { incidentView } from "@/lib/incidents";
import type { ActionState } from "@/app/app/actions";
import {
  deleteIncidentRecord,
  editIncidentRecord,
  editUpdateText,
  endMaintenanceNow,
  openIncident,
  postIncidentUpdate,
  publishIncident,
  scheduleMaintenance as scheduleWindow,
  stopRepeating,
  userPage,
} from "@/lib/incident-ops";
import { audit } from "@/lib/audit";
import { onCallOn } from "@/lib/on-call";
import { requireTeam } from "@/lib/session";

async function ownedPage(pageId: string) {
  const { session, team } = await requireTeam();
  const page = userPage(team.id, pageId);
  if (!page) redirect("/app");
  return { session, team, page };
}

async function ownedIncident(incidentId: string) {
  const row = getDrizzle()
    .select()
    .from(incident)
    .where(eq(incident.id, incidentId))
    .get();
  if (!row) redirect("/app");
  const owned = await ownedPage(row.pageId);
  return { ...owned, incident: row };
}

/**
 * A moment from the form: an ISO string with its zone, as the field sends
 * it once the browser has turned the visitor's local time into one, or a
 * bare "2026-09-14T10:00", read as UTC.
 */
function parseUtc(value: FormDataEntryValue | null): number {
  if (typeof value !== "string" || value === "") return NaN;
  return /(Z|[+-]\d\d:\d\d)$/.test(value)
    ? Date.parse(value)
    : Date.parse(`${value}Z`);
}

function refresh(pageId: string): void {
  revalidatePath(`/app/${pageId}`, "layout");
}

const str = (v: FormDataEntryValue | null) => (typeof v === "string" ? v : "");

/** Whether to tell subscribers: yes, unless the form drew the box and it was unticked. */
function notifyFrom(formData: FormData): boolean {
  return formData.get("notifyShown") !== "1" || formData.get("notify") === "on";
}

/** Each ticked monitor's row state, from its `state:<id>` field. */
function statesFrom(formData: FormData): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of formData.entries())
    if (key.startsWith("state:") && typeof value === "string")
      out[key.slice("state:".length)] = value;
  return out;
}

export async function createIncident(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const pageId = String(formData.get("pageId") ?? "");
  const { session, team, page } = await ownedPage(pageId);
  // Asked for internal where it is not on: refused, never opened public.
  if (formData.get("internal") === "on" && !onCallOn())
    return { error: "Internal incidents come with on-call." };
  const result = openIncident(
    getDrizzle(),
    page,
    {
      authorId: session.user.id,
      title: str(formData.get("title")),
      status: str(formData.get("status")),
      impact: str(formData.get("impact")),
      message: str(formData.get("message")),
      monitorIds: formData.getAll("monitorIds").map(String),
      monitorImpacts: statesFrom(formData),
      startedAt:
        formData.get("startedEarlier") === "on"
          ? parseUtc(formData.get("startedAt"))
          : undefined,
      resolvedAt:
        formData.get("over") === "on"
          ? parseUtc(formData.get("resolvedAt"))
          : undefined,
      notify: notifyFrom(formData),
      // On-call: off the page and never mailed until published.
      internal: formData.get("internal") === "on",
    },
    Date.now(),
  );
  if ("error" in result) return { error: result.error };
  await audit(
    team.id,
    session.user,
    "incident.opened",
    {
      type: "incident",
      id: result.incident.id,
      label: result.incident.title,
    },
    page.name,
  );
  refresh(page.id);
  redirect(`/app/${page.id}/incidents/${result.incident.id}`);
}

/** The reminder boxes, when the form has them. */
function remindFrom(
  formData: FormData,
): { day: boolean; hour: boolean } | undefined {
  if (formData.get("hasRemind") !== "1") return undefined;
  return {
    day: formData.get("remindDay") === "on",
    hour: formData.get("remindHour") === "on",
  };
}

export async function scheduleMaintenance(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const pageId = String(formData.get("pageId") ?? "");
  const { session, team, page } = await ownedPage(pageId);
  const result = scheduleWindow(
    getDrizzle(),
    page,
    {
      authorId: session.user.id,
      title: str(formData.get("title")),
      startsAt: parseUtc(formData.get("startsAt")),
      endsAt: parseUtc(formData.get("endsAt")),
      message: str(formData.get("message")),
      monitorIds: formData.getAll("monitorIds").map(String),
      quiet: !notifyFrom(formData),
      remind: remindFrom(formData),
      repeat:
        str(formData.get("repeat")) === ""
          ? undefined
          : {
              cadence: str(formData.get("repeat")),
              zone: str(formData.get("zone")) || "UTC",
            },
    },
    Date.now(),
  );
  if ("error" in result) return { error: result.error };
  await audit(
    team.id,
    session.user,
    "maintenance.scheduled",
    {
      type: "incident",
      id: result.incident.id,
      label: result.incident.title,
    },
    page.name,
  );
  refresh(page.id);
  redirect(`/app/${page.id}/incidents/${result.incident.id}`);
}

export async function postUpdate(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const incidentId = String(formData.get("incidentId") ?? "");
  const {
    session,
    team,
    page,
    incident: row,
  } = await ownedIncident(incidentId);
  const result = postIncidentUpdate(
    getDrizzle(),
    page,
    row,
    {
      status: row.kind === "incident" ? str(formData.get("status")) : null,
      message: str(formData.get("message")),
      notify: notifyFrom(formData),
      authorId: session.user.id,
    },
    Date.now(),
  );
  if ("error" in result) return { error: result.error };
  await audit(team.id, session.user, "incident.updated", {
    type: "incident",
    id: row.id,
    label: row.title,
  });
  refresh(page.id);
  return { ok: true, message: "Update posted." };
}

/** Fixes the text of an update already posted. Nothing is mailed. */
export async function editUpdate(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const incidentId = String(formData.get("incidentId") ?? "");
  const {
    session,
    team,
    page,
    incident: row,
  } = await ownedIncident(incidentId);
  const result = editUpdateText(
    getDrizzle(),
    row,
    String(formData.get("updateId") ?? ""),
    str(formData.get("message")),
  );
  if ("error" in result) return { error: result.error };
  await audit(
    team.id,
    session.user,
    "incident.edited",
    { type: "incident", id: row.id, label: row.title },
    "an update",
  );
  refresh(page.id);
  return { ok: true, message: "Saved. Nobody is told." };
}

/** Stops the repeating entry a window was planned from. */
export async function stopRepeatingAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const incidentId = String(formData.get("incidentId") ?? "");
  const {
    session,
    team,
    page,
    incident: row,
  } = await ownedIncident(incidentId);
  const result = stopRepeating(getDrizzle(), row, Date.now());
  if ("error" in result) return { error: result.error };
  await audit(team.id, session.user, "maintenance.stopped", {
    type: "incident",
    id: row.id,
    label: row.title,
  });
  refresh(page.id);
  return { ok: true, message: "It no longer repeats." };
}

/** Ends a maintenance window now, before its planned end. */
export async function endMaintenance(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const incidentId = String(formData.get("incidentId") ?? "");
  const {
    session,
    team,
    page,
    incident: row,
  } = await ownedIncident(incidentId);
  const result = endMaintenanceNow(
    getDrizzle(),
    page,
    row,
    Date.now(),
    true,
    session.user.id,
  );
  if ("error" in result) return { error: result.error };
  await audit(team.id, session.user, "maintenance.ended", {
    type: "incident",
    id: row.id,
    label: row.title,
  });
  refresh(page.id);
  return { ok: true, message: "Maintenance ended." };
}

/**
 * Changes what an incident says about itself: title, impact and the
 * monitors it covers, and for maintenance the planned window. Nothing is
 * posted or mailed; that is what updates are for.
 */
export async function editIncident(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const incidentId = String(formData.get("incidentId") ?? "");
  const {
    session,
    team,
    page,
    incident: row,
  } = await ownedIncident(incidentId);
  const result = editIncidentRecord(getDrizzle(), page, row, {
    title: str(formData.get("title")),
    ...(row.kind === "incident"
      ? { impact: str(formData.get("impact")) }
      : {
          startsAt: parseUtc(formData.get("startsAt")),
          endsAt: parseUtc(formData.get("endsAt")),
          remind: remindFrom(formData),
        }),
    monitorIds: formData.getAll("monitorIds").map(String),
    monitorImpacts: statesFrom(formData),
  });
  if ("error" in result) return { error: result.error };
  await audit(team.id, session.user, "incident.edited", {
    type: "incident",
    id: row.id,
    label: row.title,
  });
  refresh(page.id);
  return { ok: true, message: "Saved." };
}

export async function savePostmortem(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const incidentId = String(formData.get("incidentId") ?? "");
  const {
    session,
    team,
    page,
    incident: row,
  } = await ownedIncident(incidentId);
  const result = editIncidentRecord(getDrizzle(), page, row, {
    postmortem: str(formData.get("postmortem")),
  });
  if ("error" in result) return { error: result.error };
  await audit(team.id, session.user, "postmortem.saved", {
    type: "incident",
    id: row.id,
    label: row.title,
  });
  refresh(page.id);
  return { ok: true, message: "Post-mortem saved." };
}

export async function deleteIncident(formData: FormData): Promise<void> {
  const incidentId = String(formData.get("incidentId") ?? "");
  const {
    session,
    team,
    page,
    incident: row,
  } = await ownedIncident(incidentId);
  await audit(team.id, session.user, "incident.deleted", {
    type: "incident",
    id: row.id,
    label: row.title,
  });
  deleteIncidentRecord(getDrizzle(), row);
  refresh(page.id);
  redirect(`/app/${page.id}/incidents`);
}

/**
 * Writes a draft of the next update or of the post-mortem from the check
 * data. The text goes back to the form with what it was written from;
 * nothing is saved or sent here. When the model cannot be reached, a plain
 * draft from the incident's own times stands in, and the day keeps its
 * count.
 */
export async function draftIncidentText(
  incidentId: string,
  kind: DraftKind,
): Promise<DraftReply> {
  const { team, page, incident: row } = await ownedIncident(incidentId);
  if (kind !== "update" && kind !== "postmortem")
    return { error: "Unknown kind of draft." };
  const view = incidentView(getDrizzle(), row.id);
  if (!view || view.kind !== "incident")
    return { error: "Only incidents can be drafted." };
  if (!draftsEnabled())
    return { error: "Drafts are not set up on this server." };
  const now = Date.now();
  if (!takeDraftSlot(getDrizzle(), team.id, now))
    return { error: `${DRAFTS_PER_DAY} drafts a day. Try again tomorrow.` };
  const { text: facts, ...from } = incidentEvidence(
    getDrizzle(),
    getSqlite(),
    page,
    view,
    pageMonitors(page.id),
    now,
  );
  const result = await writeDraft(kind, facts);
  if (!("error" in result))
    return { text: result.text, at: Date.now(), plain: false, from, facts };
  // Only a draft that arrived counts against the day.
  returnDraftSlot(getDrizzle(), team.id, now);
  if (!result.unreachable) return { error: result.error };
  return {
    text: plainDraft(kind, view, now),
    at: Date.now(),
    plain: true,
    from,
    facts,
  };
}

/**
 * On-call: puts an internal incident on the page, telling subscribers
 * unless the box was unticked.
 */
export async function publishInternal(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const {
    session,
    team,
    page,
    incident: row,
  } = await ownedIncident(String(formData.get("incidentId") ?? ""));
  const result = publishIncident(
    getDrizzle(),
    page,
    row,
    { notify: notifyFrom(formData) },
    Date.now(),
  );
  if ("error" in result) return { error: result.error };
  await audit(
    team.id,
    session.user,
    "incident.published",
    { type: "incident", id: row.id, label: row.title },
    page.name,
  );
  refresh(page.id);
  return { ok: true, message: "Published." };
}

/*
 * The incident menus' actions. A menu posts a form and shows no answer, so
 * each is the tab's own action without its message; the list it refreshes
 * shows the result.
 */

/** Resolves an open incident from a row's menu, saying how long it lasted. */
export async function resolveIncidentFromMenu(
  formData: FormData,
): Promise<void> {
  const incidentId = String(formData.get("incidentId") ?? "");
  const { incident: row } = await ownedIncident(incidentId);
  const data = new FormData();
  data.set("incidentId", row.id);
  data.set("status", "resolved");
  data.set(
    "message",
    `It lasted ${formatDuration(Date.now() - row.startedAt)}.`,
  );
  await postUpdate({}, data);
}

/** Ends a maintenance window now, from a row's menu. */
export async function endMaintenanceFromMenu(
  formData: FormData,
): Promise<void> {
  await endMaintenance({}, formData);
}
