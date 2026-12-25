"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { notFound, redirect } from "next/navigation";
import { after } from "next/server";
import { getDrizzle } from "@/db";
import { alertDestination, schedule, statusPage } from "@/db/schema";
import type { ActionState } from "@/app/app/actions";
import { rateLimited } from "@/lib/api";
import { audit } from "@/lib/audit";
import { cancelCover, requestCover, takeCover } from "@/lib/cover";
import { tellCoverAsked, tellCoverTaken } from "@/lib/on-call-notices";
import { setPersonZone } from "@/lib/on-call-load";
import {
  linkGroup,
  removeWorkspace,
  syncGroup,
  teamWorkspace,
  unlinkGroup,
} from "@/lib/slack-groups";
import { sendAlerts, type AlertEvent } from "@/lib/alerts";
import { env } from "@/lib/env";
import {
  createPolicy,
  deletePolicy,
  savePolicy,
  setPagePolicy,
  teamPolicy,
  type Target,
} from "@/lib/escalation";
import {
  applyPlan,
  ImportError,
  readPlan,
  type ImportOutcome,
  type ImportPlan,
} from "@/lib/oncall-import";
import { ACK_TIMEOUT_CHOICES, ON_CALL_OFF, onCallOn } from "@/lib/on-call";
import { intakeUrls } from "@/lib/on-call-views";
import {
  addContactMethod,
  calendarTokenOf,
  newCalendarToken,
  personDestination,
  removeContactMethod,
  setNotificationRules,
  type Rule,
} from "@/lib/people";
import {
  addLayer,
  addOverride,
  createSchedule,
  deleteSchedule,
  parseWall,
  removeLayer,
  removeOverride,
  findOverride,
  teamSchedule,
  updateLayer,
  whoIsOnCall,
  updateSchedule,
  type LayerInput,
} from "@/lib/schedules";
import { requireTeam } from "@/lib/session";
import { canManage, teamMembers } from "@/lib/teams";

/**
 * On-call's own actions: schedules, escalation policies and each person's
 * ways to be reached. Each one checks that on-call is on, and looks things
 * up by the team's id, so nothing of another team's is reached by its id.
 */

const ONLY_YOURSELF = "Only owners and admins can change someone else's cover.";
const MANAGERS_ONLY =
  "Only the team's owner and admins can change schedules and escalation.";

async function onCallTeam() {
  const signed = await requireTeam();
  if (!onCallOn()) notFound();
  return signed;
}

function refresh(): void {
  revalidatePath("/app/on-call", "layout");
}

function text(formData: FormData, name: string): string {
  const v = formData.get(name);
  return typeof v === "string" ? v : "";
}

// ---------------------------------------------------------------------------
// Schedules.

export async function newSchedule(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team } = await onCallTeam();
  if (!onCallOn()) return { error: ON_CALL_OFF };
  if (!canManage(team)) return { error: MANAGERS_ONLY };
  const made = createSchedule(
    getDrizzle(),
    team.id,
    { name: text(formData, "name"), timeZone: text(formData, "timeZone") },
    Date.now(),
  );
  if ("error" in made) return { error: made.error };
  await audit(team.id, session.user, "schedule.created", {
    type: "schedule",
    id: made.schedule.id,
    label: made.schedule.name,
  });
  refresh();
  redirect(`/app/on-call/schedules/${made.schedule.id}`);
}

async function ownedSchedule(formData: FormData, managers = true) {
  const signed = await onCallTeam();
  if (!onCallOn()) return { error: ON_CALL_OFF } as const;
  if (managers && !canManage(signed.team))
    return { error: MANAGERS_ONLY } as const;
  const s = teamSchedule(
    getDrizzle(),
    signed.team.id,
    text(formData, "scheduleId"),
  );
  if (!s) return { error: "That schedule is gone." } as const;
  return { ...signed, schedule: s };
}

export async function saveSchedule(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const owned = await ownedSchedule(formData);
  if ("error" in owned) return { error: owned.error };
  const problem = updateSchedule(getDrizzle(), owned.schedule, {
    name: text(formData, "name"),
    timeZone: text(formData, "timeZone"),
  });
  if (problem) return { error: problem };
  await audit(owned.team.id, owned.session.user, "schedule.changed", {
    type: "schedule",
    id: owned.schedule.id,
    label: text(formData, "name").trim(),
  });
  refresh();
  return { ok: true };
}

