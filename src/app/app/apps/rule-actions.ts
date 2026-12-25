"use server";

import { requireTeam } from "@/lib/session";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getDrizzle } from "@/db";
import type { IssuePriority, IssueThrottle } from "@/db/schema";
import type { ActionState } from "@/app/app/actions";
import { teamApp } from "@/lib/apps";
import { audit } from "@/lib/audit";
import {
  appRule,
  createRule,
  removeRule,
  updateRule,
  type RuleInput,
} from "@/lib/issue-alerts";
import { ON_CALL_OFF, onCallOn } from "@/lib/on-call";
import { canManage } from "@/lib/teams";

/**
 * Issue alert rules' actions: added, changed and removed by the team's
 * owner and admins. The app is looked up by the team's id, and the rule by
 * its app's, so nothing of another team's is reached by its id.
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

/** The form's fields as a rule, or why they cannot be one. */
function ruleInputOf(formData: FormData): RuleInput | { error: string } {
  const text = (name: string) => String(formData.get(name) ?? "");
  const tags: Array<[string, string]> = [];
  for (const line of text("tags").split("\n")) {
    if (line.trim() === "") continue;
    const at = line.indexOf("=");
    if (at < 0) return { error: "Write each tag as name=value." };
    tags.push([line.slice(0, at), line.slice(at + 1)]);
  }
  const count = text("eventCount").trim();
  return {
    name: text("name"),
    pageId: text("pageId"),
    onNew: formData.get("onNew") === "on",
    onRegressed: formData.get("onRegressed") === "on",
    onEscalating: formData.get("onEscalating") === "on",
    eventCount: count === "" ? 0 : Number(count),
    eventMinutes: Number(text("eventMinutes") || 60),
    minPriority: (text("minPriority") || "high") as IssuePriority,
    minLevel: text("minLevel") || null,
    environments: text("environments").split(","),
    release: text("release"),
    tags,
    categories: formData.getAll("category").map(String),
    throttle: (text("throttle") || "release") as IssueThrottle,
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

function refresh(appId: string): void {
  revalidatePath(`/app/apps/${appId}`, "layout");
  revalidatePath("/app/on-call");
}

export async function addRule(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const owned = await ownedApp(formData);
  if ("error" in owned) return owned;
  const { session, team, app: a } = owned;
  const input = ruleInputOf(formData);
  if ("error" in input) return input;
  const made = createRule(getDrizzle(), a, input, Date.now());
  if ("error" in made) return made;
  await audit(
    team.id,
    session.user,
    "rule.created",
    {
      type: "issue-alert-rule",
      id: made.view.rule.id,
      label: made.view.source.name,
    },
    a.name,
  );
  refresh(a.id);
  redirect(`/app/apps/${a.id}/alerts`);
}

export async function saveRule(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const owned = await ownedApp(formData);
  if ("error" in owned) return owned;
  const { session, team, app: a } = owned;
  const db = getDrizzle();
  const view = appRule(db, a.id, String(formData.get("ruleId") ?? ""));
  if (!view) return { error: "That rule is gone." };
  const input = ruleInputOf(formData);
  if ("error" in input) return input;
  const problem = updateRule(db, a, view, input);
  if (problem) return { error: problem };
  await audit(
    team.id,
    session.user,
    "rule.changed",
    { type: "issue-alert-rule", id: view.rule.id, label: input.name.trim() },
    a.name,
  );
  refresh(a.id);
  return { ok: true, message: "Saved." };
}

export async function deleteRule(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const owned = await ownedApp(formData);
  if ("error" in owned) return owned;
  const { session, team, app: a } = owned;
  const db = getDrizzle();
  const view = appRule(db, a.id, String(formData.get("ruleId") ?? ""));
  if (!view) return { error: "That rule is gone." };
  removeRule(db, view, Date.now());
  await audit(
    team.id,
    session.user,
    "rule.removed",
    { type: "issue-alert-rule", id: view.rule.id, label: view.source.name },
    a.name,
  );
  refresh(a.id);
  redirect(`/app/apps/${a.id}/alerts`);
}

/** The same from a rule's row menu, which keeps no state: the list shows the result. */
export async function deleteRuleFromMenu(formData: FormData): Promise<void> {
  await deleteRule({}, formData);
}
