import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Db } from "@/db";
import {
  dashboard as dashboardTable,
  type App,
  type Dashboard,
  type DashboardWidget,
} from "@/db/schema";
import { ApiError, requireWrite, type Caller } from "./api";
import { iso, listPage, text, whole } from "./api-apps";
import { teamApps } from "./apps";
import { auditKey } from "./audit";
import { clickhouse, type ChClient } from "./clickhouse";
import * as boards from "./dashboards";
import { env } from "./env";
import { DEFAULT_RANGE, RANGES, rangeMs, type Range } from "./filters";
import { STREAM_LINES } from "./log-widgets";
import { API_CACHE_MS, widgetCache } from "./ttl-cache";
import { callerApps } from "./sentry-api";
import { OTHER, runWidget, widgetApps, type WidgetResult } from "./widgets";

/**
 * The team's own dashboards and their widgets in
 * the REST API and the keyed MCP endpoint. Reading lists them, and with
 * data each widget's numbers over the caller's apps. Changes go through a
 * plan and its handle, as the schema's do: the plan checks every change
 * without making it and says what each would do; apply makes them within
 * 15 minutes, all or none, if the dashboard has not changed since.
 *
 * A key held to a page reaches that page's apps: widgets show it only
 * those, and it cannot change a dashboard that shows any other.
 */

export const PLAN_MS = 15 * 60_000;
export const CHANGES_MAX = 50;
/** Plans kept per key, and in all; the oldest go first. */
const PLANS_PER_KEY = 20;
const PLANS_MAX = 2_000;
/** Buckets a chart is drawn in, by its width, as on the dashboard. */
const BUCKETS = { half: 30, full: 60 } as const;

export const DASHBOARD_OPS = [
  "create_dashboard",
  "rename",
  "remove_dashboard",
  "add_widget",
  "change_widget",
  "move_widget",
  "remove_widget",
] as const;

const bad = (message: string) => new ApiError(400, message, "bad_request");
const noSuchDashboard = () =>
  new ApiError(404, "No such dashboard for this key.", "not_found");

/**
 * Dashboards are the team's, not an app's: a token held to one app does
 * not reach them.
 */
function boardsOn(caller: Caller): void {
  if (caller.oauth?.appId) throw new ApiError(404, "Not found.", "not_found");
}

/** A widget's apps reach past the caller's: it names others, or none (every app). */
function pastReach(apps: string[], reach: Reach): boolean {
  return (
    reach.limited &&
    (apps.length === 0 || apps.some((id) => !reach.ids.has(id)))
  );
}

interface Reach {
  apps: App[];
  ids: Set<string>;
  /** Whether some of the team's apps are out of the caller's reach. */
  limited: boolean;
}

function reachOf(db: Db, caller: Caller): Reach {
  const apps = callerApps(db, caller);
  return {
    apps,
    ids: new Set(apps.map((a) => a.id)),
    limited: apps.length < teamApps(db, caller.userId).length,
  };
}

// ---------------------------------------------------------------------------
// Reading

export function widgetResource(w: DashboardWidget, i: number, reach: Reach) {
  const q = boards.widgetQuery(w);
  return {
    id: w.id,
    position: i,
    kind: w.kind,
    title: w.title,
    shownTitle: boards.widgetTitle(w, q),
    width: w.width,
    query: q
      ? {
          ...q,
          apps: q.apps.filter((id) => reach.ids.has(id)),
          // A search is log lines' alone; JSON leaves it out for events.
          search: q.measure === "logs" ? q.search : undefined,
        }
      : null,
    body: w.body,
    createdAt: iso(w.createdAt),
    updatedAt: iso(w.updatedAt),
  };
}

export function dashboardResource(db: Db, d: Dashboard, reach: Reach) {
  return {
    id: d.id,
    name: d.name,
    createdAt: iso(d.createdAt),
    updatedAt: iso(d.updatedAt),
    widgets: boards
      .dashboardWidgets(db, d.id)
      .map((w, i) => widgetResource(w, i, reach)),
  };
}