export async function removeSchedule(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const owned = await ownedSchedule(formData);
  if ("error" in owned) return { error: owned.error };
  deleteSchedule(getDrizzle(), owned.schedule);
  await audit(owned.team.id, owned.session.user, "schedule.removed", {
    type: "schedule",
    id: owned.schedule.id,
    label: owned.schedule.name,
  });
  refresh();
  redirect("/app/on-call/schedules");
}

/** The same from a row's menu, which keeps no state: the list shows the result. */
export async function removeScheduleFromMenu(
  formData: FormData,
): Promise<void> {
  await removeSchedule({}, formData);
}

/** A rotation from its form; times are on the schedule's own clock. */
function layerInput(formData: FormData, zone: string): LayerInput | string {
  const startsAt = parseWall(text(formData, "start"), zone);
  if (Number.isNaN(startsAt)) return "Set when the first turn starts.";
  const endText = text(formData, "end").trim();
  const endsAt = endText === "" ? null : parseWall(endText, zone);
  if (endsAt !== null && Number.isNaN(endsAt))
    return "Set when it ends, or leave it empty.";
  const restricted = formData.get("restricted") === "on";
  return {
    name: text(formData, "name"),
    unit: text(formData, "unit"),
    length: Number(text(formData, "length")),
    startsAt,
    endsAt,
    members: formData
      .getAll("member")
      .filter((m): m is string => typeof m === "string"),
    restriction: restricted
      ? {
          days: formData.getAll("day").map((d) => Number(d)),
          start: text(formData, "from"),
          end: text(formData, "to"),
        }
      : null,
  };
}

export async function saveLayer(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const owned = await ownedSchedule(formData);
  if ("error" in owned) return { error: owned.error };
  const input = layerInput(formData, owned.schedule.timeZone);
  if (typeof input === "string") return { error: input };
  const layerId = text(formData, "layerId");
  const db = getDrizzle();
  if (layerId === "") {
    const made = addLayer(db, owned.schedule, input);
    if ("error" in made) return { error: made.error };
  } else {
    const problem = updateLayer(db, owned.schedule, layerId, input);
    if (problem) return { error: problem };
  }
  await audit(owned.team.id, owned.session.user, "schedule.changed", {
    type: "schedule",
    id: owned.schedule.id,
    label: owned.schedule.name,
  });
  refresh();
  return { ok: true, message: layerId === "" ? "Added." : "Saved." };
}

export async function deleteLayer(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const owned = await ownedSchedule(formData);
  if ("error" in owned) return { error: owned.error };
  removeLayer(getDrizzle(), owned.schedule, text(formData, "layerId"));
  await audit(owned.team.id, owned.session.user, "schedule.changed", {
    type: "schedule",
    id: owned.schedule.id,
    label: owned.schedule.name,
  });
  refresh();
  return { ok: true, message: "Removed." };
}

export async function deleteLayerFromMenu(formData: FormData): Promise<void> {
  await deleteLayer({}, formData);
}

/** Anyone in the team can cover a shift themselves; managers can put anyone on. */
export async function newOverride(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const owned = await ownedSchedule(formData, false);
  if ("error" in owned) return { error: owned.error };
  if (
    !canManage(owned.team) &&
    text(formData, "userId") !== owned.session.user.id
  )
    return { error: ONLY_YOURSELF };
  const zone = owned.schedule.timeZone;
  const made = addOverride(
    getDrizzle(),
    owned.schedule,
    {
      userId: text(formData, "userId"),
      startsAt: parseWall(text(formData, "start"), zone),
      endsAt: parseWall(text(formData, "end"), zone),
    },
    Date.now(),
  );
  if ("error" in made) return { error: made.error };
  await audit(owned.team.id, owned.session.user, "override.added", {
    type: "schedule",
    id: owned.schedule.id,
    label: owned.schedule.name,
  });
  refresh();
  return { ok: true, message: "Added." };
}

/** Asks the schedule's people to cover a stretch of the asker's time. */
export async function askCover(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const owned = await ownedSchedule(formData, false);
  if ("error" in owned) return { error: owned.error };
  const db = getDrizzle();
  const now = Date.now();
  // Each request mails the schedule's people.
  if (
    rateLimited(`cover:${owned.session.user.id}`, now, 1, {
      limit: 20,
      windowMs: 60 * 60_000,
    })
  )
    return { error: "That is a lot of requests. Try again in an hour." };
  const zone = owned.schedule.timeZone;
  const made = requestCover(
    db,
    owned.schedule,
    owned.session.user.id,
    {
      startsAt: parseWall(text(formData, "start"), zone),
      endsAt: parseWall(text(formData, "end"), zone),
      note: text(formData, "note"),
    },
    now,
  );
  if ("error" in made) return { error: made.error };
  const s = owned.schedule;
  after(() => tellCoverAsked(db, s, made.request, now));
  await audit(owned.team.id, owned.session.user, "cover.requested", {
    type: "schedule",
    id: s.id,
    label: s.name,
  });
  refresh();
  return { ok: true, message: "Asked. The schedule's people were told." };
}

