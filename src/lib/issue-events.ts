import { GROUPED, type ChClient, type ChParams } from "./clickhouse";
import { eventSearchSql, type EventTerm } from "./explore-search";
import {
  fieldSql,
  perAppIn,
  ruleBatches,
  schemaSql,
  type FieldFilter,
  type RuleFields,
} from "./schema-sql";

/**
 * An issue's events in ClickHouse: one event's stored body, the events
 * either side of it, the issue's tag values and its counts. Every query
 * names the app's number and the issue's hashes, so nothing reaches
 * another app's events.
 */

export interface EventRef {
  id: string;
  ts: number;
}

export interface FoundEvent extends EventRef {
  body: string;
  previous: EventRef | null;
  next: EventRef | null;
}

/** Times come back as "at": an alias named ts would hide the column in WHERE. */
interface RefRow {
  id: string;
  at: string;
}

interface BodyRow extends RefRow {
  body: string;
}

const SCOPE = `app_num = {app:UInt32} AND group_hash IN {hashes:Array(UInt64)}`;

function ref(r: RefRow | undefined): EventRef | null {
  return r ? { id: r.id.replace(/-/g, ""), ts: Number(r.at) } : null;
}

/** An event id as the SDKs write it: 32 hex digits, no dashes. */
export function eventIdOf(value: string): string | null {
  const hex = value.replace(/-/g, "").toLowerCase();
  return /^[0-9a-f]{32}$/.test(hex) ? hex : null;
}

/**
 * One event of an issue: by id, or the latest or the first, with the
 * events just before and after it in time.
 */
export async function findEvent(
  ch: ChClient,
  appNum: number,
  hashes: string[],
  which: string,
): Promise<FoundEvent | null> {
  if (hashes.length === 0) return null;
  const base = { app: appNum, hashes: hashes.map((h) => BigInt(h)) };
  const id = eventIdOf(which);
  const rows = await ch.query<BodyRow>(
    id
      ? `SELECT toString(event_id) AS id, toUnixTimestamp64Milli(ts) AS at, body
         FROM errors.events WHERE ${SCOPE} AND event_id = toUUID({id:String})
         LIMIT 1`
      : `SELECT toString(event_id) AS id, toUnixTimestamp64Milli(ts) AS at, body
         FROM errors.events WHERE ${SCOPE}
         ORDER BY ts ${which === "first" ? "ASC" : "DESC"}, toString(event_id) LIMIT 1`,
    id ? { ...base, id } : base,
  );
  const found = rows[0];
  if (!found) return null;
  const at = { ...base, ts: Number(found.at), id: found.id };
  const [prev, next] = await Promise.all([
    ch.query<RefRow>(
      `SELECT toString(event_id) AS id, toUnixTimestamp64Milli(ts) AS at
       FROM errors.events WHERE ${SCOPE}
         AND (ts, toString(event_id)) < (fromUnixTimestamp64Milli({ts:Int64}), {id:String})
       ORDER BY ts DESC, toString(event_id) DESC LIMIT 1`,
      at,
    ),
    ch.query<RefRow>(
      `SELECT toString(event_id) AS id, toUnixTimestamp64Milli(ts) AS at
       FROM errors.events WHERE ${SCOPE}
         AND (ts, toString(event_id)) > (fromUnixTimestamp64Milli({ts:Int64}), {id:String})
       ORDER BY ts ASC, toString(event_id) ASC LIMIT 1`,
      at,
    ),
  ]);
  return {
    id: found.id.replace(/-/g, ""),
    ts: Number(found.at),
    body: found.body,
    previous: ref(prev[0]),
    next: ref(next[0]),
  };
}

export interface TagValue {
  value: string;
  count: number;
}

export interface TagSummary {
  key: string;
  total: number;
  values: TagValue[];
}

interface TagRow {
  key: string;
  value: string;
  n: string;
  total: string;
}

/** The tags most worth showing first, then the rest by name. */
const TAG_ORDER = [
  "level",
  "environment",
  "release",
  "handled",
  "mechanism",
  "browser",
  "os",
  "runtime",
  "url",
];

/** Events of an issue whose tags are counted: the newest this many. */
export const TAG_SAMPLE = 50_000;

/**
 * Each tag's five most common values among the issue's events since
 * `from`, with how many events carried the tag at all. An issue of more
 * than TAG_SAMPLE events in that time is read over its newest
 * TAG_SAMPLE: the inner query takes their (hash, time) pairs from the
 * primary key alone, and the tags are read only where those are.
 */
