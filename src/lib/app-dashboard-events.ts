import { serverLimits } from "./server-limits";
import { and, count, eq, gte, sql } from "drizzle-orm";
import type { Db } from "@/db";
import { issue, type App } from "@/db/schema";
import {
  chartWindow,
  deployMarkers,
  issueCounts,
  releaseMarkers,
  type DeployMarker,
  type IssueCounts,
  type Search,
} from "./app-dashboard";
import type { AppSchema, CategoryView, FieldView } from "./app-schema";
import { keptFrom } from "./around";
import type { ChClient } from "./clickhouse";
import type { Range } from "./filters";
import { PAGE_CACHE_MS, widgetCache } from "./ttl-cache";
import {
  EMPTY_QUERY,
  runCategoryIssues,
  runWidget,
  type Series,
  type WidgetContext,
  type WidgetQuery,
  type WidgetResult,
  type WidgetRow,
} from "./widgets";

/**
 * What an app's page reads from the events: the
 * totals, the level and category charts, each category's largest issues
 * and the top issues. Five statements' worth of widgets, the categories'
 * issues in one, and one count of the window before for the events
 * figure's change; and the page keeps what it read for a minute per app,
 * range, environment and filter.
 */

/** Categories with a section of their own, the most events first. */
export const SECTIONS = 8;
/** Issues each category's section lists. */
export const SECTION_ISSUES = 5;

export interface CategorySection {
  row: WidgetRow;
  series: Series | null;
  issues: WidgetRow[];
}

export interface Events {
  levels: WidgetResult;
  users: number;
  sections: CategorySection[];
  /** Categories with events past the sections. */
  more: number;
  top: WidgetRow[];
}

/**
 * Every panel's events, each panel's query run beside the others; the
 * categories' issues once the categories are ranked, all in one query.
 */
export async function readEvents(
  ch: ChClient,
  db: Db,
  ctx: WidgetContext,
  query: WidgetQuery,
  buckets: number,
  /** The categories the sections may show; none for no sections. */
  categories: string[],
): Promise<Events> {
  const [levels, users, ranked, top] = await Promise.all([
    runWidget(ch, db, ctx, { ...query, groupBy: "level" }, { series: buckets }),
    runWidget(ch, db, ctx, { ...query, measure: "users", groupBy: "none" }),
    categories.length === 0
      ? null
      : runWidget(
          ch,
          db,
          ctx,
          { ...query, groupBy: "category", categories },
          { series: buckets, rows: true },
        ),
    runWidget(ch, db, ctx, { ...query, groupBy: "issue" }, { rows: true }),
  ]);
  // Events with no category have no section.
  const named = ranked?.rows.filter((r) => r.key !== "") ?? [];
  const shown = named.slice(0, SECTIONS);
  const issues = await runCategoryIssues(
    ch,
    db,
    ctx,
    query,
    shown.map((r) => r.key),
    SECTION_ISSUES,
  );
  const unnamed = ranked?.rows.some((r) => r.key === "") ? 1 : 0;
  return {
    levels,
    users: users.total,
    sections: shown.map((row) => ({
      row,
      series: ranked?.series.find((s) => s.key === row.key) ?? null,
      issues: issues.get(row.key) ?? [],
    })),
    more: Math.max(0, (ranked?.groups ?? 0) - unnamed - shown.length),
    top: top.rows,
  };
}

/** What the page shows: the events and the window they cover. */
export interface AppEvents {
  events: Events;
  /**
   * Events in the window of the same length before, with the same
   * environment and filter; null when that alone could not be read.
   */
  before?: number | null;
  win: { from: number; to: number; buckets: number };
  now: number;
}

/**
 * The events, and beside them the count of the window before: one more
 * query. When the events fail the whole reading fails, once; when only
 * the count fails, the events stand without it.
 */
