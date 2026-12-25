import { and, asc, count, desc, eq, gt, lt, sql } from "drizzle-orm";
import type { Db } from "@/db";
import {
  dashboard,
  dashboardWidget,
  WIDGET_KINDS,
  WIDGET_WIDTHS,
  type Dashboard,
  type DashboardWidget,
  type WidgetKind,
  type WidgetWidth,
} from "@/db/schema";
import { newId } from "./ids";
import {
  GROUP_NAMES,
  MEASURE_NAMES,
  WidgetError,
  readWidgetQuery,
  widgetApps,
  type WidgetQuery,
} from "./widgets";

/**
 * The team's own dashboards and their widgets.
 * Everything is looked up by the team's id, so nothing of another team's
 * is reached by its id. Anyone on the team may make and change them.
 */

export const DASHBOARDS_MAX = 50;
export const WIDGETS_MAX = 30;
export const DASHBOARD_NAME_MAX = 80;
export const WIDGET_TITLE_MAX = 80;
export const WIDGET_BODY_MAX = 2000;

export const KIND_NAMES: Record<WidgetKind, string> = {
  bar: "Bar chart",
  line: "Line chart",
  number: "Number",
  table: "Table",
  text: "Text",
  stream: "Log stream",
};

export interface DashboardLine {
  id: string;
  name: string;
  widgets: number;
  updatedAt: number;
}

/** The team's dashboards by name, each with how many widgets it holds. */
export function teamDashboards(db: Db, teamId: string): DashboardLine[] {
  return db
    .select({
      id: dashboard.id,
      name: dashboard.name,
      widgets: count(dashboardWidget.id),
      updatedAt: dashboard.updatedAt,
    })
    .from(dashboard)
    .leftJoin(dashboardWidget, eq(dashboardWidget.dashboardId, dashboard.id))
    .where(eq(dashboard.teamId, teamId))
    .groupBy(dashboard.id)
    .orderBy(sql`${dashboard.name} collate nocase`, asc(dashboard.createdAt))
    .all()
    .map((d) => ({ ...d, widgets: Number(d.widgets) }));
}

/** One of the team's dashboards. */
export function teamDashboard(
  db: Db,
  teamId: string,
  id: string,
): Dashboard | undefined {
  if (!id) return undefined;
  return db
    .select()
    .from(dashboard)
    .where(and(eq(dashboard.id, id), eq(dashboard.teamId, teamId)))
    .get();
}

/** A dashboard's widgets in their order. */
export function dashboardWidgets(
  db: Db,
  dashboardId: string,
): DashboardWidget[] {
  return db
    .select()
    .from(dashboardWidget)
    .where(eq(dashboardWidget.dashboardId, dashboardId))
    .orderBy(asc(dashboardWidget.position), asc(dashboardWidget.createdAt))
    .all();
}

/** One widget of the team's, with its dashboard. */
export function teamWidget(
  db: Db,
  teamId: string,
  widgetId: string,
): { widget: DashboardWidget; dashboard: Dashboard } | undefined {
  if (!widgetId) return undefined;
  return db
    .select({ widget: dashboardWidget, dashboard })
    .from(dashboardWidget)
    .innerJoin(dashboard, eq(dashboard.id, dashboardWidget.dashboardId))
    .where(and(eq(dashboardWidget.id, widgetId), eq(dashboard.teamId, teamId)))
    .get();
}

function cleanName(name: string): string | { error: string } {
  const n = name.trim();
  if (n === "") return { error: "Give the dashboard a name." };
  if (n.length > DASHBOARD_NAME_MAX)
    return { error: `Keep the name to ${DASHBOARD_NAME_MAX} characters.` };
  return n;
}

export function createDashboard(
  db: Db,
  teamId: string,
  createdBy: string | null,
  name: string,
  now: number,
): { dashboard: Dashboard } | { error: string } {
  const n = cleanName(name);
  if (typeof n !== "string") return n;
  const count =
    db
      .select({ n: sql<number>`count(*)` })
      .from(dashboard)
      .where(eq(dashboard.teamId, teamId))
      .get()?.n ?? 0;
  if (count >= DASHBOARDS_MAX)
    return { error: `A team holds ${DASHBOARDS_MAX} dashboards.` };
  const row: Dashboard = {
    id: newId(),
    teamId,
    name: n,
    createdBy,
    createdAt: now,
    updatedAt: now,
  };
  db.insert(dashboard).values(row).run();
  return { dashboard: row };
}

