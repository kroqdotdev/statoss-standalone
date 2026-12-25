"use server";

import { serverLimits } from "@/lib/server-limits";
import { recordComponentState } from "@/lib/component-history";
import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getDrizzle, getSqlite } from "@/db";
import { incident } from "@/db/schema";
import type { ActionState } from "@/app/app/actions";
import { setState } from "@/lib/checks";
import { bumpDataVersion } from "@/lib/data-version";
import { addUpdate } from "@/lib/incidents";
import { newId } from "@/lib/ids";
import { userPage } from "@/lib/incident-ops";
import {
  parseImport,
  readIncidentSelection,
  readMonitorSelection,
  type ImportedIncident,
  type ImportedMonitor,
  type ImportResult,
} from "@/lib/import";
import { fromJsonOver, parseMonitorForm } from "@/lib/monitor-form";
import { createMonitor } from "@/lib/monitor-ops";
import { audit } from "@/lib/audit";
import { requireSession, requireTeam } from "@/lib/session";

export type ReadState = { result?: ImportResult; error?: string };

/** Step one: turn the pasted text into rows to tick. Nothing is written. */
export async function readImport(
  _prev: ReadState,
  formData: FormData,
): Promise<ReadState> {
  await requireSession();
  const parsed = parseImport(String(formData.get("text") ?? ""));
  if ("error" in parsed) return { error: parsed.error };
  if (parsed.monitors.length === 0 && parsed.incidents.length === 0)
    return { error: "That export holds nothing to import." };
  return { result: parsed };
}

/** Step two: create what was ticked. Stops at the server's limit and says so. */
export async function applyImport(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team } = await requireTeam();
  const pageId = String(formData.get("pageId") ?? "");
  const page = userPage(team.id, pageId);
  if (!page) redirect("/app");
  let monitors: ImportedMonitor[] | null = null;
  let incidents: ImportedIncident[] | null = null;
  try {
    monitors = readMonitorSelection(
      JSON.parse(String(formData.get("monitors") ?? "[]")),
    );
    incidents = readIncidentSelection(
      JSON.parse(String(formData.get("incidents") ?? "[]")),
    );
  } catch {
    monitors = null;
  }
  if (monitors === null || incidents === null)
    return {
      error: "The selection could not be read. Paste the export again.",
    };
  const db = getDrizzle();
  const limits = serverLimits();
  const now = Date.now();
  let made = 0;
  const problems: string[] = [];
  for (const row of monitors) {
    const { componentState, ...fields } = row.fields;
    const parsed = parseMonitorForm(fromJsonOver(fields, {}));
    if (parsed.error !== undefined) {
      problems.push(`${row.fields.name}: ${parsed.error}`);
      continue;
    }
    const result = createMonitor(db, page, limits, parsed.values, now);
    if ("error" in result) {
      problems.push(`${row.fields.name}: ${result.error}`);
      // The server's limit is reached; the rest would fail the same way.
      if (result.error.startsWith("This server allows")) break;
      continue;
    }
    made++;
    if (
      result.monitor.type === "component" &&
      componentState &&
      componentState !== "up"
    ) {
      setState(getSqlite(), {
        monitorId: result.monitor.id,
        status: componentState === "slow" ? "slow" : "down",
        consecutiveFails: 0,
        consecutiveSlow: 0,
        since: now,
      });
      recordComponentState(
        getDrizzle(),
        result.monitor.id,
        componentState === "slow" ? "slow" : "down",
        now,
      );
    }
  }
  let history = 0;
  for (const inc of incidents) {
    if (!Number.isFinite(inc.startedAt)) continue;
    const id = newId();
    // Imported history is over: an incident without a resolution ends now,
    // a window without a planned end ends when it was resolved, or when
    // it started, so nothing imported is shown as still in progress.
    const endsAt =
      inc.kind === "maintenance"
        ? (inc.endsAt ?? inc.resolvedAt ?? inc.startedAt)
        : inc.endsAt;
    const resolvedAt =
      inc.resolvedAt ?? (inc.kind === "incident" ? now : endsAt);
    db.insert(incident)
      .values({
        id,
        pageId: page.id,
        kind: inc.kind,
        title: inc.title.slice(0, 120),
        status: inc.kind === "maintenance" ? "completed" : "resolved",
        impact: inc.impact,
        startedAt: inc.startedAt,
        endsAt,
        resolvedAt,
        notifiedAt: now,
        remindedAt: now,
        createdAt: new Date(inc.startedAt),
        updatedAt: new Date(now),
      })
      .run();
    const updates =
      inc.updates.length > 0
        ? inc.updates
        : [{ status: "resolved", body: "Imported.", createdAt: inc.startedAt }];
    for (const u of updates)
      addUpdate(db, id, u.status, u.body.slice(0, 4000), u.createdAt);
    // addUpdate moves the status to the last update's; imported history is over.
    db.update(incident)
      .set({
        status: inc.kind === "maintenance" ? "completed" : "resolved",
        resolvedAt,
      })
      .where(eq(incident.id, id))
      .run();
    history++;
  }
  bumpDataVersion();
  if (made > 0)
    await audit(
      team.id,
      session.user,
      "import.applied",
      { type: "page", id: page.id, label: page.name },
      `${made} monitor${made === 1 ? "" : "s"}`,
    );
  revalidatePath(`/app/${page.id}`, "layout");
  const summary = [
    made > 0 ? `${made} monitor${made === 1 ? "" : "s"} added` : "",
    history > 0
      ? `${history} past incident${history === 1 ? "" : "s"} imported`
      : "",
  ]
    .filter((x) => x !== "")
    .join(", ");
  if (problems.length > 0)
    return {
      error: `${summary ? `${summary}. ` : ""}${problems.slice(0, 3).join(" ")}${problems.length > 3 ? ` And ${problems.length - 3} more.` : ""}`,
    };
  return { ok: true, message: summary ? `${summary}.` : "Nothing was ticked." };
}
