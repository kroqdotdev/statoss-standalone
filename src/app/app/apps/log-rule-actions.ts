"use server";

import { requireTeam } from "@/lib/session";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getDrizzle } from "@/db";
import type { LogAlertKind } from "@/db/schema";
import type { ActionState } from "@/app/app/actions";
import { teamApp } from "@/lib/apps";
import { audit } from "@/lib/audit";
import { clickhouse } from "@/lib/clickhouse";
import {
  appLogRule,
  cleanLogRule,
  countLines,
  createLogRule,
  refusalText,
  refusedQuery,
  removeLogRule,
  searchRefusal,
  updateLogRule,
  WINDOW_MAX,
  WINDOW_MIN,
  type LogRuleInput,
} from "@/lib/log-alerts";
import { parseLogQuery } from "@/lib/log-query";
import { ON_CALL_OFF, onCallOn } from "@/lib/on-call";
import { canManage } from "@/lib/teams";

/**
 * Log alert rules' actions: added, changed and
 * removed by the team's owner and admins, on teams with logs and on-call.
 * The app is looked up by the team's id, and the rule by its app's, so
 * nothing of another team's is reached by its id.
 */

const MANAGERS_ONLY =
  "Only the team's owner and admins can change alert rules.";

async function ownedApp(formData: FormData) {
  const signed = await requireTeam();
  if (!canManage(signed.team)) return { error: MANAGERS_ONLY } as const;
  if (!onCallOn()) return { error: ON_CALL_OFF } as const;
  const a = teamApp(
    getDrizzle(),
    signed.team.id,
    String(formData.get("appId") ?? ""),
  );
  if (!a) return { error: "That app is gone." } as const;
  return { ...signed, app: a };
}

function whole(text: string, fallback: number): number {
  const t = text.trim();
  return t === "" ? fallback : Number(t);
}

/** The form's fields as a rule. */
function ruleInputOf(formData: FormData): LogRuleInput {
  const text = (name: string) => String(formData.get(name) ?? "");
  return {
    name: text("name"),
    pageId: text("pageId"),
    query: text("query"),
    kind: (text("kind") || "match") as LogAlertKind,
    threshold: whole(text("threshold"), 1),
    windowMinutes: whole(text("windowMinutes"), 5),
    confirmMinutes: whole(text("confirmMinutes"), 0),
    recoverMinutes: whole(text("recoverMinutes"), 0),
    environments: text("environments").split(","),
    enabled: formData.get("enabled") === "on",
    routing: {
      ownRouting: formData.get("routing") === "own",
      repeatMinutes: Number(text("repeatMinutes") || 0),
      groupMinutes: Number(text("groupMinutes") || 0),
      destinationIds: formData.getAll("destination").map(String),
      memberIds: formData.getAll("member").map(String),
    },
    paging: text("paging") || "none",
  };
}

/**
 * Why the rule cannot be saved as it is, the form's own problems first,
 * then a search ClickHouse refuses; null when it can.
 */
async function refusedSearch(input: LogRuleInput): Promise<string | null> {
  const clean = cleanLogRule(input);
  if ("error" in clean) return clean.error;
  return searchRefusal(clickhouse(), clean.query);
}

function refresh(appId: string): void {
  revalidatePath(`/app/apps/${appId}`, "layout");
}

const target = (id: string, label: string) => ({
  type: "log-alert-rule",
  id,
  label,
});

export async function addLogRule(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const owned = await ownedApp(formData);
  if ("error" in owned) return owned;
  const { session, team, app: a } = owned;
  const input = ruleInputOf(formData);
  const refused = await refusedSearch(input);
  if (refused) return { error: refused };
  const made = createLogRule(getDrizzle(), a, input, Date.now());
  if ("error" in made) return made;
  await audit(
    team.id,
    session.user,
    "log-rule.created",
    target(made.view.rule.id, made.view.source.name),
    a.name,
  );
  refresh(a.id);
  redirect(`/app/apps/${a.id}/alerts`);
}

export async function saveLogRule(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const owned = await ownedApp(formData);
  if ("error" in owned) return owned;
  const { session, team, app: a } = owned;
  const db = getDrizzle();
  const view = appLogRule(db, a.id, String(formData.get("ruleId") ?? ""));
  if (!view) return { error: "That rule is gone." };
  const input = ruleInputOf(formData);
  const refused = await refusedSearch(input);
  if (refused) return { error: refused };
  const problem = updateLogRule(db, a, view, input, Date.now());
  if (problem) return { error: problem };
  await audit(
    team.id,
    session.user,
    "log-rule.changed",
    target(view.rule.id, input.name.trim()),
    a.name,
  );
  refresh(a.id);
  return { ok: true, message: "Saved." };
}

export async function deleteLogRule(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const owned = await ownedApp(formData);
  if ("error" in owned) return owned;
  const { session, team, app: a } = owned;
  const db = getDrizzle();
  const view = appLogRule(db, a.id, String(formData.get("ruleId") ?? ""));
  if (!view) return { error: "That rule is gone." };
  removeLogRule(db, view, Date.now());
  await audit(
    team.id,
    session.user,
    "log-rule.removed",
    target(view.rule.id, view.source.name),
    a.name,
  );
  refresh(a.id);
  redirect(`/app/apps/${a.id}/alerts`);
}

export interface PreviewState extends ActionState {
  /** Lines the search finds in the window, up to now. */
  count?: number;
}

/**
 * How many of the app's lines the form's search, window and environments
 * find now: the rule form's preview. Reads only; the app is the team's.
 */
export async function previewLogRule(
  _prev: PreviewState,
  formData: FormData,
): Promise<PreviewState> {
  const owned = await ownedApp(formData);
  if ("error" in owned) return owned;
  const input = ruleInputOf(formData);
  const parsed = parseLogQuery(input.query.trim());
  if (!parsed.ok) return { error: parsed.error };
  const minutes = input.windowMinutes;
  if (
    !Number.isInteger(minutes) ||
    minutes < WINDOW_MIN ||
    minutes > WINDOW_MAX
  )
    return {
      error: `The window is ${WINDOW_MIN} to ${WINDOW_MAX.toLocaleString("en")} minutes.`,
    };
  const ch = clickhouse();
  if (!ch) return { error: "Errors and logs are off on this server." };
  try {
    const count = await countLines(
      ch,
      {
        appNum: owned.app.num,
        query: parsed.query,
        environments: [
          ...new Set(input.environments.map((e) => e.trim()).filter(Boolean)),
        ],
        windowMinutes: minutes,
      },
      Date.now(),
    );
    return { ok: true, count };
  } catch (err) {
    if (refusedQuery(err))
      return { error: `Logs cannot run this search: ${refusalText(err)}.` };
    console.error("[log-alerts] preview not counted", err);
    return { error: "Logs are not available right now." };
  }
}

/** The same from a rule's row menu, which keeps no state: the list shows the result. */
export async function deleteLogRuleFromMenu(formData: FormData): Promise<void> {
  await deleteLogRule({}, formData);
}