export function renameDashboard(
  db: Db,
  teamId: string,
  id: string,
  name: string,
  now: number,
): { dashboard: Dashboard } | { error: string } {
  const d = teamDashboard(db, teamId, id);
  if (!d) return { error: "That dashboard is gone." };
  const n = cleanName(name);
  if (typeof n !== "string") return n;
  db.update(dashboard)
    .set({ name: n, updatedAt: now })
    .where(eq(dashboard.id, d.id))
    .run();
  return { dashboard: { ...d, name: n, updatedAt: now } };
}

/** Removes a dashboard; its widgets go with it. */
export function removeDashboard(
  db: Db,
  teamId: string,
  id: string,
): { dashboard: Dashboard } | { error: string } {
  const d = teamDashboard(db, teamId, id);
  if (!d) return { error: "That dashboard is gone." };
  db.delete(dashboard).where(eq(dashboard.id, d.id)).run();
  return { dashboard: d };
}

// Widgets

export interface WidgetInput {
  kind: string;
  title: string;
  width: string;
  /** The query as sent; read with readWidgetQuery. Ignored for text. */
  query: unknown;
  /** Text widgets' text. */
  body: string;
}

export interface CleanWidget {
  kind: WidgetKind;
  title: string;
  width: WidgetWidth;
  query: WidgetQuery | null;
  body: string | null;
}

/** The input checked, or why it cannot be a widget. */
export function cleanWidget(
  db: Db,
  teamId: string,
  input: WidgetInput,
): CleanWidget | { error: string } {
  if (!(WIDGET_KINDS as readonly string[]).includes(input.kind))
    return { error: "Pick what the widget shows." };
  const kind = input.kind as WidgetKind;
  if (!(WIDGET_WIDTHS as readonly string[]).includes(input.width))
    return { error: "Pick half or full width." };
  const title = input.title.trim();
  if (title.length > WIDGET_TITLE_MAX)
    return { error: `Keep the title to ${WIDGET_TITLE_MAX} characters.` };
  const width = input.width as WidgetWidth;
  if (kind === "text") {
    const body = input.body.replace(/\r\n/g, "\n").trim();
    if (body === "") return { error: "Write the text." };
    if (body.length > WIDGET_BODY_MAX)
      return {
        error: `Keep the text to ${WIDGET_BODY_MAX.toLocaleString("en")} characters.`,
      };
    return { kind, title, width, query: null, body };
  }
  let query: WidgetQuery;
  try {
    // A log stream reads log lines, whatever measure was sent.
    query = readWidgetQuery(
      kind === "stream" && input.query && typeof input.query === "object"
        ? { ...input.query, measure: "logs", groupBy: "none", field: null }
        : input.query,
    );
  } catch (err) {
    if (err instanceof WidgetError) return { error: err.message };
    throw err;
  }
  const apps = [...new Set(query.apps)];
  if (
    apps.length > 0 &&
    widgetApps(db, teamId, { ...query, apps }, []).length !== apps.length
  )
    return { error: "Pick the team's apps." };
  return { kind, title, width, query: { ...query, apps }, body: null };
}

function columns(w: CleanWidget) {
  return {
    kind: w.kind,
    title: w.title,
    width: w.width,
    query: w.query ? JSON.stringify(w.query) : null,
    body: w.body,
  };
}

function touch(db: Db, dashboardId: string, now: number): void {
  db.update(dashboard)
    .set({ updatedAt: now })
    .where(eq(dashboard.id, dashboardId))
    .run();
}