/** Takes someone's request: the first to press gets the override. */
export async function takeShift(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const owned = await ownedSchedule(formData, false);
  if ("error" in owned) return { error: owned.error };
  const db = getDrizzle();
  const now = Date.now();
  const taken = takeCover(
    db,
    owned.schedule,
    text(formData, "requestId"),
    owned.session.user.id,
    now,
  );
  if ("error" in taken) {
    refresh();
    return { error: taken.error };
  }
  const s = owned.schedule;
  after(() => tellCoverTaken(db, s, taken.request, now));
  await audit(owned.team.id, owned.session.user, "cover.taken", {
    type: "schedule",
    id: s.id,
    label: s.name,
  });
  refresh();
  return { ok: true, message: "It is yours." };
}

export async function takeShiftFromMenu(formData: FormData): Promise<void> {
  await takeShift({}, formData);
}

export async function withdrawCover(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const owned = await ownedSchedule(formData, false);
  if ("error" in owned) return { error: owned.error };
  const problem = cancelCover(
    getDrizzle(),
    owned.schedule,
    text(formData, "requestId"),
    { userId: owned.session.user.id, manager: canManage(owned.team) },
    Date.now(),
  );
  if (problem) return { error: problem };
  await audit(owned.team.id, owned.session.user, "cover.cancelled", {
    type: "schedule",
    id: owned.schedule.id,
    label: owned.schedule.name,
  });
  refresh();
  return { ok: true, message: "Withdrawn." };
}

export async function withdrawCoverFromMenu(formData: FormData): Promise<void> {
  await withdrawCover({}, formData);
}

/** The Slack channel a schedule tells of handoffs and cover requests. */
export async function saveScheduleSlack(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const owned = await ownedSchedule(formData);
  if ("error" in owned) return { error: owned.error };
  const db = getDrizzle();
  const id = text(formData, "destinationId");
  if (
    id !== "" &&
    !db
      .select({ id: alertDestination.id })
      .from(alertDestination)
      .where(
        and(
          eq(alertDestination.id, id),
          eq(alertDestination.userId, owned.team.id),
          eq(alertDestination.kind, "slack"),
        ),
      )
      .get()
  )
    return { error: "Pick one of the team's Slack channels." };
  db.update(schedule)
    .set({ slackDestinationId: id === "" ? null : id })
    .where(eq(schedule.id, owned.schedule.id))
    .run();
  await audit(owned.team.id, owned.session.user, "schedule.changed", {
    type: "schedule",
    id: owned.schedule.id,
    label: owned.schedule.name,
  });
  refresh();
  return { ok: true };
}

/** Gives a schedule a Slack user group kept to whoever is on call. */
export async function saveSlackGroup(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const owned = await ownedSchedule(formData);
  if ("error" in owned) return { error: owned.error };
  const db = getDrizzle();
  const ws = teamWorkspace(db, owned.team.id, text(formData, "workspaceId"));
  if (!ws) return { error: "Connect a Slack workspace first." };
  const problem = await linkGroup(
    db,
    owned.schedule,
    ws,
    text(formData, "handle"),
  ).catch((err: unknown) => {
    console.error("[slack] linking a group failed", err);
    return "Slack did not answer. Try again.";
  });
  if (problem) return { error: problem };
  const s = teamSchedule(db, owned.team.id, owned.schedule.id);
  // Filled at once rather than on the next tick.
  if (s) await syncGroup(db, s, whoIsOnCall(db, s, Date.now()), Date.now());
  await audit(owned.team.id, owned.session.user, "schedule.changed", {
    type: "schedule",
    id: owned.schedule.id,
    label: owned.schedule.name,
  });
  refresh();
  return { ok: true, message: "Linked." };
}