/** The team's dashboards, newest first, each with how many widgets it holds. */
export function listDashboards(
  db: Db,
  caller: Caller,
  query: { limit?: unknown; cursor?: unknown },
) {
  boardsOn(caller);
  const made = new Map(
    db
      .select({ id: dashboardTable.id, createdAt: dashboardTable.createdAt })
      .from(dashboardTable)
      .where(eq(dashboardTable.teamId, caller.userId))
      .all()
      .map((r) => [r.id, r.createdAt]),
  );
  const { items, cursor } = listPage(
    boards.teamDashboards(db, caller.userId),
    (l) => ({ at: made.get(l.id) ?? 0, id: l.id }),
    query,
  );
  return {
    dashboards: items.map((l) => ({
      id: l.id,
      name: l.name,
      widgets: l.widgets,
      createdAt: iso(made.get(l.id) ?? 0),
      updatedAt: iso(l.updatedAt),
    })),
    cursor,
  };
}

function wantData(value: unknown): boolean {
  if (value === undefined || value === null || value === "") return false;
  if (value === true || value === "1" || value === "true") return true;
  if (value === false || value === "0" || value === "false") return false;
  throw bad("data is true or false.");
}

function rangeArg(value: unknown): Range {
  if (value === undefined || value === null || value === "")
    return DEFAULT_RANGE;
  if (!(RANGES as readonly unknown[]).includes(value))
    throw bad(`range is one of ${RANGES.join(", ")}.`);
  return value as Range;
}

function environmentArg(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length > 64)
    throw bad("environment is a name of up to 64 characters.");
  return value;
}

function dataResource(r: WidgetResult) {
  // "Other", the rest of the events, has no key of its own.
  const keyOf = (k: string) => (k === OTHER ? null : k);
  return {
    from: iso(r.from),
    to: iso(r.to),
    bucketMs: r.bucketMs,
    total: r.total,
    groups: r.groups,
    series: r.series.map((s) => ({
      key: keyOf(s.key),
      label: s.label,
      color: s.color,
      total: s.total,
      points: s.points,
    })),
    rows: r.rows.map((row) => ({
      key: keyOf(row.key),
      label: row.label,
      color: row.color,
      value: row.value,
      ...(row.shortId ? { shortId: row.shortId } : {}),
      ...(row.href ? { url: `${env.appUrl}${row.href}` } : {}),
    })),
    // A log stream's newest lines.
    ...(r.lines
      ? {
          lines: r.lines.map((l) => ({
            id: l.id,
            at: iso(l.at),
            level: l.level,
            severity: l.severity,
            service: l.service,
            environment: l.environment,
            body: l.body,
          })),
        }
      : {}),
  };
}

/** One widget's numbers over the caller's apps; a failure costs only that widget. */
async function widgetData(
  ch: ChClient | null,
  db: Db,
  teamId: string,
  reach: Reach,
  environment: string | null,
  span: { from: number; to: number },
  w: DashboardWidget,
) {
  if (w.kind === "text") return { data: null, dataError: null };
  const q = boards.widgetQuery(w);
  if (!q)
    return { data: null, dataError: "This widget's query no longer reads." };
  if (!ch) return { data: null, dataError: "The numbers could not be read." };
  // No apps named means every app the caller reaches, as the filter bar's "all".
  const apps = widgetApps(db, teamId, q, [...reach.ids]).filter((a) =>
    reach.ids.has(a.id),
  );
  const chart = w.kind === "bar" || w.kind === "line";
  const want =
    w.kind === "stream"
      ? { lines: STREAM_LINES }
      : chart
        ? { series: BUCKETS[w.width] }
        : w.kind === "table"
          ? { rows: true }
          : {};
  const read = () =>
    runWidget(ch, db, { apps, env: environment, ...span }, q, want);
  try {
    // What the same query read a moment ago for these apps is served
    // again, with the window it covered; a log stream is always read.
    const result =
      w.kind === "stream"
        ? await read()
        : await widgetCache.get(
            [
              "api",
              teamId,
              JSON.stringify(q),
              apps
                .map((a) => a.id)
                .sort()
                .join(","),
              environment ?? "",
              span.to - span.from,
              JSON.stringify(want),
            ].join("\u0000"),
            API_CACHE_MS,
            read,
            span.to,
          );
    return { data: dataResource(result), dataError: null };
  } catch (err) {
    console.error("[api] widget not read", err);
    return { data: null, dataError: "The numbers could not be read." };
  }
}

/**
 * A dashboard with its widgets; with `data`, each widget's numbers over
 * `range` (14d unless given) and `environment`, at most six queries at
 * once as widgets.ts holds them.
 */