async function eventsAndBefore(
  ch: ChClient,
  db: Db,
  ctx: WidgetContext,
  query: WidgetQuery,
  read: () => Promise<Events>,
  /** Whether the team still keeps events from the window before: past it, there is no comparison. */
  beforeKept: boolean,
): Promise<{ events: Events; before: number | null }> {
  const span = ctx.to - ctx.from;
  const [events, before] = await Promise.allSettled([
    read(),
    beforeKept
      ? runWidget(
          ch,
          db,
          { ...ctx, from: ctx.from - span, to: ctx.from },
          { ...query, groupBy: "none" },
        )
      : Promise.resolve(null),
  ]);
  if (events.status === "rejected") throw events.reason;
  if (before.status === "rejected")
    console.error("[apps] events before not read", before.reason);
  return {
    events: events.value,
    before:
      before.status === "fulfilled" && before.value ? before.value.total : null,
  };
}

/** The window before a range, in words: "the day before". */
const BEFORE: Record<Range, string> = {
  "1h": "the hour before",
  "24h": "the day before",
  "7d": "the week before",
  "14d": "the 14 days before",
  "30d": "the 30 days before",
  "90d": "the 90 days before",
};

/** New issues bar by bar over a window, and in the window before it. */
export interface FreshIssues {
  /** One a bar, oldest first. */
  bars: number[];
  before: number;
}

/**
 * An app's issues first seen in each bar of the window, and in the window
 * of the same length before it, in one statement through the app's index.
 */
export function freshIssues(
  db: Db,
  appId: string,
  win: { from: number; to: number; buckets: number },
): FreshIssues {
  const span = win.to - win.from;
  const bucketMs = Math.max(1, Math.ceil(span / win.buckets));
  const bar = sql<number>`case when ${issue.firstSeen} < ${win.from} then -1
    else cast((${issue.firstSeen} - ${win.from}) / ${bucketMs} as integer) end`;
  const rows = db
    .select({ b: bar, n: count() })
    .from(issue)
    .where(and(eq(issue.appId, appId), gte(issue.firstSeen, win.from - span)))
    .groupBy(bar)
    .all();
  const bars = new Array<number>(win.buckets).fill(0);
  let before = 0;
  for (const r of rows) {
    if (r.b < 0) before += r.n;
    // One first seen past the window's end counts in its newest bar.
    else bars[Math.min(r.b, win.buckets - 1)] += r.n;
  }
  return { bars, before };
}

/** What one reading of an app's dashboard depends on. */
export interface AppEventsKey {
  appId: string;
  range: string;
  env: string | null;
  category: string;
  field: string;
  value: string;
}

/**
 * The events an app's dashboard shows, read at most once a minute for the
 * same app, range, environment and filter: later views, and views by
 * others at the same time, show that reading and the window it covered.
 */
export function cachedAppEvents(
  key: AppEventsKey,
  now: number,
  load: () => Promise<AppEvents>,
): Promise<AppEvents> {
  return widgetCache.get(
    [
      "page",
      key.appId,
      key.range,
      key.env ?? "",
      key.category,
      key.field,
      key.value,
    ].join("\u0000"),
    PAGE_CACHE_MS,
    load,
    now,
  );
}

/** The longest field value a filter takes. */
const VALUE_MAX = 200;

/** The category and field an app's page is narrowed to, from its address. */
export interface EventFilter {
  /** The categories offered: shown ones that are not merged away. */
  categoryOptions: CategoryView[];
  /** The fields offered: the filterable ones that are not merged away. */
  fieldOptions: FieldView[];
  /** The chosen category's key, or "" for every category. */
  category: string;
  /** The chosen field's key, or "" for any, and the value it must have. */
  field: string;
  value: string;
  query: WidgetQuery;
}

/**
 * Reads `category`, `field` and `value` from an address against the app's
 * schema: a category or a field the schema does not offer is no filter,
 * and a value without a field is dropped.
 */