export async function removeSlackGroup(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const owned = await ownedSchedule(formData);
  if ("error" in owned) return { error: owned.error };
  unlinkGroup(getDrizzle(), owned.schedule);
  await audit(owned.team.id, owned.session.user, "schedule.changed", {
    type: "schedule",
    id: owned.schedule.id,
    label: owned.schedule.name,
  });
  refresh();
  return { ok: true, message: "Unlinked. The group stays in Slack as it is." };
}

/** Forgets a connected Slack workspace; its schedules' groups stop being kept. */
export async function removeSlackWorkspace(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team } = await onCallTeam();
  if (!canManage(team)) return { error: MANAGERS_ONLY };
  const db = getDrizzle();
  const ws = teamWorkspace(db, team.id, text(formData, "workspaceId"));
  if (!ws) return { error: "That workspace is gone." };
  removeWorkspace(db, ws);
  await audit(team.id, session.user, "slack.removed", {
    type: "slack-workspace",
    id: ws.id,
    label: ws.name,
  });
  refresh();
  return { ok: true, message: "Removed." };
}

/** The time zone a person's working, evening and sleeping hours are read in. */
export async function savePersonZone(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session } = await onCallTeam();
  const problem = setPersonZone(
    getDrizzle(),
    session.user.id,
    text(formData, "timeZone"),
  );
  if (problem) return { error: problem };
  refresh();
  return { ok: true };
}

export async function deleteOverride(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const owned = await ownedSchedule(formData, false);
  if ("error" in owned) return { error: owned.error };
  const db = getDrizzle();
  const o = findOverride(db, owned.schedule, text(formData, "overrideId"));
  if (!o) return { error: "That override is gone." };
  if (!canManage(owned.team) && o.userId !== owned.session.user.id)
    return { error: ONLY_YOURSELF };
  removeOverride(db, owned.schedule, o.id);
  await audit(owned.team.id, owned.session.user, "override.removed", {
    type: "schedule",
    id: owned.schedule.id,
    label: owned.schedule.name,
  });
  refresh();
  return { ok: true, message: "Removed." };
}

export async function deleteOverrideFromMenu(
  formData: FormData,
): Promise<void> {
  await deleteOverride({}, formData);
}

// ---------------------------------------------------------------------------
// Escalation policies.

export async function newPolicy(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team } = await onCallTeam();
  if (!onCallOn()) return { error: ON_CALL_OFF };
  if (!canManage(team)) return { error: MANAGERS_ONLY };
  const made = createPolicy(
    getDrizzle(),
    team.id,
    { name: text(formData, "name") },
    Date.now(),
  );
  if ("error" in made) return { error: made.error };
  await audit(team.id, session.user, "policy.created", {
    type: "policy",
    id: made.policy.id,
    label: made.policy.name,
  });
  refresh();
  redirect(`/app/on-call/escalation/${made.policy.id}`);
}

async function ownedPolicy(formData: FormData) {
  const signed = await onCallTeam();
  if (!onCallOn()) return { error: ON_CALL_OFF } as const;
  if (!canManage(signed.team)) return { error: MANAGERS_ONLY } as const;
  const policy = teamPolicy(
    getDrizzle(),
    signed.team.id,
    text(formData, "policyId"),
  );
  if (!policy) return { error: "That policy is gone." } as const;
  return { ...signed, policy };
}

/** Levels come as JSON from the editor: [{delayMinutes, targets}]. */
function readLevels(
  json: string,
): Array<{ delayMinutes: number; targets: Target[] }> | null {
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!Array.isArray(parsed)) return null;
    const out: Array<{ delayMinutes: number; targets: Target[] }> = [];
    for (const l of parsed) {
      if (typeof l !== "object" || l === null) return null;
      const { delayMinutes, targets } = l as Record<string, unknown>;
      if (typeof delayMinutes !== "number" || !Array.isArray(targets))
        return null;
      const ts: Target[] = [];
      for (const t of targets) {
        if (typeof t !== "object" || t === null) return null;
        const { kind, id } = t as Record<string, unknown>;
        if ((kind !== "user" && kind !== "schedule") || typeof id !== "string")
          return null;
        ts.push({ kind, id });
      }
      out.push({ delayMinutes, targets: ts });
    }
    return out;
  } catch {
    return null;
  }
}

export async function savePolicyLevels(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const owned = await ownedPolicy(formData);
  if ("error" in owned) return { error: owned.error };
  const levels = readLevels(text(formData, "levels"));
  if (!levels) return { error: "Add a level with someone on it." };
  const problem = savePolicy(getDrizzle(), owned.policy, {
    name: text(formData, "name"),
    repeat: Number(text(formData, "repeat")),
    levels,
  });
  if (problem) return { error: problem };
  await audit(owned.team.id, owned.session.user, "policy.changed", {
    type: "policy",
    id: owned.policy.id,
    label: text(formData, "name").trim(),
  });
  refresh();
  return { ok: true };
}