export async function getDashboard(
  db: Db,
  caller: Caller,
  id: string,
  opts: { data?: unknown; range?: unknown; environment?: unknown },
  now: number,
) {
  boardsOn(caller);
  const d = boards.teamDashboard(db, caller.userId, id);
  if (!d) throw noSuchDashboard();
  const reach = reachOf(db, caller);
  const shown = dashboardResource(db, d, reach);
  if (!wantData(opts.data)) return { dashboard: shown };
  const range = rangeArg(opts.range);
  const environment = environmentArg(opts.environment);
  const span = { from: now - rangeMs(range), to: now };
  const ch = clickhouse();
  const widgets = boards.dashboardWidgets(db, d.id);
  const data = await Promise.all(
    widgets.map((w) =>
      widgetData(ch, db, caller.userId, reach, environment, span, w),
    ),
  );
  // A widget served from the cache keeps the window it was read over; the
  // dashboard says the oldest of them, else the window asked.
  const read = data.flatMap((d) => (d.data ? [d.data] : []));
  const window = read.reduce(
    (a, b) => ((b.to ?? "") < (a.to ?? "") ? b : a),
    read[0] ?? { from: iso(span.from), to: iso(span.to) },
  );
  return {
    dashboard: {
      ...shown,
      range,
      environment,
      from: window.from,
      to: window.to,
      widgets: shown.widgets.map((w, i) => ({ ...w, ...data[i] })),
    },
  };
}

// ---------------------------------------------------------------------------
// Plan and apply

type Planned =
  | { op: "create_dashboard"; name: string }
  | { op: "rename"; name: string }
  | { op: "remove_dashboard" }
  | { op: "add_widget"; widget: boards.WidgetInput }
  | { op: "change_widget"; widgetId: string; widget: boards.WidgetInput }
  | { op: "move_widget"; widgetId: string; position: number }
  | { op: "remove_widget"; widgetId: string };

export interface Effect {
  what: string;
  action: "made" | "renamed" | "removed" | "added" | "changed" | "moved";
  before: unknown;
  after: unknown;
}

interface StoredPlan {
  handle: string;
  keyId: string;
  teamId: string;
  dashboardId: string | null;
  fingerprint: string | null;
  changes: Planned[];
  summary: string;
  effects: Effect[];
  confirm: boolean;
  expiresAt: number;
}

/**
 * Plans in memory, on globalThis, since the plan and apply routes and the
 * MCP endpoint may each load their own copy of this module.
 */
const plans: Map<string, StoredPlan> = ((
  globalThis as { __statossDashboardPlans?: Map<string, StoredPlan> }
).__statossDashboardPlans ??= new Map());

function keepPlan(plan: StoredPlan, now: number): void {
  for (const [h, p] of plans) if (p.expiresAt <= now) plans.delete(h);
  const mine = [...plans.values()]
    .filter((p) => p.keyId === plan.keyId)
    .sort((a, b) => a.expiresAt - b.expiresAt);
  while (mine.length >= PLANS_PER_KEY) plans.delete(mine.shift()!.handle);
  while (plans.size >= PLANS_MAX) {
    const oldest = plans.keys().next().value;
    if (oldest === undefined) break;
    plans.delete(oldest);
  }
  plans.set(plan.handle, plan);
}

/** What a plan checks at apply: the dashboard's name, its widgets and their order. */
function fingerprint(db: Db, d: Dashboard): string {
  return JSON.stringify([
    d.name,
    d.updatedAt,
    boards
      .dashboardWidgets(db, d.id)
      .map((w) => [w.id, w.position, w.updatedAt]),
  ]);
}

function nameOf(value: unknown, at: string): string {
  const name = text(value ?? "", `${at}.name`).trim();
  if (name === "") throw bad(`${at}: give the dashboard a name.`);
  if (name.length > boards.DASHBOARD_NAME_MAX)
    throw bad(
      `${at}: keep the name to ${boards.DASHBOARD_NAME_MAX} characters.`,
    );
  return name;
}

/** A change's widget fields over `base`; cleanWidget checks the rest. */
function widgetOf(
  x: Record<string, unknown>,
  base: boards.WidgetInput,
  at: string,
): boards.WidgetInput {
  const field = (name: "kind" | "title" | "width" | "body") =>
    x[name] === undefined ? base[name] : text(x[name], `${at}.${name}`);
  return {
    kind: field("kind"),
    title: field("title"),
    width: field("width"),
    body: field("body") ?? "",
    query: x.query === undefined ? base.query : x.query,
  };
}