export function addWidget(
  db: Db,
  teamId: string,
  dashboardId: string,
  input: WidgetInput,
  now: number,
): { widget: DashboardWidget; dashboard: Dashboard } | { error: string } {
  const d = teamDashboard(db, teamId, dashboardId);
  if (!d) return { error: "That dashboard is gone." };
  const clean = cleanWidget(db, teamId, input);
  if ("error" in clean) return clean;
  const had = db
    .select({
      n: sql<number>`count(*)`,
      last: sql<number | null>`max(${dashboardWidget.position})`,
    })
    .from(dashboardWidget)
    .where(eq(dashboardWidget.dashboardId, d.id))
    .get();
  if ((had?.n ?? 0) >= WIDGETS_MAX)
    return { error: `A dashboard holds ${WIDGETS_MAX} widgets.` };
  const row: DashboardWidget = {
    id: newId(),
    dashboardId: d.id,
    position: (had?.last ?? -1) + 1,
    ...columns(clean),
    createdAt: now,
    updatedAt: now,
  };
  db.transaction((tx) => {
    tx.insert(dashboardWidget).values(row).run();
    touch(tx, d.id, now);
  });
  return { widget: row, dashboard: d };
}

export function changeWidget(
  db: Db,
  teamId: string,
  widgetId: string,
  input: WidgetInput,
  now: number,
): { widget: DashboardWidget; dashboard: Dashboard } | { error: string } {
  const found = teamWidget(db, teamId, widgetId);
  if (!found) return { error: "That widget is gone." };
  const clean = cleanWidget(db, teamId, input);
  if ("error" in clean) return clean;
  const set = { ...columns(clean), updatedAt: now };
  db.transaction((tx) => {
    tx.update(dashboardWidget)
      .set(set)
      .where(eq(dashboardWidget.id, found.widget.id))
      .run();
    touch(tx, found.dashboard.id, now);
  });
  return { widget: { ...found.widget, ...set }, dashboard: found.dashboard };
}

/** Swaps a widget with the one before or after it; false at either end. */
export function moveWidget(
  db: Db,
  teamId: string,
  widgetId: string,
  direction: "up" | "down",
  now: number,
):
  | { moved: boolean; widget: DashboardWidget; dashboard: Dashboard }
  | { error: string } {
  const found = teamWidget(db, teamId, widgetId);
  if (!found) return { error: "That widget is gone." };
  const w = found.widget;
  const up = direction === "up";
  // Positions are unique within a dashboard; the neighbour is the nearest.
  const next = db
    .select()
    .from(dashboardWidget)
    .where(
      and(
        eq(dashboardWidget.dashboardId, w.dashboardId),
        up
          ? lt(dashboardWidget.position, w.position)
          : gt(dashboardWidget.position, w.position),
      ),
    )
    .orderBy(
      up ? desc(dashboardWidget.position) : asc(dashboardWidget.position),
    )
    .get();
  if (!next) return { moved: false, widget: w, dashboard: found.dashboard };
  db.transaction((tx) => {
    tx.update(dashboardWidget)
      .set({ position: next.position, updatedAt: now })
      .where(eq(dashboardWidget.id, w.id))
      .run();
    tx.update(dashboardWidget)
      .set({ position: w.position, updatedAt: now })
      .where(eq(dashboardWidget.id, next.id))
      .run();
    touch(tx, found.dashboard.id, now);
  });
  return { moved: true, widget: w, dashboard: found.dashboard };
}

export function removeWidget(
  db: Db,
  teamId: string,
  widgetId: string,
  now: number,
): { widget: DashboardWidget; dashboard: Dashboard } | { error: string } {
  const found = teamWidget(db, teamId, widgetId);
  if (!found) return { error: "That widget is gone." };
  db.transaction((tx) => {
    tx.delete(dashboardWidget)
      .where(eq(dashboardWidget.id, found.widget.id))
      .run();
    touch(tx, found.dashboard.id, now);
  });
  return found;
}

/** A widget's stored query, or null for text or a query that no longer reads. */
export function widgetQuery(
  w: Pick<DashboardWidget, "query">,
): WidgetQuery | null {
  if (!w.query) return null;
  try {
    return readWidgetQuery(JSON.parse(w.query));
  } catch {
    return null;
  }
}

/** What a widget is called: its title, or what its query shows. */
export function widgetTitle(
  w: Pick<DashboardWidget, "kind" | "title">,
  q: WidgetQuery | null,
): string {
  if (w.title) return w.title;
  if (!q || w.kind === "stream") return KIND_NAMES[w.kind];
  const measure = MEASURE_NAMES[q.measure];
  if (w.kind === "number" || q.groupBy === "none") return measure;
  const by =
    q.groupBy === "field" && q.field
      ? q.field
      : GROUP_NAMES[q.groupBy].toLowerCase();
  return `${measure} by ${by}`;
}