export async function removePolicy(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const owned = await ownedPolicy(formData);
  if ("error" in owned) return { error: owned.error };
  deletePolicy(getDrizzle(), owned.policy);
  await audit(owned.team.id, owned.session.user, "policy.removed", {
    type: "policy",
    id: owned.policy.id,
    label: owned.policy.name,
  });
  refresh();
  revalidatePath("/app", "layout");
  redirect("/app/on-call/escalation");
}

export async function removePolicyFromMenu(formData: FormData): Promise<void> {
  await removePolicy({}, formData);
}

/** Which policy pages people for a page's alerts. */
export async function savePagePolicy(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team } = await onCallTeam();
  if (!onCallOn()) return { error: ON_CALL_OFF };
  if (!canManage(team)) return { error: MANAGERS_ONLY };
  const db = getDrizzle();
  const page = db
    .select({
      id: statusPage.id,
      userId: statusPage.userId,
      name: statusPage.name,
    })
    .from(statusPage)
    .where(
      and(
        eq(statusPage.id, text(formData, "pageId")),
        eq(statusPage.userId, team.id),
      ),
    )
    .get();
  if (!page) redirect("/app");
  const policyId = text(formData, "policyId");
  const problem = setPagePolicy(db, page, policyId === "" ? null : policyId);
  if (problem) return { error: problem };
  await audit(team.id, session.user, "paging.changed", {
    type: "page",
    id: page.id,
    label: page.name,
  });
  revalidatePath(`/app/${page.id}`, "layout");
  return { ok: true };
}

/** How long acknowledgements last on a page's alerts. */
export async function savePageAcks(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team } = await onCallTeam();
  if (!canManage(team))
    return { error: "Only the team's owner and admins can change this." };
  const minutes = Number(text(formData, "ackTimeoutMinutes"));
  if (!(ACK_TIMEOUT_CHOICES as readonly number[]).includes(minutes))
    return { error: "Pick how long an acknowledgement lasts." };
  const db = getDrizzle();
  const page = db
    .select({ id: statusPage.id, name: statusPage.name })
    .from(statusPage)
    .where(
      and(
        eq(statusPage.id, text(formData, "pageId")),
        eq(statusPage.userId, team.id),
      ),
    )
    .get();
  if (!page) redirect("/app");
  db.update(statusPage)
    .set({ ackTimeoutMinutes: minutes })
    .where(eq(statusPage.id, page.id))
    .run();
  await audit(team.id, session.user, "paging.changed", {
    type: "page",
    id: page.id,
    label: page.name,
  });
  revalidatePath(`/app/${page.id}`, "layout");
  return { ok: true };
}

// ---------------------------------------------------------------------------
// The person's own: ways to reach them, when each is used, their calendar.

async function person() {
  const signed = await onCallTeam();
  if (!onCallOn()) return { error: ON_CALL_OFF } as const;
  return signed;
}

export async function addWay(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const me = await person();
  if ("error" in me) return { error: me.error };
  const made = addContactMethod(
    getDrizzle(),
    me.session.user.id,
    text(formData, "kind"),
    (name) => formData.get(name),
    Date.now(),
  );
  if ("error" in made) return { error: made.error };
  refresh();
  return { ok: true, message: "Added." };
}

/** A person's ways are theirs to remove, even with on-call off. */
export async function removeWay(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session } = await requireTeam();
  if (
    !removeContactMethod(
      getDrizzle(),
      session.user.id,
      text(formData, "methodId"),
    )
  )
    return { error: "That way is gone." };
  refresh();
  return { ok: true, message: "Removed." };
}

const TESTS = { limit: 5, windowMs: 10 * 60_000 };

/** Sends a sample page through one of the person's ways. */
export async function testWay(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const me = await person();
  if ("error" in me) return { error: me.error };
  const now = Date.now();
  if (rateLimited(`test-way:${me.session.user.id}`, now, 1, TESTS))
    return { error: "Too many tests in a row. Try again in a few minutes." };
  const to = personDestination(
    getDrizzle(),
    me.session.user.id,
    text(formData, "methodId"),
  );
  if (!to) return { error: "That way is gone." };
  const event: AlertEvent = {
    kind: "test",
    page: "On-call",
    monitor: "Test",
    monitorId: "test",
    url: "",
    pageUrl: env.appUrl,
    dashboardUrl: `${env.appUrl.replace(/\/$/, "")}/app/account/paging`,
    now,
  };
  const [result] = await sendAlerts([to], event);
  return result?.ok
    ? { ok: true, message: "Sent." }
    : { error: result?.error ?? "It did not go through." };
}

