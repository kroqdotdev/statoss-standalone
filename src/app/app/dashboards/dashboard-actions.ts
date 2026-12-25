"use server";

import { requireTeam } from "@/lib/session";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getDrizzle } from "@/db";
import type { ActionState } from "@/app/app/actions";
import { audit } from "@/lib/audit";
import * as dashboards from "@/lib/dashboards";

/**
 * The team's own dashboards and their widgets,
 * made and changed by anyone on the team. A dashboard is looked up by the
 * team's id and a widget through its dashboard's, so nothing of another
 * team's is reached by its id.
 */

const text = (formData: FormData, name: string) =>
  String(formData.get(name) ?? "");

/** The widget form's fields as a widget. */
function widgetInputOf(formData: FormData): dashboards.WidgetInput {
  const keys = formData.getAll("fieldKey").map(String);
  const values = formData.getAll("fieldValue").map(String);
  const fields = keys
    .map((key, i) => ({ key: key.trim(), value: (values[i] ?? "").trim() }))
    .filter((f) => f.key !== "" && f.value !== "");
  return {
    kind: text(formData, "kind"),
    title: text(formData, "title"),
    width: text(formData, "width") || "half",
    body: text(formData, "body"),
    query: {
      apps: formData.getAll("app").map(String),
      measure: text(formData, "measure") || "events",
      groupBy: text(formData, "groupBy") || "none",
      field: text(formData, "field") || null,
      levels: formData.getAll("level").map(String),
      categories: formData.getAll("category").map(String),
      fields,
      text: text(formData, "text").trim(),
      search: text(formData, "search").trim(),
    },
  };
}

function refresh(dashboardId?: string): void {
  revalidatePath("/app/dashboards");
  if (dashboardId) revalidatePath(`/app/dashboards/${dashboardId}`);
}

const label = (d: { id: string; name: string }) => ({
  type: "dashboard",
  id: d.id,
  label: d.name,
});

export async function newDashboard(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team } = await requireTeam();
  const made = dashboards.createDashboard(
    getDrizzle(),
    team.id,
    session.user.id,
    text(formData, "name"),
    Date.now(),
  );
  if ("error" in made) return made;
  await audit(
    team.id,
    session.user,
    "dashboard.created",
    label(made.dashboard),
  );
  refresh();
  redirect(`/app/dashboards/${made.dashboard.id}`);
}

export async function renameDashboard(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team } = await requireTeam();
  const done = dashboards.renameDashboard(
    getDrizzle(),
    team.id,
    text(formData, "dashboardId"),
    text(formData, "name"),
    Date.now(),
  );
  if ("error" in done) return done;
  await audit(
    team.id,
    session.user,
    "dashboard.changed",
    label(done.dashboard),
    "Renamed it",
  );
  refresh(done.dashboard.id);
  return { ok: true };
}

export async function deleteDashboard(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team } = await requireTeam();
  const done = dashboards.removeDashboard(
    getDrizzle(),
    team.id,
    text(formData, "dashboardId"),
  );
  if ("error" in done) return done;
  await audit(
    team.id,
    session.user,
    "dashboard.removed",
    label(done.dashboard),
  );
  refresh(done.dashboard.id);
  redirect("/app/dashboards");
}

/** The same from a row's menu on the index, which stays where it is. */
export async function deleteDashboardFromMenu(
  formData: FormData,
): Promise<void> {
  await deleteDashboard({}, formData);
}

export async function addWidget(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team } = await requireTeam();
  const db = getDrizzle();
  const done = dashboards.addWidget(
    db,
    team.id,
    text(formData, "dashboardId"),
    widgetInputOf(formData),
    Date.now(),
  );
  if ("error" in done) return done;
  await audit(
    team.id,
    session.user,
    "dashboard.changed",
    label(done.dashboard),
    `Added the widget ${dashboards.widgetTitle(done.widget, dashboards.widgetQuery(done.widget))}`,
  );
  refresh(done.dashboard.id);
  return { ok: true, message: "Added." };
}

export async function saveWidget(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team } = await requireTeam();
  const done = dashboards.changeWidget(
    getDrizzle(),
    team.id,
    text(formData, "widgetId"),
    widgetInputOf(formData),
    Date.now(),
  );
  if ("error" in done) return done;
  await audit(
    team.id,
    session.user,
    "dashboard.changed",
    label(done.dashboard),
    `Changed the widget ${dashboards.widgetTitle(done.widget, dashboards.widgetQuery(done.widget))}`,
  );
  refresh(done.dashboard.id);
  return { ok: true };
}

export async function moveWidget(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team } = await requireTeam();
  const done = dashboards.moveWidget(
    getDrizzle(),
    team.id,
    text(formData, "widgetId"),
    text(formData, "direction") === "up" ? "up" : "down",
    Date.now(),
  );
  if ("error" in done) return done;
  if (done.moved) {
    await audit(
      team.id,
      session.user,
      "dashboard.changed",
      label(done.dashboard),
      `Moved the widget ${dashboards.widgetTitle(done.widget, dashboards.widgetQuery(done.widget))}`,
    );
    refresh(done.dashboard.id);
  }
  return { ok: true };
}

export async function deleteWidget(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team } = await requireTeam();
  const done = dashboards.removeWidget(
    getDrizzle(),
    team.id,
    text(formData, "widgetId"),
    Date.now(),
  );
  if ("error" in done) return done;
  await audit(
    team.id,
    session.user,
    "dashboard.changed",
    label(done.dashboard),
    `Removed the widget ${dashboards.widgetTitle(done.widget, dashboards.widgetQuery(done.widget))}`,
  );
  refresh(done.dashboard.id);
  return { ok: true };
}

/**
 * Explore's search as a bar widget by level, on one of the team's
 * dashboards or a new one named in the form; then opens it.
 */
export async function addSearchToDashboard(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team } = await requireTeam();
  const db = getDrizzle();
  let raw: unknown;
  try {
    raw = JSON.parse(text(formData, "query"));
  } catch {
    return { error: "That search does not read." };
  }
  const input: dashboards.WidgetInput = {
    kind: "bar",
    title: text(formData, "title"),
    width: "full",
    body: "",
    query: { ...(raw as object), groupBy: "level", field: null },
  };
  const checked = dashboards.cleanWidget(db, team.id, input);
  if ("error" in checked) return checked;
  const dashboardId = text(formData, "dashboardId");
  const now = Date.now();
  let target: { id: string; name: string };
  let made = false;
  if (dashboardId) {
    const d = dashboards.teamDashboard(db, team.id, dashboardId);
    if (!d) return { error: "That dashboard is gone." };
    target = d;
  } else {
    const created = dashboards.createDashboard(
      db,
      team.id,
      session.user.id,
      text(formData, "name"),
      now,
    );
    if ("error" in created) return created;
    target = created.dashboard;
    made = true;
  }
  const done = dashboards.addWidget(db, team.id, target.id, input, now);
  if ("error" in done) {
    // A dashboard made for a widget that cannot go on it is not kept.
    if (made) dashboards.removeDashboard(db, team.id, target.id);
    return done;
  }
  if (made)
    await audit(team.id, session.user, "dashboard.created", label(target));
  await audit(
    team.id,
    session.user,
    "dashboard.changed",
    label(target),
    `Added the widget ${dashboards.widgetTitle(done.widget, dashboards.widgetQuery(done.widget))}`,
  );
  refresh(target.id);
  redirect(`/app/dashboards/${target.id}`);
}
