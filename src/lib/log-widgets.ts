import { GROUPED, type ChClient, type ChParams } from "./clickhouse";
import {
  LOG_LEVELS,
  logWhere,
  parseLogQuery,
  type LogLevelLike,
} from "./log-query";
import { colorValue, type SchemaColor } from "./schema-colors";
import type {
  Series,
  WidgetContext,
  WidgetQuery,
  WidgetResult,
  WidgetRow,
} from "./widgets";

/**
 * Dashboard widgets over log lines: the
 * "logs" measure, lines that match a search grouped by level, service,
 * environment or an attribute, for the bar, line, number and table kinds;
 * and the log stream, a search's newest lines. runWidget in
 * src/lib/widgets.ts hands queries here with its caps, so they wait their
 * turn with the events'. A search the Logs area would take reads the
 * lines; without one, by level or environment, the per-minute volume
 * table is read instead.
 */

export const STREAM_LINES = 20;
const STREAM_BODY_MAX = 500;
/** Raw groups one query brings back at most. */
const RAW_GROUPS = 500;

/** The colour of each severity range, as an app's levels have them. */
const LEVEL_COLORS: Record<LogLevelLike, SchemaColor> = {
  fatal: "crimson",
  error: "red",
  warning: "amber",
  info: "ink",
  debug: "ash",
  trace: "ash",
};

/** One line of a log stream. */
export interface StreamLine {
  /** `<ts in nanoseconds>-<16 hex>`, as the Logs area names a line. */
  id: string;
  appNum: number;
  at: number;
  severity: number;
  /** The level as sent, or its range's name. */
  level: string;
  /** The severity range: trace, debug, info, warning, error or fatal. */
  like: LogLevelLike;
  service: string;
  environment: string;
  body: string;
}

/** What runWidget passes on: its empty result, its buckets and its caps. */
export interface LogWidgetKit {
  empty: WidgetResult;
  buckets: number;
  limited: <T>(fn: () => Promise<T>) => Promise<T>;
  other: string;
  rowsMax: number;
  seriesMax: number;
}

/** The range a stored severity_range (1 trace to 6 fatal) stands for. */
function rangeOfIndex(i: number): (typeof LOG_LEVELS)[number] {
  return LOG_LEVELS.find((l) => l.from === (i - 1) * 4 + 1) ?? LOG_LEVELS[3];
}

/** A severity number as its range's index, as errors.logs_volume keeps it. */
const RANGE_SQL = "toUInt8(intDiv(greatest(severity_number, 1) - 1, 4) + 1)";

interface Source {
  table: string;
  time: string;
  measure: string;
  group: string;
  where: string;
  params: ChParams;
}

/**
 * Where a query reads: the volume table when it has no search and groups
 * by nothing, level or environment, else the lines themselves.
 */
function sourceOf(ctx: WidgetContext, q: WidgetQuery, stream: boolean): Source {
  const parsed = parseLogQuery(q.search);
  if (!parsed.ok) throw new Error(`log widget search: ${parsed.error}`);
  const params: ChParams = {
    apps: ctx.apps.map((a) => a.num),
    env: ctx.env ?? "",
    from: ctx.from,
    to: ctx.to,
  };
  const envCond = "({env:String} = '' OR environment = {env:String})";
  const volume =
    !stream &&
    parsed.query.clauses.length === 0 &&
    (q.groupBy === "none" ||
      q.groupBy === "level" ||
      q.groupBy === "environment");
  if (volume) {
    params.fromS = Math.floor(ctx.from / 1000);
    params.toS = Math.ceil(ctx.to / 1000);
    return {
      table: "errors.logs_volume",
      time: "toUnixTimestamp(minute) * 1000",
      measure: "sum(lines)",
      group:
        q.groupBy === "level"
          ? "toString(severity_range)"
          : q.groupBy === "environment"
            ? "environment"
            : "''",
      where: [
        "app_num IN {apps:Array(UInt32)}",
        "minute >= toDateTime({fromS:UInt32}, 'UTC')",
        "minute < toDateTime({toS:UInt32}, 'UTC')",
        envCond,
      ].join("\n AND "),
      params,
    };
  }
  const w = logWhere(parsed.query, "wq");
  Object.assign(params, w.params);
  let group = "''";
  if (q.groupBy === "level") group = `toString(${RANGE_SQL})`;
  else if (q.groupBy === "service") group = "service";
  else if (q.groupBy === "environment") group = "environment";
  else if (q.groupBy === "field" && q.field) {
    params.wgk = q.field;
    group = "attributes[{wgk:String}]";
  }
  return {
    table: "errors.logs",
    time: "toUnixTimestamp64Milli(ts)",
    measure: "count()",
    group,
    where: [
      "app_num IN {apps:Array(UInt32)}",
      "ts >= fromUnixTimestamp64Milli({from:Int64})",
      "ts < fromUnixTimestamp64Milli({to:Int64})",
      envCond,
      `(${w.sql})`,
    ].join("\n AND "),
    params,
  };
}

/** How a group shows: a level's range by its name and colour, else as written. */
function shown(
  q: WidgetQuery,
  g: string,
): { label: string; color: string | null; rank: number } {
  if (q.groupBy === "level") {
    const r = rangeOfIndex(Number(g));
    return {
      label: r.like.charAt(0).toUpperCase() + r.like.slice(1),
      color: colorValue(LEVEL_COLORS[r.like]),
      rank: r.from,
    };
  }
  if (q.groupBy === "none") return { label: "Log lines", color: null, rank: 0 };
  return { label: g === "" ? "(none)" : g, color: null, rank: 0 };
}