const NEW_WIDGET: boards.WidgetInput = {
  kind: "",
  title: "",
  width: "half",
  query: {},
  body: "",
};

/** A checked widget back as input, for a later change in the same plan. */
function inputOf(c: boards.CleanWidget): boards.WidgetInput {
  return {
    kind: c.kind,
    title: c.title,
    width: c.width,
    query: c.query ?? {},
    body: c.body ?? "",
  };
}

function shapeOf(c: boards.CleanWidget) {
  return {
    kind: c.kind,
    title: c.title,
    shownTitle: boards.widgetTitle(c, c.query),
    width: c.width,
    query: c.query,
    body: c.body,
  };
}

function checkWidget(
  db: Db,
  teamId: string,
  reach: Reach,
  input: boards.WidgetInput,
  at: string,
): boards.CleanWidget {
  const clean = boards.cleanWidget(db, teamId, input);
  if ("error" in clean) throw bad(`${at}: ${clean.error}`);
  if (clean.query && pastReach(clean.query.apps, reach))
    throw bad(`${at}: pick apps this key reaches.`);
  return clean;
}

const VERBS: Record<Effect["action"], string> = {
  made: "Made",
  renamed: "Renamed",
  removed: "Removed",
  added: "Added",
  changed: "Changed",
  moved: "Moved",
};

function summaryOf(effects: Effect[]): string {
  if (effects.length === 0) return "No change";
  return effects
    .map((e, i) => {
      const verb = VERBS[e.action];
      return `${i === 0 ? verb : verb.toLowerCase()} the ${e.what}`;
    })
    .join("; ");
}

export function planResource(p: StoredPlan) {
  return {
    handle: p.handle,
    expiresAt: iso(p.expiresAt),
    dashboardId: p.dashboardId,
    summary: p.summary,
    effects: p.effects,
    warnings: [] as string[],
    confirm: p.confirm,
  };
}

/** A widget as a plan holds it: its id once it is made, and its checked shape. */
interface Row {
  id: string | null;
  shape: boards.CleanWidget;
}

/**
 * Checks changes to one dashboard (`dashboardId`), or a new one (the
 * first change create_dashboard), without making them. The handle is the
 * key's alone; confirm is true when the plan removes something.
 */