export async function tagSummaries(
  ch: ChClient,
  appNum: number,
  hashes: string[],
  from: number,
): Promise<TagSummary[]> {
  if (hashes.length === 0) return [];
  const rows = await ch.query<TagRow>(
    `SELECT key, value, n, total FROM (
       SELECT kv.1 AS key, kv.2 AS value, count() AS n,
         sum(count()) OVER (PARTITION BY kv.1) AS total
       FROM errors.events
       ARRAY JOIN arrayZip(mapKeys(tags), mapValues(tags)) AS kv
       WHERE ${SCOPE} AND ts >= fromUnixTimestamp64Milli({from:Int64})
         AND (group_hash, ts) IN (
           SELECT group_hash, ts FROM errors.events
           WHERE ${SCOPE} AND ts >= fromUnixTimestamp64Milli({from:Int64})
           ORDER BY ts DESC
           LIMIT {sample:UInt32})
       GROUP BY key, value
     )
     ORDER BY key, n DESC
     LIMIT 5 BY key`,
    {
      app: appNum,
      hashes: hashes.map((h) => BigInt(h)),
      from,
      sample: TAG_SAMPLE,
    },
  );
  const byKey = new Map<string, TagSummary>();
  for (const r of rows) {
    const t = byKey.get(r.key) ?? {
      key: r.key,
      total: Number(r.total),
      values: [],
    };
    t.values.push({ value: r.value, count: Number(r.n) });
    byKey.set(r.key, t);
  }
  const rank = (k: string) => {
    const i = TAG_ORDER.indexOf(k);
    return i === -1 ? TAG_ORDER.length : i;
  };
  return [...byKey.values()].sort(
    (a, b) => rank(a.key) - rank(b.key) || a.key.localeCompare(b.key),
  );
}

export interface ExploreRow {
  id: string;
  at: number;
  /** As sent or as the app's rules set it; shown through the app's schema. */
  level: string;
  category: string;
  title: string;
  culprit: string;
  environment: string;
  release: string;
  appNum: number;
  hash: string;
}

interface ExploreRaw {
  id: string;
  at: string;
  lvl: string;
  cat: string;
  title: string;
  culprit: string;
  environment: string;
  release: string;
  app_num: number;
  hash: string;
}

export const EXPLORE_LIMIT = 100;

export interface ExploreQuery {
  appNums: number[];
  env: string | null;
  /**
   * Per app, the raw levels and categories to keep, as each app's schema
   * reads the ones asked (merged spellings too); absent for all.
   */
  levels?: Map<number, string[]>;
  categories?: Map<number, string[]>;
  /** Fields that must hold a value, each app's by its own schema. */
  fields?: FieldFilter[];
  /** The apps' rules, by app number, so levels and categories read as the schema does. */
  rules?: Map<number, RuleFields[]>;
  /** One phrase in the title, culprit or message; "" for none. */
  text: string;
  /** The rest of the search box, as src/lib/explore-search.ts reads it. */
  search?: EventTerm[][];
  from: number;
  to: number;
  /** A page further back: only events before this one, by time then id. */
  before?: EventRef;
  /**
   * A page further forward: only events after this one, the nearest
   * first asked, still answered newest first. Ignored with `before`.
   */
  after?: EventRef;
  /** How many, EXPLORE_LIMIT unless given. */
  limit?: number;
}