/** The newest lines of a search in the range, newest first. */
async function streamOf(
  ch: ChClient,
  ctx: WidgetContext,
  q: WidgetQuery,
  n: number,
  kit: LogWidgetKit,
): Promise<StreamLine[]> {
  const s = sourceOf(ctx, q, true);
  const rows = await kit.limited(() =>
    ch.query<{
      app_num: number;
      tsn: string;
      hid: string;
      at: string;
      sev: number;
      st: string;
      service: string;
      environment: string;
      body: string;
    }>(
      `SELECT app_num, toString(toUnixTimestamp64Nano(ts)) AS tsn,
         lower(leftPad(hex(id), 16, '0')) AS hid,
         toUnixTimestamp64Milli(ts) AS at, severity_number AS sev,
         severity_text AS st, service, environment,
         substringUTF8(body, 1, {cut:UInt32}) AS body
       FROM errors.logs WHERE ${s.where}
       ORDER BY ts DESC LIMIT {n:UInt32}`,
      { ...s.params, n, cut: STREAM_BODY_MAX },
    ),
  );
  return rows.map((r) => {
    const sev = Number(r.sev);
    const range =
      LOG_LEVELS.find((l) => sev >= l.from && sev <= l.to) ?? LOG_LEVELS[3];
    return {
      id: `${r.tsn}-${r.hid}`,
      appNum: Number(r.app_num),
      at: Number(r.at),
      severity: sev,
      level: r.st || range.like,
      like: range.like,
      service: r.service,
      environment: r.environment,
      body: r.body,
    };
  });
}

export async function runLogWidget(
  ch: ChClient,
  ctx: WidgetContext,
  q: WidgetQuery,
  want: { series?: number; rows?: boolean; lines?: number },
  kit: LogWidgetKit,
): Promise<WidgetResult> {
  const { empty } = kit;
  if (ctx.apps.length === 0) return empty;
  if (want.lines)
    return {
      ...empty,
      lines: await streamOf(
        ch,
        ctx,
        q,
        Math.min(want.lines, STREAM_LINES),
        kit,
      ),
    };
  const s = sourceOf(ctx, q, false);
  const params = { ...s.params, lim: RAW_GROUPS };
  const totals: number[] = [];
  const raw: { g: string; m: string }[] = [];
  await Promise.all([
    kit
      .limited(() =>
        ch.query<{ m: string }>(
          `SELECT ${s.measure} AS m FROM ${s.table} WHERE ${s.where}`,
          params,
        ),
      )
      .then((r) => {
        totals.push(Number(r[0]?.m ?? 0));
      }),
    ...(want.rows || want.series
      ? [
          kit
            .limited(() =>
              ch.query<{ g: string; m: string }>(
                `SELECT ${s.group} AS g, ${s.measure} AS m
                 FROM ${s.table} WHERE ${s.where}
                 GROUP BY g ORDER BY m DESC LIMIT {lim:UInt32}`,
                params,
                GROUPED,
              ),
            )
            .then((r) => {
              raw.push(...r);
            }),
        ]
      : []),
  ]);
  const total = totals.reduce((a, b) => a + b, 0);
  const ranked = raw
    .map((r) => ({ g: String(r.g), value: Number(r.m), ...shown(q, r.g) }))
    .sort((x, y) => y.value - x.value);
  const rows: WidgetRow[] = ranked.slice(0, kit.rowsMax).map((r) => ({
    key: r.g,
    label: r.label,
    color: r.color,
    value: r.value,
  }));
  const out: WidgetResult = { ...empty, total, groups: ranked.length, rows };
  if (!want.series) return out;

  // Over time: the largest groups each on their own, the rest as "Other".
  const keep = ranked.slice(0, kit.seriesMax).map((r) => r.g);
  const points = await kit.limited(() =>
    ch.query<{ sg: string; b: string; m: string }>(
      `WITH ${s.group} AS g
       SELECT if(has({keep:Array(String)}, g), g, {other:String}) AS sg,
         intDiv(${s.time} - {from:Int64}, {bucket:Int64}) AS b,
         ${s.measure} AS m
       FROM ${s.table} WHERE ${s.where}
       GROUP BY sg, b`,
      { ...params, keep, other: kit.other, bucket: empty.bucketMs },
      GROUPED,
    ),
  );
  const byKey = new Map(ranked.map((r) => [r.g, r]));
  const series = new Map<string, Series>();
  for (const p of points) {
    const key = p.sg === kit.other || !byKey.has(p.sg) ? kit.other : p.sg;
    let line = series.get(key);
    if (!line) {
      const r = byKey.get(key);
      line = {
        key,
        label: r ? r.label : "Other",
        color: r ? r.color : null,
        points: Array<number>(kit.buckets).fill(0),
        total: 0,
      };
      series.set(key, line);
    }
    const i = Math.min(kit.buckets - 1, Math.max(0, Number(p.b)));
    line.points[i] += Number(p.m);
  }
  const keptSum = keep.reduce((n, k) => n + (byKey.get(k)?.value ?? 0), 0);
  for (const line of series.values())
    line.total =
      line.key === kit.other
        ? Math.max(0, total - keptSum)
        : (byKey.get(line.key)?.value ?? 0);
  out.series = [...series.values()].sort((x, y) =>
    q.groupBy === "level"
      ? (byKey.get(y.key)?.rank ?? -1) - (byKey.get(x.key)?.rank ?? -1)
      : x.key === kit.other
        ? 1
        : y.key === kit.other
          ? -1
          : y.total - x.total,
  );
  return out;
}