export function planDashboardChange(
  db: Db,
  caller: Caller,
  body: { dashboardId?: unknown; changes?: unknown },
  now: number,
) {
  boardsOn(caller);
  requireWrite(caller);
  const teamId = caller.userId;
  const reach = reachOf(db, caller);
  let d: Dashboard | undefined;
  if (body.dashboardId !== undefined && body.dashboardId !== null) {
    d = boards.teamDashboard(db, teamId, text(body.dashboardId, "dashboardId"));
    if (!d) throw noSuchDashboard();
  }
  const raw = body.changes;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > CHANGES_MAX)
    throw bad(`changes is a list of 1 to ${CHANGES_MAX} changes.`);
  const existing = d ? boards.dashboardWidgets(db, d.id) : [];
  if (
    existing.some((w) => {
      const q = boards.widgetQuery(w);
      return q !== null && pastReach(q.apps, reach);
    })
  )
    throw new ApiError(
      403,
      "This dashboard shows apps this key does not reach, so the key cannot change it.",
      "out_of_reach",
    );
  const teamIds = new Set(teamApps(db, teamId).map((a) => a.id));
  const rows: Row[] = existing.map((w) => {
    const q = boards.widgetQuery(w);
    return {
      id: w.id,
      shape: {
        kind: w.kind,
        title: w.title,
        width: w.width,
        // An app removed since is left out, so the widget can still change.
        query: q
          ? { ...q, apps: q.apps.filter((id) => teamIds.has(id)) }
          : null,
        body: w.body,
      },
    };
  });
  let name = d?.name ?? null;
  let made = false;
  let removed = false;
  let confirm = false;
  const planned: Planned[] = [];
  const effects: Effect[] = [];
  const widgetAt = (x: Record<string, unknown>, at: string) => {
    const id = text(x.widgetId ?? "", `${at}.widgetId`);
    const i = rows.findIndex((r) => r.id !== null && r.id === id);
    if (i < 0) throw bad(`${at}: no such widget on this dashboard.`);
    return { id, i, row: rows[i] };
  };
  const what = (c: boards.CleanWidget) =>
    `widget ${boards.widgetTitle(c, c.query)}`;
  raw.forEach((change: unknown, i) => {
    const at = `changes[${i}]`;
    if (!change || typeof change !== "object" || Array.isArray(change))
      throw bad(`${at} is an object with an op.`);
    const x = change as Record<string, unknown>;
    if (removed) throw bad(`${at}: nothing can follow remove_dashboard.`);
    if (x.op !== "create_dashboard" && !d && !made)
      throw bad(
        `${at}: name the dashboard with dashboardId, or make one with create_dashboard first.`,
      );
    switch (x.op) {
      case "create_dashboard": {
        if (d || i > 0)
          throw bad(
            `${at}: create_dashboard comes first, in a plan without dashboardId.`,
          );
        name = nameOf(x.name, at);
        if (boards.teamDashboards(db, teamId).length >= boards.DASHBOARDS_MAX)
          throw bad(`A team holds ${boards.DASHBOARDS_MAX} dashboards.`);
        made = true;
        planned.push({ op: "create_dashboard", name });
        effects.push({
          what: `dashboard ${name}`,
          action: "made",
          before: null,
          after: { name },
        });
        return;
      }
      case "rename": {
        const next = nameOf(x.name, at);
        effects.push({
          what: `dashboard ${name}`,
          action: "renamed",
          before: { name },
          after: { name: next },
        });
        name = next;
        planned.push({ op: "rename", name: next });
        return;
      }
      case "remove_dashboard": {
        if (!d)
          throw bad(`${at}: this plan makes the dashboard; leave it out.`);
        removed = true;
        confirm = true;
        planned.push({ op: "remove_dashboard" });
        effects.push({
          what: `dashboard ${name}`,
          action: "removed",
          before: { name, widgets: rows.length },
          after: null,
        });
        return;
      }
      case "add_widget": {
        const input = widgetOf(x, NEW_WIDGET, at);
        const clean = checkWidget(db, teamId, reach, input, at);
        if (rows.length >= boards.WIDGETS_MAX)
          throw bad(`${at}: a dashboard holds ${boards.WIDGETS_MAX} widgets.`);
        rows.push({ id: null, shape: clean });
        planned.push({ op: "add_widget", widget: input });
        effects.push({
          what: what(clean),
          action: "added",
          before: null,
          after: { position: rows.length - 1, ...shapeOf(clean) },
        });
        return;
      }
      case "change_widget": {
        const { id, row } = widgetAt(x, at);
        const input = widgetOf(x, inputOf(row.shape), at);
        const clean = checkWidget(db, teamId, reach, input, at);
        effects.push({
          what: what(row.shape),
          action: "changed",
          before: shapeOf(row.shape),
          after: shapeOf(clean),
        });
        row.shape = clean;
        planned.push({ op: "change_widget", widgetId: id, widget: input });
        return;
      }
      case "move_widget": {
        const { id, i: from, row } = widgetAt(x, at);
        let to: number;
        if (x.position !== undefined) {
          to = whole(x.position, `${at}.position`);
          if (to < 0 || to >= rows.length)
            throw bad(`${at}: position is from 0 to ${rows.length - 1}.`);
        } else if (x.direction === "up" || x.direction === "down")
          to = Math.min(
            rows.length - 1,
            Math.max(0, from + (x.direction === "up" ? -1 : 1)),
          );
        else throw bad(`${at}: give position, or direction up or down.`);
        rows.splice(from, 1);
        rows.splice(to, 0, row);
        planned.push({ op: "move_widget", widgetId: id, position: to });
        effects.push({
          what: what(row.shape),
          action: "moved",
          before: { position: from },
          after: { position: to },
        });
        return;
      }
      case "remove_widget": {
        const { id, i: from, row } = widgetAt(x, at);
        rows.splice(from, 1);
        confirm = true;
        planned.push({ op: "remove_widget", widgetId: id });
        effects.push({
          what: what(row.shape),
          action: "removed",
          before: { position: from, ...shapeOf(row.shape) },
          after: null,
        });
        return;
      }
      default:
        throw bad(`${at}: op is one of ${DASHBOARD_OPS.join(", ")}.`);
    }
  });
  const plan: StoredPlan = {
    handle: randomBytes(18).toString("base64url"),
    keyId: caller.key.id,
    teamId,
    dashboardId: d?.id ?? null,
    fingerprint: d ? fingerprint(db, d) : null,
    changes: planned,
    summary: summaryOf(effects),
    effects,
    confirm,
    expiresAt: now + PLAN_MS,
  };
  keepPlan(plan, now);
  return planResource(plan);
}

