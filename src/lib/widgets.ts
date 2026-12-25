import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@/db";
import { app, issue, issueHash, type App } from "@/db/schema";
import {
  CATEGORY_COLORS,
  SchemaLookup,
  appSchemas,
  colorValue,
  type SchemaColor,
} from "./app-schema";
import { GROUPED, type ChClient, type ChParams } from "./clickhouse";
import {
  eventSearchSql,
  EXPLORE_SEARCH_MAX,
  fieldCount,
  readExploreSearch,
} from "./explore-search";
import { parseLogQuery } from "./log-query";
import { runLogWidget, type StreamLine } from "./log-widgets";
import { EVENT_DIALECT, parseSearch } from "./search-query";
import { shortId } from "./issues";
import { rulesByNum } from "./schema-sync";
import {
  FIELD_KEYS_MAX,
  FIELDS_MAX,
  fieldSql,
  perAppIn,
  ruleBatches,
  schemaSql,
  type FieldFilter,
  type RuleFields,
} from "./schema-sql";

/**
 * One query shape for every dashboard panel: the
 * app's own dashboard and the widgets teams make. It runs over
 * errors.events with each app's rules read as the pull reads them and its
 * filters per app, then folds raw values through each app's schema, so a
 * merged spelling counts as its target and a level takes its label and
 * colour.
 */

/** "logs" counts log lines that match a search; src/lib/log-widgets.ts reads them. */
export const MEASURES = ["events", "users", "logs"] as const;
export type Measure = (typeof MEASURES)[number];

export const GROUP_BYS = [
  "none",
  "level",
  "category",
  "environment",
  "release",
  "field",
  "issue",
  "service",
] as const;
export type GroupBy = (typeof GROUP_BYS)[number];

/** What log lines group by: a level's range, a column, or an attribute (field). */
export const LOG_GROUP_BYS = [
  "none",
  "level",
  "service",
  "environment",
  "field",
] as const satisfies readonly GroupBy[];

export const WIDGET_SEARCH =
  "The search (/docs/search): for events and users as Explore reads it, up to 200 characters; for log lines (measure logs) and log streams as Logs reads it, field then an attribute's key.";

export const MEASURE_NAMES: Record<Measure, string> = {
  events: "Events",
  users: "Users",
  logs: "Log lines",
};

export const GROUP_NAMES: Record<GroupBy, string> = {
  none: "Nothing",
  level: "Level",
  category: "Category",
  environment: "Environment",
  release: "Release",
  field: "A field",
  issue: "Issue",
  service: "Service",
};

export interface WidgetQuery {
  /** App ids; none means the apps chosen in the filter bar. */
  apps: string[];
  measure: Measure;
  groupBy: GroupBy;
  /** The field to group by, for groupBy "field". */
  field: string | null;
  /** Levels and categories to keep, by key or label; none for all. */
  levels: string[];
  categories: string[];
  /** Fields that must hold a value, by key or label. */
  fields: { key: string; value: string }[];
  /** One phrase in the title, culprit or message. */
  text: string;
  /**
   * The search box: for events and users as Explore
   * reads it (src/lib/explore-search.ts); for the logs measure and log
   * streams as the Logs area does (src/lib/log-query.ts), their field
   * then an attribute's key.
   */
  search: string;
}

export const EMPTY_QUERY: WidgetQuery = {
  apps: [],
  measure: "events",
  groupBy: "level",
  field: null,
  levels: [],
  categories: [],
  fields: [],
  text: "",
  search: "",
};

/** A query refused, with a message meant for people. */
export class WidgetError extends Error {}

const LIST_MAX = 20;
/** As many apps as the filter bar can choose. */
export const APPS_MAX = 50;
const TEXT_MAX = 200;

function strings(
  v: unknown,
  what: string,
  max = 64,
  most = LIST_MAX,
): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string"))
    throw new WidgetError(`${what} must be a list of words.`);
  if (v.length > most) throw new WidgetError(`${what} names at most ${most}.`);
  return (v as string[]).map((x) => x.trim().slice(0, max)).filter(Boolean);
}