export async function saveRules(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const me = await person();
  if ("error" in me) return { error: me.error };
  const methods = formData.getAll("method").map(String);
  const delays = formData.getAll("delay").map((d) => Number(d));
  const rules: Rule[] = methods.map((method, i) => ({
    method,
    delayMinutes: delays[i] ?? NaN,
  }));
  const problem = setNotificationRules(getDrizzle(), me.session.user.id, rules);
  if (problem) return { error: problem };
  refresh();
  return { ok: true };
}

export async function newCalendarLink(): Promise<ActionState> {
  const me = await person();
  if ("error" in me) return { error: me.error };
  const fresh = !calendarTokenOf(getDrizzle(), me.session.user.id);
  newCalendarToken(getDrizzle(), me.session.user.id);
  refresh();
  return {
    ok: true,
    message: fresh ? "Made." : "The old link stopped working.",
  };
}

// ---------------------------------------------------------------------------
// Importing from PagerDuty or Opsgenie.

export interface ImportView {
  imported: boolean;
  outcome: ImportOutcome;
  pageId: string;
  /** Where each kind of sender now sends. */
  send: { pagerduty: string; pagerdutyV1: string; opsgenie: string };
}

export interface ImportState extends ActionState {
  view?: ImportView;
}

const IMPORTS = { limit: 10, windowMs: 10 * 60_000 };

/**
 * Previews or makes an import (`act`): reads the account with the key the
 * form carries, which is used for this request and never kept, and makes
 * its schedules, policies and sources, the sources on the page picked.
 */
export async function importOnCall(
  _prev: ImportState,
  formData: FormData,
): Promise<ImportState> {
  const { session, team } = await onCallTeam();
  if (!onCallOn()) return { error: ON_CALL_OFF };
  if (!canManage(team)) return { error: MANAGERS_ONLY };
  const db = getDrizzle();
  const page = db
    .select({ id: statusPage.id, userId: statusPage.userId })
    .from(statusPage)
    .where(
      and(
        eq(statusPage.id, text(formData, "pageId")),
        eq(statusPage.userId, team.id),
      ),
    )
    .get();
  if (!page) redirect("/app");
  const provider = text(formData, "provider");
  if (provider !== "pagerduty" && provider !== "opsgenie")
    return { error: "Pick PagerDuty or Opsgenie." };
  const key = text(formData, "key").trim();
  if (key === "" || key.length > 200)
    return { error: "Paste a read-only API key." };
  const now = Date.now();
  if (rateLimited(`import:${team.id}`, now, 1, IMPORTS))
    return { error: "Too many imports in a row. Try again in a few minutes." };
  const imported = text(formData, "act") === "import";
  let plan: ImportPlan;
  try {
    plan = await readPlan({
      provider,
      key,
      eu: text(formData, "region") === "eu",
      team: teamMembers(db, team.id).map((m) => ({
        userId: m.userId,
        email: m.email,
      })),
      now,
    });
  } catch (err) {
    if (err instanceof ImportError) return { error: err.message };
    console.error("[import] read failed", err);
    return { error: "The import failed. Try again." };
  }
  const outcome = applyPlan(db, team, page, plan, now, !imported);
  if (imported) {
    await audit(team.id, session.user, "oncall.imported", {
      type: "import",
      label: provider === "pagerduty" ? "PagerDuty" : "Opsgenie",
    });
    refresh();
    revalidatePath(`/app/${page.id}`, "layout");
  }
  const urls = intakeUrls();
  return {
    ok: true,
    message: imported ? "Imported." : undefined,
    view: {
      imported,
      pageId: page.id,
      // A preview shows no keys: new ones are rolled back, kept ones need
      // not leave the server until the import.
      outcome: imported
        ? outcome
        : {
            ...outcome,
            sources: outcome.sources.map((s) => ({ ...s, key: "" })),
          },
      send: {
        pagerduty: urls.pagerduty,
        pagerdutyV1: urls.pagerdutyV1,
        opsgenie: urls.opsgenieBase,
      },
    },
  };
}