/** Moves a widget to an index by swapping it along, as the dashboard's arrows do. */
function moveTo(
  db: Db,
  teamId: string,
  dashboardId: string,
  widgetId: string,
  to: number,
  now: number,
): void {
  for (let step = 0; step < boards.WIDGETS_MAX; step++) {
    const at = boards
      .dashboardWidgets(db, dashboardId)
      .findIndex((w) => w.id === widgetId);
    if (at < 0) conflict("That widget is gone.");
    if (at === to) return;
    const done = boards.moveWidget(
      db,
      teamId,
      widgetId,
      at > to ? "up" : "down",
      now,
    );
    if ("error" in done) conflict(done.error);
    if (!done.moved) return;
  }
}

function conflict(message: string): never {
  throw new ApiError(409, message, "conflict");
}

/**
 * Makes the changes a plan checked, by its handle, within 15 minutes and if
 * the dashboard has not changed since; all of them or, when one cannot be
 * made, none.
 */
export function applyDashboardChange(
  db: Db,
  caller: Caller,
  request: Request | null,
  handle: unknown,
  now: number,
) {
  boardsOn(caller);
  requireWrite(caller);
  if (typeof handle !== "string" || handle === "")
    throw bad("handle is required: the one plan gave.");
  const plan = plans.get(handle);
  if (
    !plan ||
    plan.keyId !== caller.key.id ||
    plan.teamId !== caller.userId ||
    plan.expiresAt < now
  )
    throw new ApiError(
      404,
      "No such plan for this key, or it expired; plan again.",
      "not_found",
    );
  const teamId = caller.userId;
  let target: Dashboard | undefined;
  if (plan.dashboardId) {
    target = boards.teamDashboard(db, teamId, plan.dashboardId);
    if (!target || fingerprint(db, target) !== plan.fingerprint)
      conflict("The dashboard changed since the plan; plan again.");
  }
  const board = (): Dashboard => target ?? conflict("That dashboard is gone.");
  db.transaction((tx) => {
    for (const c of plan.changes) {
      switch (c.op) {
        case "create_dashboard": {
          const r = boards.createDashboard(
            tx,
            teamId,
            caller.key.createdBy ?? null,
            c.name,
            now,
          );
          if ("error" in r) conflict(r.error);
          target = r.dashboard;
          break;
        }
        case "rename": {
          const r = boards.renameDashboard(tx, teamId, board().id, c.name, now);
          if ("error" in r) conflict(r.error);
          target = r.dashboard;
          break;
        }
        case "remove_dashboard": {
          const r = boards.removeDashboard(tx, teamId, board().id);
          if ("error" in r) conflict(r.error);
          break;
        }
        case "add_widget": {
          const r = boards.addWidget(tx, teamId, board().id, c.widget, now);
          if ("error" in r) conflict(r.error);
          break;
        }
        case "change_widget": {
          const r = boards.changeWidget(tx, teamId, c.widgetId, c.widget, now);
          if ("error" in r) conflict(r.error);
          break;
        }
        case "move_widget":
          moveTo(tx, teamId, board().id, c.widgetId, c.position, now);
          break;
        case "remove_widget": {
          const r = boards.removeWidget(tx, teamId, c.widgetId, now);
          if ("error" in r) conflict(r.error);
          break;
        }
      }
    }
  });
  plans.delete(handle);
  const d = board();
  const label = { type: "dashboard", id: d.id, label: d.name };
  // Each change made one effect; a made dashboard's comes first, a removal's last.
  const makes = plan.changes[0]?.op === "create_dashboard";
  const removes = plan.changes.at(-1)?.op === "remove_dashboard";
  const changed = plan.effects.slice(
    makes ? 1 : 0,
    removes ? -1 : plan.effects.length,
  );
  if (makes) auditKey(caller, request, "dashboard.created", label);
  if (changed.length > 0)
    auditKey(
      caller,
      request,
      "dashboard.changed",
      label,
      summaryOf(changed).slice(0, 500),
    );
  if (removes) auditKey(caller, request, "dashboard.removed", label);
  const fresh = removes ? undefined : boards.teamDashboard(db, teamId, d.id);
  return {
    dashboard: fresh ? dashboardResource(db, fresh, reachOf(db, caller)) : null,
    summary: plan.summary,
    effects: plan.effects,
  };
}