/** A stored or sent query, checked; unknown keys are dropped. */
export function readWidgetQuery(raw: unknown): WidgetQuery {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new WidgetError("A widget's query must be an object.");
  const r = raw as Record<string, unknown>;
  const measure = r.measure ?? "events";
  if (!(MEASURES as readonly unknown[]).includes(measure))
    throw new WidgetError(
      `measure is ${MEASURES.slice(0, -1).join(", ")} or ${MEASURES.at(-1)}.`,
    );
  const groupBy = r.groupBy ?? "none";
  if (!(GROUP_BYS as readonly unknown[]).includes(groupBy))
    throw new WidgetError(`groupBy is one of ${GROUP_BYS.join(", ")}.`);
  if (measure === "logs") return readLogQuery(r, groupBy as GroupBy);
  if (groupBy === "service")
    throw new WidgetError("Only log lines group by service.");
  const field =
    typeof r.field === "string" && r.field.trim() !== ""
      ? r.field.trim().slice(0, 200)
      : null;
  if (groupBy === "field" && field === null)
    throw new WidgetError("Grouping by a field needs the field.");
  const fieldsRaw = r.fields ?? [];
  if (!Array.isArray(fieldsRaw))
    throw new WidgetError("fields must be a list of key and value.");
  if (fieldsRaw.length > FIELDS_MAX)
    throw new WidgetError(`fields names at most ${FIELDS_MAX}.`);
  const fields = fieldsRaw.map((f) => {
    const x = (f ?? {}) as Record<string, unknown>;
    if (typeof x.key !== "string" || typeof x.value !== "string")
      throw new WidgetError("Each field has a key and a value.");
    return { key: x.key.trim().slice(0, 200), value: x.value.slice(0, 200) };
  });
  return {
    apps: strings(r.apps, "apps", 64, APPS_MAX),
    measure: measure as Measure,
    groupBy: groupBy as GroupBy,
    field,
    levels: strings(r.levels, "levels"),
    categories: strings(r.categories, "categories"),
    fields: fields.filter((f) => f.key !== ""),
    text: typeof r.text === "string" ? r.text.slice(0, TEXT_MAX) : "",
    search: eventSearchOf(r.search),
  };
}

/** An events query's search, as Explore's box takes it: read now, its fields read when it runs. */
function eventSearchOf(raw: unknown): string {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string")
    throw new WidgetError("search is Explore's search, as text.");
  const search = raw.trim();
  if (search.length > EXPLORE_SEARCH_MAX)
    throw new WidgetError(
      `search is at most ${EXPLORE_SEARCH_MAX} characters.`,
    );
  const parsed = parseSearch(search, EVENT_DIALECT);
  if (!parsed.ok) throw new WidgetError(`search: ${parsed.error}`);
  return search;
}

/**
 * A query of log lines: apps, a search the Logs area would take, and a
 * group of LOG_GROUP_BYS, an attribute's key in `field`. What only events
 * have is dropped.
 */
function readLogQuery(
  r: Record<string, unknown>,
  groupBy: GroupBy,
): WidgetQuery {
  if (!(LOG_GROUP_BYS as readonly string[]).includes(groupBy))
    throw new WidgetError(
      `Log lines group by ${LOG_GROUP_BYS.join(", ")}; field is an attribute's key.`,
    );
  if (r.search !== undefined && typeof r.search !== "string")
    throw new WidgetError("search is the Logs search, as text.");
  const search = typeof r.search === "string" ? r.search.trim() : "";
  const parsed = parseLogQuery(search);
  if (!parsed.ok) throw new WidgetError(`search: ${parsed.error}`);
  const field =
    typeof r.field === "string" && r.field.trim() !== ""
      ? r.field.trim().slice(0, 128)
      : null;
  if (groupBy === "field" && field === null)
    throw new WidgetError("Grouping by an attribute needs its key in field.");
  return {
    ...EMPTY_QUERY,
    apps: strings(r.apps, "apps", 64, APPS_MAX),
    measure: "logs",
    groupBy,
    field: groupBy === "field" ? field : null,
    search,
  };
}

export interface WidgetContext {
  /** The apps the query reads: the team's, already chosen. */
  apps: App[];
  env: string | null;
  from: number;
  to: number;
}

export interface Series {
  key: string;
  label: string;
  /** A CSS colour, or null for the chart's own. */
  color: string | null;
  points: number[];
  total: number;
}

export interface WidgetRow {
  key: string;
  label: string;
  color: string | null;
  value: number;
  /** For rows grouped by issue: the issue's page and short id. */
  href?: string;
  shortId?: string;
  /** For rows grouped by issue: its level's name and severity range. */
  level?: { label: string; like: string };
}

export interface WidgetResult {
  from: number;
  to: number;
  bucketMs: number;
  /** Over time, one per group: the eight largest, then "Other". */
  series: Series[];
  total: number;
  /** The largest groups, most first. */
  rows: WidgetRow[];
  /** How many groups there were, before the largest were kept. */
  groups: number;
  /** For a log stream: its newest lines, newest first. */
  lines?: StreamLine[];
}