/** An event id with its dashes back, as toString(event_id) reads it. */
export function dashedId(hex: string): string {
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Newest first, an id breaking a tie, as the queries order them. */
function newestFirst(
  x: { at: number; id: string },
  y: { at: number; id: string },
): number {
  return y.at - x.at || (y.id > x.id ? 1 : y.id < x.id ? -1 : 0);
}

interface ExploreBatch {
  apps: number[];
  rules: Map<number, RuleFields[]>;
}

/**
 * The apps in batches a query can carry their rules in, as in the pull;
 * apps without rules ride with the first. One batch for most teams.
 */
function exploreBatches(q: ExploreQuery): ExploreBatch[] {
  const rules = q.rules ?? new Map<number, RuleFields[]>();
  const withRules = new Map(
    q.appNums
      .filter((n) => (rules.get(n)?.length ?? 0) > 0)
      .map((n) => [n, rules.get(n)!] as const),
  );
  const batches = ruleBatches(withRules);
  const plain = q.appNums.filter((n) => !withRules.has(n));
  if (batches.length === 0) batches.push(new Map());
  return batches
    .map((b, i) => ({
      apps: [...b.keys(), ...(i === 0 ? plain : [])],
      rules: b,
    }))
    .filter((b) => b.apps.length > 0);
}

/**
 * One batch's search: the level and category as its rules read them, the
 * WHERE every Explore read shares (it names lvl and cat, so a statement
 * selects them under those aliases), and its values.
 */
function exploreWhere(q: ExploreQuery, b: ExploreBatch) {
  const s = schemaSql(b.rules);
  const levels = perAppIn("lvl", q.levels, b.apps, "el");
  const categories = perAppIn("cat", q.categories, b.apps, "ec");
  const fields = fieldSql(q.fields ?? [], b.apps, "ef");
  const searched = eventSearchSql(q.search ?? [], b.apps, "es");
  const params: ChParams = {
    ...s.params,
    ...levels.params,
    ...categories.params,
    ...fields.params,
    ...searched.params,
    apps: b.apps,
    env: q.env ?? "",
    text: q.text.slice(0, 200),
    from: q.from,
    to: q.to,
  };
  const where = [
    "app_num IN {apps:Array(UInt32)}",
    "ts >= fromUnixTimestamp64Milli({from:Int64})",
    "ts < fromUnixTimestamp64Milli({to:Int64})",
    "({env:String} = '' OR environment = {env:String})",
    levels.cond,
    categories.cond,
    ...fields.conds,
    `({text:String} = ''
         OR positionCaseInsensitiveUTF8(title, {text:String}) > 0
         OR positionCaseInsensitiveUTF8(culprit, {text:String}) > 0
         OR positionCaseInsensitiveUTF8(message, {text:String}) > 0)`,
    ...searched.conds,
  ]
    .filter((c): c is string => c !== null)
    .join("\n       AND ");
  return { level: s.level, category: s.category, where, params };
}

/**
 * The latest events of some apps, newest first (an id breaks a tie): in
 * an environment, at some levels, in some categories, with fields holding
 * values, and with words found in the title, culprit or message. With
 * `before`, the latest older than it; with `after`, the earliest newer
 * than it, still newest first.
 */
export async function exploreEvents(
  ch: ChClient,
  q: ExploreQuery,
): Promise<ExploreRow[]> {
  if (q.appNums.length === 0) return [];
  // Each batch's nearest, merged.
  const found = await Promise.all(
    exploreBatches(q).map((b) => exploreBatch(ch, q, b)),
  );
  const limit = q.limit ?? EXPLORE_LIMIT;
  const all = found.flat().sort(newestFirst);
  return q.after && !q.before
    ? all.slice(Math.max(0, all.length - limit))
    : all.slice(0, limit);
}

async function exploreBatch(
  ch: ChClient,
  q: ExploreQuery,
  b: ExploreBatch,
): Promise<ExploreRow[]> {
  const w = exploreWhere(q, b);
  const forward = q.after !== undefined && q.before === undefined;
  const params: ChParams = {
    ...w.params,
    limit: q.limit ?? EXPLORE_LIMIT,
    ...(q.before ? { bts: q.before.ts, bid: dashedId(q.before.id) } : {}),
    ...(forward && q.after
      ? { ats: q.after.ts, aid: dashedId(q.after.id) }
      : {}),
  };
  const keyset = q.before
    ? "AND (ts, toString(event_id)) < (fromUnixTimestamp64Milli({bts:Int64}), {bid:String})"
    : forward
      ? "AND (ts, toString(event_id)) > (fromUnixTimestamp64Milli({ats:Int64}), {aid:String})"
      : "";
  const order = forward ? "ASC" : "DESC";
  const rows = await ch.query<ExploreRaw>(
    `SELECT toString(event_id) AS id, toUnixTimestamp64Milli(ts) AS at,
       ${w.level} AS lvl, ${w.category} AS cat,
       title, culprit, environment, release, app_num,
       toString(group_hash) AS hash
     FROM errors.events
     WHERE ${w.where}
       ${keyset}
     ORDER BY ts ${order}, toString(event_id) ${order}
     LIMIT {limit:UInt32}`,
    params,
  );
  return rows.map((r) => ({
    id: r.id.replace(/-/g, ""),
    at: Number(r.at),
    level: r.lvl,
    category: r.cat,
    title: r.title,
    culprit: r.culprit,
    environment: r.environment,
    release: r.release,
    appNum: Number(r.app_num),
    hash: r.hash,
  }));
}

/** Events of one app at one raw level in one bucket. */
export interface VolumeCount {
  appNum: number;
  /** As sent or as the app's rules set it; shown through the app's schema. */
  level: string;
  /** The bucket's start in ms. */
  at: number;
  n: number;
}

/** Rows a volume read answers at most: apps times levels times buckets. */
export const VOLUME_ROWS_MAX = 100_000;

/**
 * Explore's search counted per app, raw level and bucket of `stepMs`
 * (buckets start at whole multiples of it), over the search's whole range
 * rather than one page: one grouped statement per batch of rules, so one
 * for most teams.
 */
export async function exploreVolume(
  ch: ChClient,
  q: ExploreQuery,
  stepMs: number,
): Promise<VolumeCount[]> {
  if (q.appNums.length === 0) return [];
  const found = await Promise.all(
    exploreBatches(q).map(async (b) => {
      const w = exploreWhere(q, b);
      const rows = await ch.query<{
        app_num: number;
        lvl: string;
        b: string;
        n: string;
      }>(
        // The WHERE may name cat: an alias in WITH, so it is not grouped by.
        `WITH ${w.level} AS lvl, ${w.category} AS cat
         SELECT app_num, lvl,
           intDiv(toUnixTimestamp64Milli(ts), {step:Int64}) AS b,
           count() AS n
         FROM errors.events
         WHERE ${w.where}
         GROUP BY app_num, lvl, b
         LIMIT {rows:UInt32}`,
        { ...w.params, step: stepMs, rows: VOLUME_ROWS_MAX },
        // Raw levels are what each SDK sends: as many groups as one noisy
        // app makes, so the grouping may spill to disk as the widgets' do.
        GROUPED,
      );
      return rows.map((r) => ({
        appNum: Number(r.app_num),
        level: r.lvl,
        at: Number(r.b) * stepMs,
        n: Number(r.n),
      }));
    }),
  );
  return found.flat();
}

export interface AppOverview {
  appNum: number;
  events: number;
  users: number;
  /** Events per bar across the range, oldest first. */
  bars: number[];
}

interface OverviewRow {
  app_num: number;
  n: string;
  u: string;
}

interface OverviewBarRow {
  app_num: number;
  b: string;
  n: string;
}

/** Each app's events, users and events over time, for an overview. */
export async function appOverviews(
  ch: ChClient,
  appNums: number[],
  env: string | null,
  from: number,
  to: number,
  bars: number,
): Promise<Map<number, AppOverview>> {
  const out = new Map<number, AppOverview>();
  if (appNums.length === 0) return out;
  const bucket = Math.max(1, Math.ceil((to - from) / bars / 1000));
  const params = { apps: appNums, env: env ?? "", from, to, bucket };
  const where = `app_num IN {apps:Array(UInt32)}
    AND ts >= fromUnixTimestamp64Milli({from:Int64})
    AND ts < fromUnixTimestamp64Milli({to:Int64})
    AND ({env:String} = '' OR environment = {env:String})`;
  const [totals, series] = await Promise.all([
    ch.query<OverviewRow>(
      `SELECT app_num, count() AS n, uniqExactIf(user_key, user_key != '') AS u
       FROM errors.events WHERE ${where} GROUP BY app_num`,
      params,
    ),
    ch.query<OverviewBarRow>(
      `SELECT app_num,
         intDiv(toUnixTimestamp64Milli(ts) - {from:Int64}, {bucket:Int64} * 1000) AS b,
         count() AS n
       FROM errors.events WHERE ${where} GROUP BY app_num, b`,
      params,
    ),
  ]);
  for (const num of appNums)
    out.set(num, {
      appNum: num,
      events: 0,
      users: 0,
      bars: Array<number>(bars).fill(0),
    });
  for (const r of totals) {
    const o = out.get(Number(r.app_num));
    if (o) {
      o.events = Number(r.n);
      o.users = Number(r.u);
    }
  }
  for (const r of series) {
    const o = out.get(Number(r.app_num));
    if (o) o.bars[Math.min(bars - 1, Math.max(0, Number(r.b)))] += Number(r.n);
  }
  return out;
}