export function eventFilter(schema: AppSchema, params: Search): EventFilter {
  const one = (v: string | string[] | undefined) =>
    (Array.isArray(v) ? v[0] : v) ?? "";
  const categoryOptions = schema.categories.filter(
    (c) => c.mergedInto === null && !c.hidden,
  );
  const fieldOptions = schema.fields.filter(
    (f) => f.mergedInto === null && f.filterable,
  );
  const category = categoryOptions.some((c) => c.key === one(params.category))
    ? one(params.category)
    : "";
  const field = fieldOptions.some((f) => f.key === one(params.field))
    ? one(params.field)
    : "";
  const value = field ? one(params.value).slice(0, VALUE_MAX) : "";
  return {
    categoryOptions,
    fieldOptions,
    category,
    field,
    value,
    query: {
      ...EMPTY_QUERY,
      categories: category ? [category] : [],
      fields: field && value ? [{ key: field, value }] : [],
    },
  };
}

/** Everything an app's page shows for a range, an environment and a filter. */
export interface AppView {
  /** Null when the events could not be read, or the app has sent none. */
  events: Events | null;
  /** The window the figures cover, and when it was read. */
  win: { from: number; to: number; buckets: number };
  now: number;
  counts: IssueCounts;
  /** Events in the window before; null where they are not known. */
  eventsBefore: number | null;
  /** New issues bar by bar and in the window before; null for an app that never sent an event. */
  fresh: FreshIssues | null;
  /** The window before, in words: "the day before". */
  than: string;
  /**
   * What the charts mark in the window: its project's deploys, as Events
   * and Logs mark them, or for an app without a project its own releases.
   */
  markers: DeployMarker[];
  markerNoun: "Deploy" | "Release";
}

/**
 * An app's figures: the events from ClickHouse, kept for a minute, and the
 * issue counts and the markers from SQLite for the window those events
 * cover. Without ClickHouse, or when it fails, the events are null and the
 * rest is still read.
 */
export async function readAppView(
  ch: ChClient | null,
  db: Db,
  app: App,
  pick: { range: Range; env: string | null },
  filter: EventFilter,
  now: number,
): Promise<AppView> {
  const win = chartWindow(pick.range, now);
  // What was read a minute ago for the same view is shown again, with the
  // window it covered.
  const read =
    ch && app.firstEventAt !== null
      ? await cachedAppEvents(
          {
            appId: app.id,
            range: pick.range,
            env: pick.env,
            category: filter.category,
            field: filter.field,
            value: filter.value,
          },
          now,
          async () => {
            const ctx = {
              apps: [app],
              env: pick.env,
              from: win.from,
              to: win.to,
            };
            const read = await eventsAndBefore(
              ch,
              db,
              ctx,
              filter.query,
              () =>
                readEvents(
                  ch,
                  db,
                  ctx,
                  filter.query,
                  win.buckets,
                  // Each shown category by name, so events with none do not
                  // take one of the eight series a chart keeps.
                  filter.category
                    ? [filter.category]
                    : filter.categoryOptions.map((c) => c.key),
                ),
              // Events go when the server stops keeping them: a window before
              // that would compare with what is gone (as around.ts guards).
              keptFrom(
                win.from - (win.to - win.from),
                serverLimits().errorRetentionDays,
                now,
              ),
            );
            return { ...read, win, now };
          },
        ).catch((err: unknown) => {
          console.error("[apps] app events not read", err);
          return null;
        })
      : null;
  const view = read ?? { win, now };
  return {
    events: read?.events ?? null,
    win: view.win,
    now: view.now,
    counts: issueCounts(db, [app], view.win.from),
    eventsBefore: read?.before ?? null,
    fresh: app.firstEventAt === null ? null : freshIssues(db, app.id, view.win),
    than: BEFORE[pick.range],
    // One read: the project's deploys take the place of the app's releases.
    markers: app.projectId
      ? deployMarkers(db, app.teamId, app.projectId, view.win.from, view.win.to)
      : releaseMarkers(db, [app], view.win.from, view.win.to).map((m) => ({
          at: m.at,
          label: m.version,
        })),
    markerNoun: app.projectId ? "Deploy" : "Release",
  };
}