/** Series a chart shows before the rest fold into "Other". */
export const SERIES_MAX = 8;
/** Rows a table shows. */
export const ROWS_MAX = 10;
/** Raw groups one query brings back at most. */
const RAW_GROUPS = 500;
export const OTHER = "\u0001other";

/**
 * Widget queries in flight at once, across every page this process
 * serves: a dashboard of thirty widgets waits its turn rather than
 * putting ninety scans on the errors box together.
 */
export const QUERIES_AT_ONCE = 6;
let running = 0;
const waiting: (() => void)[] = [];

async function limited<T>(fn: () => Promise<T>): Promise<T> {
  if (running < QUERIES_AT_ONCE) running++;
  else await new Promise<void>((go) => waiting.push(go));
  try {
    return await fn();
  } finally {
    // The slot passes to the next in line, or frees.
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

interface Batch {
  apps: number[];
  rules: Map<number, RuleFields[]>;
}

/** Apps' rules in batches a query can carry; apps without rules ride with the first. */
function batchesOf(db: Db, nums: number[]): Batch[] {
  const rules = rulesByNum(db, nums);
  const batches = ruleBatches(rules);
  const plain = nums.filter((n) => !rules.has(n));
  if (batches.length === 0) batches.push(new Map());
  return batches
    .map((b, i) => ({
      apps: [...b.keys(), ...(i === 0 ? plain : [])],
      rules: b,
    }))
    .filter((b) => b.apps.length > 0);
}

/** Per app, the raw values some shown names stand for. */
function perApp(
  names: string[],
  lookups: Map<number, SchemaLookup>,
  keysOf: (l: SchemaLookup, name: string) => string[],
): Map<number, string[]> | undefined {
  if (names.length === 0) return undefined;
  return new Map(
    [...lookups].map(([num, l]) => [
      num,
      [...new Set(names.flatMap((n) => keysOf(l, n)))],
    ]),
  );
}

/** A field by name per app: its keys where the app has it, the raw tag elsewhere. */
function fieldKeysByApp(
  name: string,
  lookups: Map<number, SchemaLookup>,
): Map<number, string[]> {
  return new Map(
    [...lookups].map(([num, l]) => [
      num,
      (l.knowsField(name) ? l.fieldKeys(name) : [name]).slice(
        0,
        FIELD_KEYS_MAX,
      ),
    ]),
  );
}

/** The first non-empty tag of a field's keys, per app. */
function fieldGroupSql(
  byApp: Map<number, string[]>,
  apps: number[],
  params: ChParams,
): string {
  const groups = new Map<string, { keys: string[]; apps: number[] }>();
  for (const num of apps) {
    const keys = byApp.get(num) ?? [];
    const id = JSON.stringify(keys);
    const g = groups.get(id) ?? { keys, apps: [] };
    g.apps.push(num);
    groups.set(id, g);
  }
  const branches = [...groups.values()].map((g, i) => {
    params[`wga${i}`] = g.apps;
    const tags = g.keys.map((k, j) => {
      params[`wgk${i}_${j}`] = k;
      return `tags[{wgk${i}_${j}:String}]`;
    });
    return `app_num IN {wga${i}:Array(UInt32)}, arrayFirst(x -> x != '', [${tags.join(", ")}, ''])`;
  });
  return `multiIf(${branches.join(", ")}, '')`;
}

function groupSql(q: WidgetQuery): string {
  switch (q.groupBy) {
    case "none":
      return "''";
    case "level":
      return "lvl";
    case "category":
      return "cat";
    case "environment":
      return "environment";
    case "release":
      return "release";
    case "issue":
      return "toString(group_hash)";
    case "field":
      return "fld";
    // Events have no service; readWidgetQuery refuses it for them.
    case "service":
      return "''";
  }
}

const MEASURE_SQL: Record<Measure, string> = {
  events: "count()",
  users: "uniqExactIf(user_key, user_key != '')",
  // Read by src/lib/log-widgets.ts, never over events.
  logs: "count()",
};

interface Raw {
  app_num: number;
  g: string;
  b?: string;
  m: string;
}

/** How a raw group shows, folded through its app's schema. */
interface Shown {
  key: string;
  label: string;
  color: string | null;
  /** Orders levels by severity; others by size. */
  rank: number;
  /** For an issue: its short id. */
  shortId?: string;
  /** For an issue: its level's name and severity range. */
  level?: { label: string; like: string };
}

interface Asked {
  batch: Batch;
  head: string;
  where: string;
  params: ChParams;
}

/** A query's apps, their schemas and the SQL pieces every one of its statements shares. */
interface Prepared {
  byNum: Map<number, App>;
  lookups: Map<number, SchemaLookup>;
  asked: Asked[];
  group: string;
  measure: string;
}

function prepare(
  db: Db,
  ctx: WidgetContext,
  q: WidgetQuery,
  bucketMs: number,
): Prepared {
  const byNum = new Map(ctx.apps.map((a) => [a.num, a]));
  const schemas = appSchemas(db, ctx.apps);
  const lookups = new Map(
    ctx.apps.map((a) => [a.num, new SchemaLookup(schemas.get(a.id)!)]),
  );
  // The search box reads as Explore reads it, through these apps' schemas.
  const read = readExploreSearch(q.search, lookups);
  if (!read.ok) throw new WidgetError(`search: ${read.error}`);
  const named = read.clauses.flat().reduce((n, t) => n + fieldCount(t), 0);
  if (q.fields.length + read.fields.length + named > FIELDS_MAX)
    throw new WidgetError(`A widget names at most ${FIELDS_MAX} fields.`);
  const levels = perApp([...q.levels, ...read.levels], lookups, (l, n) =>
    l.levelKeys(n),
  );
  const categories = perApp(
    [...q.categories, ...read.categories],
    lookups,
    (l, n) => l.categoryKeys(n),
  );
  const fields: FieldFilter[] = [
    ...q.fields.map((f) => ({
      value: f.value,
      keysByApp: fieldKeysByApp(f.key, lookups),
      rawKey: f.key,
    })),
    ...read.fields,
  ];
  const group = groupSql(q);
  const measure = MEASURE_SQL[q.measure];
  const asked: Asked[] = batchesOf(db, [...byNum.keys()]).map((batch) => {
    const s = schemaSql(batch.rules, "wr");
    const lv = perAppIn("lvl", levels, batch.apps, "wl");
    const ct = perAppIn("cat", categories, batch.apps, "wc");
    const fs = fieldSql(fields, batch.apps, "wf");
    const ws = eventSearchSql(read.clauses, batch.apps, "ws");
    const params: ChParams = {
      ...s.params,
      ...lv.params,
      ...ct.params,
      ...fs.params,
      ...ws.params,
      apps: batch.apps,
      env: ctx.env ?? "",
      text: q.text,
      from: ctx.from,
      to: ctx.to,
      bucket: bucketMs,
      lim: RAW_GROUPS,
    };
    const fld =
      q.groupBy === "field" && q.field
        ? fieldGroupSql(fieldKeysByApp(q.field, lookups), batch.apps, params)
        : "''";
    const where = [
      "app_num IN {apps:Array(UInt32)}",
      "ts >= fromUnixTimestamp64Milli({from:Int64})",
      "ts < fromUnixTimestamp64Milli({to:Int64})",
      "({env:String} = '' OR environment = {env:String})",
      `({text:String} = ''
        OR positionCaseInsensitiveUTF8(title, {text:String}) > 0
        OR positionCaseInsensitiveUTF8(culprit, {text:String}) > 0
        OR positionCaseInsensitiveUTF8(message, {text:String}) > 0)`,
      lv.cond,
      ct.cond,
      ...fs.conds,
      ...ws.conds,
    ]
      .filter((c): c is string => c !== null)
      .join("\n AND ");
    // Aliases that never share a column's name: one would replace it.
    const head = `WITH ${s.level} AS lvl, ${s.category} AS cat, ${fld} AS fld`;
    return { batch, head, where, params };
  });
  return { byNum, lookups, asked, group, measure };
}

export async function runWidget(
  ch: ChClient,
  db: Db,
  ctx: WidgetContext,
  q: WidgetQuery,
  want: {
    series?: number;
    rows?: boolean;
    seriesMax?: number;
    /** A log stream's newest lines, this many. */
    lines?: number;
  } = {},
): Promise<WidgetResult> {
  const buckets = Math.max(1, Math.min(want.series ?? 0, 240));
  const bucketMs = Math.max(1000, Math.ceil((ctx.to - ctx.from) / buckets));
  const empty: WidgetResult = {
    from: ctx.from,
    to: ctx.to,
    bucketMs,
    series: [],
    total: 0,
    rows: [],
    groups: 0,
    ...(want.lines ? { lines: [] } : {}),
  };
  if (ctx.apps.length === 0) return empty;
  // Log lines take the same caps, through their own queries.
  if (q.measure === "logs" || want.lines)
    return runLogWidget(ch, ctx, q, want, {
      empty,
      buckets,
      limited,
      other: OTHER,
      rowsMax: ROWS_MAX,
      seriesMax: want.seriesMax ?? SERIES_MAX,
    });
  const { byNum, lookups, asked, group, measure } = prepare(
    db,
    ctx,
    q,
    bucketMs,
  );
  // Groups with colours of their own may show more series than the
  // chart order has colours for; the rest stop at the order's length.
  const seriesMax =
    want.seriesMax ??
    (q.groupBy === "level" || q.groupBy === "category"
      ? SERIES_MAX
      : CATEGORY_COLORS.length);

  // First the total and the largest groups. Users are distinct per app
  // and summed across apps, in the total and the groups alike.
  const totals: number[] = [];
  const rows: Raw[] = [];
  await Promise.all(
    asked.flatMap((a) => [
      limited(() =>
        ch.query<{ m: string }>(
          `SELECT sum(m) AS m FROM (
             ${a.head} SELECT app_num, ${measure} AS m
             FROM errors.events WHERE ${a.where} GROUP BY app_num)`,
          a.params,
          GROUPED,
        ),
      ).then((r) => {
        totals.push(Number(r[0]?.m ?? 0));
      }),
      ...(want.rows || want.series
        ? [
            limited(() =>
              ch.query<Raw>(
                `${a.head} SELECT app_num, ${group} AS g, ${measure} AS m
                 FROM errors.events WHERE ${a.where}
                 GROUP BY app_num, g ORDER BY m DESC LIMIT {lim:UInt32}`,
                a.params,
                GROUPED,
              ),
            ).then((r) => {
              rows.push(...r);
            }),
          ]
        : []),
    ]),
  );

  const shown = shownOf(db, q, byNum, lookups, rows);
  const keyOf = (r: { app_num: number; g: string }) =>
    shown.get(`${Number(r.app_num)}\u0000${r.g}`);

  // Rows: raw groups folded into what they show as, most first.
  const { sums, ranked } = foldRows(rows, keyOf);
  const total = totals.reduce((a, b) => a + b, 0);
  const out: WidgetResult = {
    ...empty,
    total,
    groups: ranked.length,
    rows: rowsOf(ranked),
  };
  if (!want.series) return out;

  // Then over time, the largest groups each on their own and every other
  // one as "Other", so a query never brings back more than they make.
  const kept = new Set(ranked.slice(0, seriesMax).map((x) => x.shown.key));
  const keptRaw = keptRawOf(rows, keyOf, kept);
  const points: Point[] = [];
  await Promise.all(
    asked.map((a) =>
      limited(() => seriesPoints(ch, a, group, measure, keptRaw)).then((r) => {
        points.push(...r);
      }),
    ),
  );
  out.series = buildSeries(
    q,
    buckets,
    kept,
    points,
    keyOf,
    sums,
    ranked,
    total,
  );
  return out;
}

interface Folded {
  shown: Shown;
  value: number;
}

/** Raw groups folded into what they show as, most first. */
function foldRows(
  rows: Raw[],
  keyOf: (r: { app_num: number; g: string }) => Shown | undefined,
): { sums: Map<string, Folded>; ranked: Folded[] } {
  const sums = new Map<string, Folded>();
  for (const r of rows) {
    const s = keyOf(r);
    if (!s) continue;
    const had = sums.get(s.key) ?? { shown: s, value: 0 };
    had.value += Number(r.m);
    sums.set(s.key, had);
  }
  return {
    sums,
    ranked: [...sums.values()].sort((x, y) => y.value - x.value),
  };
}

function rowsOf(ranked: Folded[]): WidgetRow[] {
  return ranked.slice(0, ROWS_MAX).map(({ shown: s, value }) => ({
    key: s.key,
    label: s.label,
    color: s.color,
    value,
    ...(s.shortId ? { href: `/app/issues/${s.key}`, shortId: s.shortId } : {}),
    ...(s.level ? { level: s.level } : {}),
  }));
}

/** The raw values of the groups kept as series, per app. */
function keptRawOf(
  rows: Raw[],
  keyOf: (r: { app_num: number; g: string }) => Shown | undefined,
  kept: Set<string>,
): Map<number, string[]> {
  const keptRaw = new Map<number, string[]>();
  for (const r of rows) {
    const s = keyOf(r);
    if (!s || !kept.has(s.key)) continue;
    const num = Number(r.app_num);
    keptRaw.set(num, [...(keptRaw.get(num) ?? []), r.g]);
  }
  return keptRaw;
}

type Point = Raw & { b: string };

/** The measure per app, kept group (the rest as "Other") and bar. */
async function seriesPoints(
  ch: ChClient,
  a: Asked,
  group: string,
  measure: string,
  keptRaw: Map<number, string[]>,
): Promise<Point[]> {
  const params: ChParams = { ...a.params, other: OTHER };
  const keep = a.batch.apps
    .filter((num) => keptRaw.has(num))
    .map((num, i) => {
      params[`wka${i}`] = num;
      params[`wkg${i}`] = keptRaw.get(num)!;
      return `(app_num = {wka${i}:UInt32} AND has({wkg${i}:Array(String)}, g))`;
    });
  const sg =
    keep.length === 0
      ? "{other:String}"
      : `if(${keep.join(" OR ")}, g, {other:String})`;
  // The group in the WITH clause: only its series is grouped by.
  const r = await ch.query<{
    app_num: number;
    sg: string;
    b: string;
    m: string;
  }>(
    `${a.head}, ${group} AS g SELECT app_num, ${sg} AS sg,
       intDiv(toUnixTimestamp64Milli(ts) - {from:Int64}, {bucket:Int64}) AS b,
       ${measure} AS m
     FROM errors.events WHERE ${a.where}
     GROUP BY app_num, sg, b`,
    params,
    GROUPED,
  );
  return r.map((x) => ({ app_num: x.app_num, g: x.sg, b: x.b, m: x.m }));
}

/** The lines of a chart: the kept groups, then "Other", with their legend totals. */
function buildSeries(
  q: WidgetQuery,
  buckets: number,
  kept: Set<string>,
  points: Point[],
  keyOf: (r: { app_num: number; g: string }) => Shown | undefined,
  sums: Map<string, Folded>,
  ranked: Folded[],
  total: number,
): Series[] {
  const series = new Map<string, Series>();
  const rankOf = new Map<string, number>();
  for (const r of points) {
    const s = r.g === OTHER ? null : keyOf(r);
    const key = s && kept.has(s.key) ? s.key : OTHER;
    let line = series.get(key);
    if (!line) {
      line = {
        key,
        label: key === OTHER ? "Other" : s!.label,
        color: key === OTHER ? null : s!.color,
        points: Array<number>(buckets).fill(0),
        total: 0,
      };
      series.set(key, line);
      rankOf.set(key, key === OTHER ? -Infinity : s!.rank);
    }
    const i = Math.min(buckets - 1, Math.max(0, Number(r.b)));
    line.points[i] += Number(r.m);
  }
  // Legend totals as the rows count them, not added up over buckets.
  const keptSum = [...kept].reduce((n, k) => n + (sums.get(k)?.value ?? 0), 0);
  for (const line of series.values())
    line.total =
      line.key === OTHER
        ? q.measure === "events"
          ? Math.max(0, total - keptSum)
          : ranked
              .filter((x) => !kept.has(x.shown.key))
              .reduce((n, x) => n + x.value, 0)
        : (sums.get(line.key)?.value ?? 0);
  return [...series.values()].sort((x, y) =>
    q.groupBy === "level"
      ? (rankOf.get(y.key) ?? 0) - (rankOf.get(x.key) ?? 0)
      : x.key === OTHER
        ? 1
        : y.key === OTHER
          ? -1
          : y.total - x.total,
  );
}

/** An app's events by level over time, and its users: one app of runAppLevels. */
export interface AppLevels {
  levels: WidgetResult;
  users: number;
}

/**
 * Several apps' events by level over time, and their users, for the
 * dashboards list: one statement for the totals and users, one for the
 * levels and one for the bars, whatever the number of apps (each app read
 * as runWidget with the level group and the series reads it).
 */
export async function runAppLevels(
  ch: ChClient,
  db: Db,
  ctx: WidgetContext,
  buckets: number,
): Promise<Map<string, AppLevels>> {
  const out = new Map<string, AppLevels>();
  if (ctx.apps.length === 0) return out;
  const q: WidgetQuery = { ...EMPTY_QUERY, groupBy: "level" };
  const bucketMs = Math.max(1000, Math.ceil((ctx.to - ctx.from) / buckets));
  const { byNum, lookups, asked, group, measure } = prepare(
    db,
    ctx,
    q,
    bucketMs,
  );
  const totals = new Map<number, { events: number; users: number }>();
  const rows: Raw[] = [];
  await Promise.all(
    asked.flatMap((a) => [
      limited(() =>
        ch.query<{ app_num: number; n: string; u: string }>(
          `${a.head} SELECT app_num, count() AS n, ${MEASURE_SQL.users} AS u
           FROM errors.events WHERE ${a.where} GROUP BY app_num`,
          a.params,
          GROUPED,
        ),
      ).then((r) => {
        for (const x of r)
          totals.set(Number(x.app_num), {
            events: Number(x.n),
            users: Number(x.u),
          });
      }),
      limited(() =>
        ch.query<Raw>(
          `${a.head} SELECT app_num, ${group} AS g, ${measure} AS m
           FROM errors.events WHERE ${a.where}
           GROUP BY app_num, g
           ORDER BY m DESC LIMIT {lim:UInt32} BY app_num
           LIMIT {cap:UInt32}`,
          { ...a.params, cap: RAW_GROUPS * a.batch.apps.length },
          GROUPED,
        ),
      ).then((r) => {
        rows.push(...r);
      }),
    ]),
  );
  const shown = shownOf(db, q, byNum, lookups, rows);
  const keyOf = (r: { app_num: number; g: string }) =>
    shown.get(`${Number(r.app_num)}\u0000${r.g}`);
  // Each app's groups on their own, then every app's bars in one pass.
  const rowsByApp = Map.groupBy(rows, (r) => Number(r.app_num));
  const folded = new Map(
    [...rowsByApp].map(([num, mine]) => [num, foldRows(mine, keyOf)]),
  );
  const kept = new Map(
    [...folded].map(([num, f]) => [
      num,
      new Set(f.ranked.slice(0, SERIES_MAX).map((x) => x.shown.key)),
    ]),
  );
  const keptRaw = new Map<number, string[]>();
  for (const [num, mine] of rowsByApp)
    for (const [n, raw] of keptRawOf(mine, keyOf, kept.get(num)!))
      keptRaw.set(n, raw);
  const points: Point[] = [];
  await Promise.all(
    asked.map((a) =>
      limited(() => seriesPoints(ch, a, group, measure, keptRaw)).then((r) => {
        points.push(...r);
      }),
    ),
  );
  const pointsByApp = Map.groupBy(points, (x) => Number(x.app_num));
  for (const [num, a] of byNum) {
    const mine = totals.get(num) ?? { events: 0, users: 0 };
    const f = folded.get(num) ?? { sums: new Map(), ranked: [] };
    const keptHere = kept.get(num) ?? new Set<string>();
    out.set(a.id, {
      users: mine.users,
      levels: {
        from: ctx.from,
        to: ctx.to,
        bucketMs,
        total: mine.events,
        groups: f.ranked.length,
        rows: rowsOf(f.ranked),
        series: buildSeries(
          q,
          buckets,
          keptHere,
          pointsByApp.get(num) ?? [],
          keyOf,
          f.sums,
          f.ranked,
          mine.events,
        ),
      },
    });
  }
  return out;
}

/** Raw (category, issue) groups one app's section query keeps per category. */
const RAW_PER_CATEGORY = 50;

/**
 * The largest issues of several categories in one query, grouped by
 * (category, group hash): what one runWidget per category asked in two
 * statements each, for the dashboard's category sections. `categories`
 * are the categories' keys; `q` is the rest of the query (its own
 * categories are replaced). Each category gets its `perCategory` largest
 * issues, most events first, merged hashes as one issue.
 */
export async function runCategoryIssues(
  ch: ChClient,
  db: Db,
  ctx: WidgetContext,
  q: WidgetQuery,
  categories: string[],
  perCategory: number,
): Promise<Map<string, WidgetRow[]>> {
  const out = new Map<string, WidgetRow[]>(categories.map((c) => [c, []]));
  if (ctx.apps.length === 0 || categories.length === 0) return out;
  const asked = {
    ...q,
    groupBy: "issue" as const,
    categories,
    measure: "events" as const,
  };
  const {
    byNum,
    lookups,
    asked: batches,
    measure,
  } = prepare(db, ctx, asked, 1000);
  const rows: (Raw & { c: string })[] = [];
  await Promise.all(
    batches.map((a) =>
      limited(() =>
        ch.query<Raw & { c: string }>(
          `${a.head} SELECT app_num, cat AS c, toString(group_hash) AS g, ${measure} AS m
           FROM errors.events WHERE ${a.where}
           GROUP BY app_num, c, g
           ORDER BY m DESC LIMIT {per:UInt32} BY app_num, c
           LIMIT {lim:UInt32}`,
          { ...a.params, per: RAW_PER_CATEGORY },
          GROUPED,
        ),
      ).then((r) => {
        rows.push(...r);
      }),
    ),
  );
  const issues = shownOf(db, asked, byNum, lookups, rows);
  const sums = new Map<string, Map<string, { shown: Shown; value: number }>>();
  for (const r of rows) {
    const issue = issues.get(`${Number(r.app_num)}\u0000${r.g}`);
    if (!issue) continue;
    const category = lookups.get(Number(r.app_num))?.category(r.c);
    if (!category || !out.has(category.key)) continue;
    const inCategory = sums.get(category.key) ?? new Map();
    const had = inCategory.get(issue.key) ?? { shown: issue, value: 0 };
    had.value += Number(r.m);
    inCategory.set(issue.key, had);
    sums.set(category.key, inCategory);
  }
  for (const [key, inCategory] of sums)
    out.set(
      key,
      [...inCategory.values()]
        .sort((x, y) => y.value - x.value)
        .slice(0, perCategory)
        .map(({ shown: s, value }) => ({
          key: s.key,
          label: s.label,
          color: s.color,
          value,
          ...(s.shortId
            ? { href: `/app/issues/${s.key}`, shortId: s.shortId }
            : {}),
          ...(s.level ? { level: s.level } : {}),
        })),
    );
  return out;
}

/** Each raw (app, group) as it shows. */
function shownOf(
  db: Db,
  q: WidgetQuery,
  byNum: Map<number, App>,
  lookups: Map<number, SchemaLookup>,
  raw: Raw[],
): Map<string, Shown> {
  const out = new Map<string, Shown>();
  const seen = new Set<string>();
  const color = (c: SchemaColor) => colorValue(c);
  if (q.groupBy === "issue") {
    // Groups are hashes: each becomes its issue, merged hashes as one.
    const byApp = new Map<number, string[]>();
    for (const r of raw) {
      const id = `${Number(r.app_num)}\u0000${r.g}`;
      if (seen.has(id)) continue;
      seen.add(id);
      byApp.set(Number(r.app_num), [
        ...(byApp.get(Number(r.app_num)) ?? []),
        r.g,
      ]);
    }
    for (const [num, hashes] of byApp) {
      const a = byNum.get(num);
      if (!a) continue;
      for (let i = 0; i < hashes.length; i += 500)
        for (const row of db
          .select({ hash: issueHash.groupHash, it: issue })
          .from(issueHash)
          .innerJoin(issue, eq(issue.id, issueHash.issueId))
          .where(
            and(
              eq(issueHash.appId, a.id),
              inArray(issueHash.groupHash, hashes.slice(i, i + 500)),
            ),
          )
          .all()) {
          const level = lookups.get(num)!.level(row.it.level);
          out.set(`${num}\u0000${row.hash}`, {
            key: row.it.id,
            label: row.it.title,
            color: color(level.color),
            rank: row.it.num,
            shortId: shortId(a.slug, row.it.num),
            level: { label: level.label, like: level.like },
          });
        }
    }
    return out;
  }
  for (const r of raw) {
    const num = Number(r.app_num);
    const id = `${num}\u0000${r.g}`;
    if (out.has(id)) continue;
    const l = lookups.get(num);
    if (!l) continue;
    if (q.groupBy === "level") {
      const v = l.level(r.g);
      out.set(id, {
        key: v.key,
        label: v.label,
        color: color(v.color),
        rank: v.severity,
      });
    } else if (q.groupBy === "category") {
      const v = l.category(r.g);
      out.set(
        id,
        v
          ? { key: v.key, label: v.label, color: color(v.color), rank: 0 }
          : { key: "", label: "No category", color: null, rank: 0 },
      );
    } else if (q.groupBy === "none")
      out.set(id, {
        key: "",
        label: MEASURE_NAMES[q.measure],
        color: null,
        rank: 0,
      });
    else
      out.set(id, {
        key: r.g,
        label: r.g === "" ? "(none)" : r.g,
        color: null,
        rank: 0,
      });
  }
  return out;
}

/** The team's apps a query names, or the chosen ones when it names none. */
export function widgetApps(
  db: Db,
  teamId: string,
  q: WidgetQuery,
  chosen: string[],
): App[] {
  const ids = q.apps.length > 0 ? q.apps : chosen;
  if (ids.length === 0) return [];
  return db
    .select()
    .from(app)
    .where(and(eq(app.teamId, teamId), inArray(app.id, ids)))
    .all();
}
