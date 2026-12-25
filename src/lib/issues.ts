import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNull,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { Db } from "@/db";
import {
  app,
  issue,
  issueActivity,
  issueHash,
  issueSeen,
  statusPage,
  user,
  type Alert,
  type App,
  type Issue,
  type IssuePriority,
  ISSUE_PRIORITIES,
} from "@/db/schema";
import type { Actor } from "./alert-records";
import {
  SchemaLookup,
  appSchemas,
  type CategoryView,
  type LevelView,
} from "./app-schema";
import type { ChClient, ChParams } from "./clickhouse";
import {
  fieldCount,
  fieldEventTerm,
  fieldRef,
  eventSearchSql,
  levelsInRange,
  type EventTerm,
} from "./explore-search";
import { FIELDS_MAX, fieldSql, type FieldFilter } from "./schema-sql";
import { EVENT_DIALECT, parseSearch, type SearchTerm } from "./search-query";
import { FRESH_MS } from "./errors-sync";
import { newId } from "./ids";

/**
 * Issues as people work with them: the list's tabs, search and sort, the
 * counts from ClickHouse for the filter in force, and the changes people
 * make. Issues live in SQLite; their events in ClickHouse.
 */

export const ISSUE_TABS = [
  "unresolved",
  "review",
  "regressed",
  "archived",
  "resolved",
] as const;
export type IssueTab = (typeof ISSUE_TABS)[number];

/** The list's tabs over the API and MCP: the dashboard's, and all of them at once. */
export const LIST_TABS = [...ISSUE_TABS, "all"] as const;

export const TAB_LABELS: Record<IssueTab, string> = {
  unresolved: "Unresolved",
  review: "For review",
  regressed: "Regressed",
  archived: "Archived",
  resolved: "Resolved",
};

export const ISSUE_SORTS = ["last", "first", "events", "users"] as const;
export type IssueSort = (typeof ISSUE_SORTS)[number];

export const SORT_LABELS: Record<IssueSort, string> = {
  last: "Last seen",
  first: "First seen",
  events: "Events",
  users: "Users",
};

/** Issues looked at for one list: the most recently seen this many. */
export const LIST_CANDIDATES = 1_000;
export const PAGE_SIZE = 50;
/** Bars in a row's sparkline. */
export const SPARK_BARS = 24;

export function shortId(slug: string, num: number): string {
  return `${slug.toUpperCase()}-${num}`;
}

export function tabOf(value: unknown): IssueTab {
  return (ISSUE_TABS as readonly string[]).includes(String(value))
    ? (value as IssueTab)
    : "unresolved";
}

export function sortOf(value: unknown): IssueSort {
  return (ISSUE_SORTS as readonly string[]).includes(String(value))
    ? (value as IssueSort)
    : "last";
}

/** is: values the search reads. */
export const IS_FLAGS = [
  "unresolved",
  "resolved",
  "archived",
  "ignored",
  "for_review",
  "new",
  "regressed",
  "unassigned",
  "assigned",
  "unread",
] as const;

const IS_REFUSAL = `is: takes ${IS_FLAGS.slice(0, -1).join(", ")} or unread.`;
const PRIORITY_REFUSAL = "priority: takes high, medium or low.";

/** Sentry's times: age and firstSeen read the first event, lastSeen the latest. */
const TIME_KEYS: Readonly<Record<string, "firstSeen" | "lastSeen">> = {
  age: "firstSeen",
  firstseen: "firstSeen",
  lastseen: "lastSeen",
};
const COUNT_KEYS: readonly string[] = ["times_seen", "timesseen"];

/** Regular expressions one Issues search may hold: each is a ClickHouse read. */
export const ISSUE_REGEXES_MAX = 3;

/**
 * What the search box asked for. Terms asked plainly
 * fill the lists below, read as they always were; the rest is `clauses`.
 */
export interface IssueSearch {
  text: string[];
  level: string[];
  /** Categories, by key or label. */
  category: string[];
  priority: IssuePriority[];
  /** "me", "none", or a person's id. */
  assigned: string | null;
  /** is:new, is:regressed, is:unread and the like. */
  is: string[];
  /**
   * Other key:value tokens: a field's events when the key names one of
   * the apps' fields, words otherwise. `token` is the text as typed.
   */
  tags: { key: string; value: string; token: string }[];
  /** The rest: clauses joined by AND, each of terms joined by OR. */
  clauses: SearchTerm[][];
  /** Why the search does not read, in one clause; null when it does. */
  error: string | null;
}

/**
 * Reads the search box in the shared search language: level:error,
 * category:billing, priority:high, assigned:me, assigned:none, is:new,
 * is:unresolved and the other is: values, a field such as
 * browser:"Chrome 141", and words, which match the title and culprit;
 * with -term or !key:value to leave out, a OR b, key:[a, b], wildcards,
 * comparisons, has:, age:-24h, firstSeen:, lastSeen: and times_seen:.
 */
export function parseIssueSearch(q: string): IssueSearch {
  const out: IssueSearch = {
    text: [],
    level: [],
    category: [],
    priority: [],
    assigned: null,
    is: [],
    tags: [],
    clauses: [],
    error: null,
  };
  const parsed = parseSearch(q, EVENT_DIALECT);
  if (!parsed.ok) return { ...out, error: parsed.error };
  for (const clause of parsed.query.clauses) {
    const only = clause.length === 1 && !clause[0].not ? clause[0] : null;
    if (only?.kind === "text") {
      if (only.value.trim()) out.text.push(only.value.slice(0, 200));
      continue;
    }
    if (only?.kind === "levelName") {
      out.level.push(only.value.toLowerCase());
      continue;
    }
    if (only?.kind === "field" && only.match === "is") {
      const key = only.key.toLowerCase();
      const given = only.value;
      if (key === "category") {
        out.category.push(given.slice(0, 64));
        continue;
      }
      if (key === "priority") {
        const p = given.toLowerCase();
        if (!(ISSUE_PRIORITIES as readonly string[]).includes(p))
          return { ...out, error: PRIORITY_REFUSAL };
        out.priority.push(p as IssuePriority);
        continue;
      }
      // Person ids keep their case.
      if (key === "assigned") {
        out.assigned = /^(me|none)$/i.test(given) ? given.toLowerCase() : given;
        continue;
      }
      if (key === "is") {
        const flag = given.toLowerCase();
        if (!(IS_FLAGS as readonly string[]).includes(flag))
          return { ...out, error: IS_REFUSAL };
        out.is.push(flag);
        continue;
      }
      // A time or a count unless an app has a field by that name.
      if (!Object.hasOwn(TIME_KEYS, key) && !COUNT_KEYS.includes(key)) {
        out.tags.push({
          key: only.key.slice(0, 200),
          value: given.slice(0, 200),
          token: `${only.key}:${given}`.slice(0, 200),
        });
        continue;
      }
    }
    out.clauses.push(clause);
  }
  return out;
}

function tabWhere(tab: IssueTab | "all", now: number): SQL | undefined {
  switch (tab) {
    case "all":
      return undefined;
    case "unresolved":
      return eq(issue.status, "unresolved");
    case "review":
      return and(
        eq(issue.status, "unresolved"),
        isNull(issue.reviewedAt),
        inArray(issue.substatus, ["new", "regressed"]),
        sql`${issue.substatusAt} >= ${now - FRESH_MS}`,
      );
    case "regressed":
      return and(
        eq(issue.status, "unresolved"),
        eq(issue.substatus, "regressed"),
      );
    case "archived":
      return eq(issue.status, "archived");
    case "resolved":
      return eq(issue.status, "resolved");
  }
}

/** Per app, the raw values a search for some shown ones stands for. */
function schemaWhere(
  column: typeof issue.level | typeof issue.category,
  names: string[],
  lookups: Map<string, SchemaLookup>,
  keysOf: (l: SchemaLookup, name: string) => string[],
): SQL[] {
  return names.map((name) =>
    or(
      ...[...lookups].map(([appId, l]) =>
        and(eq(issue.appId, appId), inArray(column, keysOf(l, name)))!,
      ),
    )!,
  );
}

/** Levels or categories by name, each app's by its own schema. */
function namedWhere(
  column: typeof issue.level | typeof issue.category,
  names: string[],
  lookups: Map<string, SchemaLookup>,
  keysOf: (l: SchemaLookup, name: string) => string[],
): SQL {
  return lookups.size === 0
    ? inArray(column, names)
    : or(...schemaWhere(column, names, lookups, keysOf))!;
}

function textWhere(word: string): SQL {
  const like = `%${word.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  return or(
    sql`${issue.title} LIKE ${like} ESCAPE '\\'`,
    sql`${issue.culprit} LIKE ${like} ESCAPE '\\'`,
  )!;
}

function assignedWhere(value: string, userId: string): SQL {
  if (/^me$/i.test(value)) return eq(issue.assigneeId, userId);
  if (/^none$/i.test(value)) return isNull(issue.assigneeId);
  return eq(issue.assigneeId, value);
}

function isWhere(flag: string, userId: string, now: number): SQL {
  switch (flag) {
    case "unresolved":
    case "resolved":
      return eq(issue.status, flag);
    case "archived":
    case "ignored":
      return eq(issue.status, "archived");
    case "for_review":
      return tabWhere("review", now)!;
    case "unassigned":
      return isNull(issue.assigneeId);
    case "assigned":
      return sql`${issue.assigneeId} IS NOT NULL`;
    case "new":
      return and(
        eq(issue.substatus, "new"),
        sql`${issue.substatusAt} >= ${now - FRESH_MS}`,
      )!;
    case "regressed":
      return eq(issue.substatus, "regressed");
    default:
      return sql`NOT EXISTS (SELECT 1 FROM ${issueSeen} WHERE ${issueSeen.issueId} = ${issue.id} AND ${issueSeen.userId} = ${userId} AND ${issueSeen.seenAt} >= ${issue.lastSeen})`;
  }
}

/** The plain terms: as the search box has always read them. */
export function searchWhere(
  s: IssueSearch,
  userId: string,
  now: number,
  lookups: Map<string, SchemaLookup> = new Map(),
): SQL[] {
  const where: SQL[] = [];
  for (const word of s.text) where.push(textWhere(word));
  if (s.level.length > 0)
    where.push(
      namedWhere(issue.level, s.level, lookups, (l, n) => l.levelKeys(n)),
    );
  if (s.category.length > 0)
    where.push(
      namedWhere(issue.category, s.category, lookups, (l, n) =>
        l.categoryKeys(n),
      ),
    );
  if (s.priority.length > 0) where.push(inArray(issue.priority, s.priority));
  if (s.assigned) where.push(assignedWhere(s.assigned, userId));
  for (const flag of s.is) where.push(isWhere(flag, userId, now));
  return where;
}

const UNIT_MS: Readonly<Record<string, number>> = {
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

/** age:-24h (within), +7d (longer ago), or >2026-10-01 and the like. */
function timeWhere(
  key: string,
  column: typeof issue.firstSeen | typeof issue.lastSeen,
  value: string,
  now: number,
): SQL | string {
  const rel = /^([-+])(\d{1,6})([mhdw])$/.exec(value);
  if (rel) {
    const at = now - Number(rel[2]) * UNIT_MS[rel[3]];
    return rel[1] === "-" ? sql`${column} >= ${at}` : sql`${column} < ${at}`;
  }
  const abs =
    /^(>=|<=|>|<)(\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?)$/.exec(
      value,
    );
  const at = abs ? Date.parse(abs[2]) : NaN;
  if (abs && !Number.isNaN(at)) return sql`${column} ${sql.raw(abs[1])} ${at}`;
  return `${key}: takes -24h, +7d or a date such as >2026-10-01.`;
}

/** The issues among some ids; none for none. */
function idsWhere(ids: string[] | undefined): SQL {
  return ids && ids.length > 0 ? inArray(issue.id, ids) : sql`0`;
}

/** What the rest of a search is read with. */
interface IssueTerms {
  userId: string;
  now: number;
  /** By app id, for levels and categories. */
  lookups: Map<string, SchemaLookup>;
  /** By app number, for fields. */
  byNum: Map<number, SchemaLookup>;
  /** Per regular expression, the issues whose events match it. */
  regexIds: Map<string, string[]>;
}

type ReadTerm =
  { side: "issue"; sql: SQL } | { side: "event"; term: EventTerm };

/**
 * One term on the issue's side (SQLite), unnegated, or on its events'
 * (ClickHouse, negated in place); or what is wrong with it.
 */
function issueTerm(t: SearchTerm, c: IssueTerms): ReadTerm | string {
  const issueSide = (x: SQL): ReadTerm => ({ side: "issue", sql: x });
  switch (t.kind) {
    case "text":
      return issueSide(textWhere(t.value));
    case "regex":
      return issueSide(idsWhere(c.regexIds.get(t.value)));
    case "levelName":
      return issueSide(
        namedWhere(issue.level, [t.value.toLowerCase()], c.lookups, (l, n) =>
          l.levelKeys(n),
        ),
      );
    case "level": {
      const byApp = [...levelsInRange(c.lookups, t.from, t.to)].filter(
        ([, keys]) => keys.length > 0,
      );
      return issueSide(
        byApp.length === 0
          ? sql`0`
          : or(
              ...byApp.map(([appId, keys]) =>
                and(eq(issue.appId, appId), inArray(issue.level, keys))!,
              ),
            )!,
      );
    }
    case "pattern":
      return "pattern: is for Logs.";
    case "fieldRegex":
      return "A regular expression over a field is for Logs.";
    case "list": {
      const read: ReadTerm[] = [];
      for (const x of t.terms) {
        const one = issueTerm(x, c);
        if (typeof one === "string") return one;
        read.push(one);
      }
      if (read.every((r) => r.side === "issue"))
        return issueSide(or(...read.map((r) => r.sql))!);
      if (read.every((r) => r.side === "event"))
        return {
          side: "event",
          term: {
            kind: "any",
            terms: read.map((r) => r.term),
            not: t.not,
          },
        };
      return "A list holds values of one field.";
    }
    case "field":
    case "compare":
    case "has": {
      const key = t.key.toLowerCase();
      const is = t.kind === "field" && t.match === "is" ? t.value : null;
      if (key === "category")
        return is === null
          ? "category: takes a category's name."
          : issueSide(
              namedWhere(issue.category, [is.slice(0, 64)], c.lookups, (l, n) =>
                l.categoryKeys(n),
              ),
            );
      if (key === "priority")
        return is !== null &&
          (ISSUE_PRIORITIES as readonly string[]).includes(is.toLowerCase())
          ? issueSide(eq(issue.priority, is.toLowerCase() as IssuePriority))
          : PRIORITY_REFUSAL;
      if (key === "assigned")
        return is === null
          ? "assigned: takes me, none or a person's id."
          : issueSide(assignedWhere(is, c.userId));
      if (key === "is")
        return is !== null &&
          (IS_FLAGS as readonly string[]).includes(is.toLowerCase())
          ? issueSide(isWhere(is.toLowerCase(), c.userId, c.now))
          : IS_REFUSAL;
      if (!fieldRef(t.key, c.byNum)) {
        // Own keys only: constructor:-24h names a field, not Object.
        const time = Object.hasOwn(TIME_KEYS, key) ? TIME_KEYS[key] : undefined;
        if (time) {
          const w =
            is === null
              ? `${t.key}: takes -24h, +7d or a date such as >2026-10-01.`
              : timeWhere(t.key, issue[time], is, c.now);
          return typeof w === "string" ? w : issueSide(w);
        }
        if (COUNT_KEYS.includes(key)) {
          if (t.kind === "compare")
            return issueSide(
              sql`${issue.timesSeen} ${sql.raw(t.op)} ${t.value}`,
            );
          return is !== null && /^\d{1,15}$/.test(is)
            ? issueSide(eq(issue.timesSeen, Number(is)))
            : `${t.key}: takes a number, such as >100.`;
        }
      }
      const ev = fieldEventTerm(t, c.byNum);
      if (typeof ev === "string") return ev;
      // A key no app has is words, as it always was.
      if (ev.kind === "text") return issueSide(textWhere(ev.value));
      return { side: "event", term: ev };
    }
  }
}

/**
 * The rest of a search: conditions on the issue for SQLite, and clauses
 * on its events for ClickHouse, read together with the fields asked
 * plainly so that they hold on one event.
 */
function issueClauses(
  clauses: SearchTerm[][],
  c: IssueTerms,
): { where: SQL[]; events: EventTerm[][] } | string {
  const where: SQL[] = [];
  const events: EventTerm[][] = [];
  for (const clause of clauses) {
    const read: ReadTerm[] = [];
    for (const t of clause) {
      const one = issueTerm(t, c);
      if (typeof one === "string") return one;
      read.push(one);
    }
    if (read.every((r) => r.side === "event"))
      events.push(read.map((r) => r.term));
    else if (read.every((r) => r.side === "issue")) {
      // NULL reads as not matching, so a negation keeps it: IS NOT 1.
      const ors = read.map((r, i) =>
        clause[i].not ? sql`(${r.sql}) IS NOT 1` : r.sql,
      );
      where.push(ors.length === 1 ? ors[0] : or(...ors)!);
    } else
      return "OR joins fields with fields, and an issue's own terms with each other.";
  }
  return { where, events };
}

/** The regular expressions over the text of a search, each once. */
function regexesOf(clauses: SearchTerm[][]): string[] {
  return [
    ...new Set(
      clauses.flat().flatMap((t) => (t.kind === "regex" ? [t.value] : [])),
    ),
  ];
}

export interface IssueStats {
  events: number;
  users: number;
  spark: number[];
}

export interface IssueListRow {
  issue: Issue;
  app: Pick<App, "id" | "name" | "slug" | "num" | "projectId">;
  /** The issue's level and category as the app's schema shows them. */
  level: LevelView;
  category: CategoryView | null;
  shortId: string;
  unread: boolean;
  assignee: { id: string; name: string } | null;
  /** Null when ClickHouse could not be asked. */
  stats: IssueStats | null;
}

export interface IssueListQuery {
  teamId: string;
  userId: string;
  appIds: string[];
  env: string | null;
  rangeMs: number;
  /** "all" for every status, which only the API asks for. */
  tab: IssueTab | "all";
  sort: IssueSort;
  search: string;
  page: number;
  now: number;
  /** For the API: where the page starts and how long it is, over `page`. */
  offset?: number;
  limit?: number;
}

export interface IssueList {
  rows: IssueListRow[];
  /** Issues that matched, of at most LIST_CANDIDATES looked at. */
  total: number;
  /** Set when ClickHouse did not answer: rows then carry no counts. */
  statsError: string | null;
  /** Why the search does not read, in one clause; the list is then empty. */
  searchError: string | null;
}

/** Each issue's hashes, by issue id. */
function hashesOf(db: Db, ids: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (ids.length === 0) return out;
  for (const r of db
    .select({ issueId: issueHash.issueId, hash: issueHash.groupHash })
    .from(issueHash)
    .where(inArray(issueHash.issueId, ids))
    .all())
    out.set(r.issueId, [...(out.get(r.issueId) ?? []), r.hash]);
  return out;
}

/** Stats are keyed by app and hash: two apps can share a hash. */
export function statKey(appNum: number, hash: string): string {
  return `${appNum}:${hash}`;
}

interface CountRow {
  app_num: number;
  hash: string;
  n: string;
  u: string;
}

interface SparkRow {
  app_num: number;
  hash: string;
  b: string;
  n: string;
}

/**
 * Counts, users and sparkline bars per app and hash (see statKey), for
 * some apps, an environment and a time range. One query each, whatever
 * the count.
 */
export async function hashStats(
  ch: ChClient,
  appNums: number[],
  hashes: string[],
  env: string | null,
  from: number,
  to: number,
  bars = SPARK_BARS,
): Promise<{
  counts: Map<string, { events: number; users: number }>;
  spark: Map<string, number[]>;
}> {
  const counts = new Map<string, { events: number; users: number }>();
  const spark = new Map<string, number[]>();
  if (appNums.length === 0 || hashes.length === 0) return { counts, spark };
  const bucket = Math.max(1, Math.ceil((to - from) / bars / 1000));
  const params = {
    apps: appNums,
    hashes: hashes.map((h) => BigInt(h)),
    env: env ?? "",
    from,
    to,
    bucket,
  };
  const where = `app_num IN {apps:Array(UInt32)}
    AND group_hash IN {hashes:Array(UInt64)}
    AND ts >= fromUnixTimestamp64Milli({from:Int64})
    AND ts < fromUnixTimestamp64Milli({to:Int64})
    AND ({env:String} = '' OR environment = {env:String})`;
  const [c, s] = await Promise.all([
    ch.query<CountRow>(
      `SELECT app_num, toString(group_hash) AS hash, count() AS n,
         uniqExactIf(user_key, user_key != '') AS u
       FROM errors.events WHERE ${where} GROUP BY app_num, group_hash`,
      params,
    ),
    ch.query<SparkRow>(
      `SELECT app_num, toString(group_hash) AS hash,
         intDiv(toUnixTimestamp64Milli(ts) - {from:Int64}, {bucket:Int64} * 1000) AS b,
         count() AS n
       FROM errors.events WHERE ${where} GROUP BY app_num, group_hash, b`,
      params,
    ),
  ]);
  for (const r of c)
    counts.set(statKey(Number(r.app_num), r.hash), {
      events: Number(r.n),
      users: Number(r.u),
    });
  for (const r of s) {
    const key = statKey(Number(r.app_num), r.hash);
    const bars_ = spark.get(key) ?? Array<number>(bars).fill(0);
    const i = Math.min(bars - 1, Math.max(0, Number(r.b)));
    bars_[i] += Number(r.n);
    spark.set(key, bars_);
  }
  return { counts, spark };
}

/** Adds up the stats of an issue's hashes. */
function sumStats(
  appNum: number,
  hashes: string[],
  counts: Map<string, { events: number; users: number }>,
  spark: Map<string, number[]>,
  bars: number,
): IssueStats {
  const out: IssueStats = { events: 0, users: 0, spark: Array(bars).fill(0) };
  for (const h of hashes) {
    const c = counts.get(statKey(appNum, h));
    if (c) {
      out.events += c.events;
      // Users across merged hashes may overlap; the sum is an upper bound.
      out.users += c.users;
    }
    const s = spark.get(statKey(appNum, h));
    if (s) s.forEach((n, i) => (out.spark[i] += n));
  }
  return out;
}

/**
 * The list: issues of the chosen apps in the tab and matching the search,
 * with counts for the filter's environment and time. Issues not seen in
 * the time range are left out, as are issues with no events in the chosen
 * environment.
 */
export async function listIssues(
  db: Db,
  ch: ChClient | null,
  q: IssueListQuery,
): Promise<IssueList> {
  const none = (
    statsError: string | null = null,
    searchError: string | null = null,
  ): IssueList => ({ rows: [], total: 0, statsError, searchError });
  if (q.appIds.length === 0) return none();
  const from = q.now - q.rangeMs;
  const search = parseIssueSearch(q.search);
  if (search.error) return none(null, search.error);
  const lookups = teamLookups(db, q.teamId, q.appIds);
  // A key:value naming one of the apps' fields searches its events, each
  // app's by what the name means in its own schema.
  const nums = new Map(
    lookups.size === 0
      ? []
      : db
          .select({ id: app.id, num: app.num })
          .from(app)
          .where(inArray(app.id, [...lookups.keys()]))
          .all()
          .map((a) => [a.id, a.num]),
  );
  const byNum = new Map(
    [...lookups].flatMap(([appId, l]) => {
      const num = nums.get(appId);
      return num === undefined ? [] : [[num, l] as const];
    }),
  );
  const fields: FieldFilter[] = [];
  for (const t of search.tags) {
    const f = fieldRef(t.key, byNum);
    if (f) fields.push({ ...f, value: t.value });
    else search.text.push(t.token);
  }
  const terms: IssueTerms = {
    userId: q.userId,
    now: q.now,
    lookups,
    byNum,
    regexIds: new Map(),
  };
  let rest = issueClauses(search.clauses, terms);
  if (typeof rest === "string") return none(null, rest);
  const named =
    fields.length + rest.events.flat().reduce((n, t) => n + fieldCount(t), 0);
  if (named > FIELDS_MAX)
    return none(null, `A search names at most ${FIELDS_MAX} fields.`);
  const regexes = regexesOf(search.clauses);
  // Every occurrence binds its issues' ids again, so each counts.
  if (
    search.clauses.flat().filter((t) => t.kind === "regex").length >
    ISSUE_REGEXES_MAX
  )
    return none(
      null,
      `A search here holds at most ${ISSUE_REGEXES_MAX} regular expressions.`,
    );
  let byFields: SQL | undefined;
  if (fields.length > 0 || rest.events.length > 0 || regexes.length > 0) {
    if (!ch) return none(null, "No error store is set up to search events.");
    const appNums = [...nums.values()];
    try {
      // A regular expression finds the issues whose events match it.
      for (const re of regexes) {
        const found = await issuesWithEvents(
          db,
          ch,
          nums,
          "(match(title, {re:String}) OR match(culprit, {re:String}))",
          { re },
          from,
        );
        // Past the cut, leaving its issues out would keep some that match.
        if (
          found.cut &&
          search.clauses
            .flat()
            .some((t) => t.kind === "regex" && t.not && t.value === re)
        )
          return none(null, "Too many issues match to leave them out.");
        terms.regexIds.set(re, found.ids);
      }
      if (regexes.length > 0) rest = issueClauses(search.clauses, terms);
      if (typeof rest === "string") return none(null, rest);
      if (fields.length > 0 || rest.events.length > 0) {
        const f = fieldSql(fields, appNums);
        const e = eventSearchSql(rest.events, appNums, "ie");
        const { ids } = await issuesWithEvents(
          db,
          ch,
          nums,
          [...f.conds, ...e.conds].join(" AND "),
          { ...f.params, ...e.params },
          from,
        );
        if (ids.length === 0) return none();
        byFields = inArray(issue.id, ids);
      }
    } catch (err) {
      return none(err instanceof Error ? err.message : String(err));
    }
  }
  const where = and(
    inArray(issue.appId, q.appIds),
    eq(app.teamId, q.teamId),
    tabWhere(q.tab, q.now),
    sql`${issue.lastSeen} >= ${from}`,
    ...searchWhere(search, q.userId, q.now, lookups),
    ...rest.where,
    byFields,
  );
  const candidates = db
    .select({
      issue,
      app: {
        id: app.id,
        name: app.name,
        slug: app.slug,
        num: app.num,
        projectId: app.projectId,
      },
    })
    .from(issue)
    .innerJoin(app, eq(app.id, issue.appId))
    .where(where)
    .orderBy(desc(issue.lastSeen))
    .limit(LIST_CANDIDATES)
    .all();
  const hashes = hashesOf(
    db,
    candidates.map((c) => c.issue.id),
  );
  let stats = new Map<string, IssueStats>();
  let statsError: string | null = null;
  if (ch && candidates.length > 0) {
    try {
      const { counts, spark } = await hashStats(
        ch,
        [...new Set(candidates.map((c) => c.app.num))],
        [...hashes.values()].flat(),
        q.env,
        from,
        q.now,
      );
      stats = new Map(
        candidates.map((c) => [
          c.issue.id,
          sumStats(
            c.app.num,
            hashes.get(c.issue.id) ?? [],
            counts,
            spark,
            SPARK_BARS,
          ),
        ]),
      );
    } catch (err) {
      statsError = err instanceof Error ? err.message : String(err);
    }
  } else if (!ch) statsError = "No error store is set up on this server.";
  let rows = candidates;
  // An environment narrows the list to issues with events there.
  if (q.env && !statsError)
    rows = rows.filter((c) => (stats.get(c.issue.id)?.events ?? 0) > 0);
  if (!statsError && (q.sort === "events" || q.sort === "users"))
    rows = [...rows].sort((a, b) => {
      const sa = stats.get(a.issue.id);
      const sb = stats.get(b.issue.id);
      const key = q.sort === "events" ? "events" : "users";
      return (sb?.[key] ?? 0) - (sa?.[key] ?? 0);
    });
  else if (q.sort === "first")
    rows = [...rows].sort((a, b) => b.issue.firstSeen - a.issue.firstSeen);
  const total = rows.length;
  const start = q.offset ?? q.page * PAGE_SIZE;
  const page = rows.slice(start, start + (q.limit ?? PAGE_SIZE));
  const ids = page.map((r) => r.issue.id);
  const seen = new Map(
    ids.length === 0
      ? []
      : db
          .select({ id: issueSeen.issueId, at: issueSeen.seenAt })
          .from(issueSeen)
          .where(
            and(
              eq(issueSeen.userId, q.userId),
              inArray(issueSeen.issueId, ids),
            ),
          )
          .all()
          .map((r) => [r.id, r.at]),
  );
  const assigneeIds = [
    ...new Set(page.map((r) => r.issue.assigneeId).filter((x) => x !== null)),
  ];
  const names = new Map(
    assigneeIds.length === 0
      ? []
      : db
          .select({ id: user.id, name: user.name, email: user.email })
          .from(user)
          .where(inArray(user.id, assigneeIds))
          .all()
          .map((u) => [u.id, u.name || u.email]),
  );
  return {
    total,
    statsError,
    searchError: null,
    rows: page.map((r) => ({
      issue: r.issue,
      app: r.app,
      level: (lookups.get(r.app.id) ?? EMPTY_LOOKUP).level(r.issue.level),
      category: (lookups.get(r.app.id) ?? EMPTY_LOOKUP).category(
        r.issue.category,
      ),
      shortId: shortId(r.app.slug, r.issue.num),
      unread: (seen.get(r.issue.id) ?? 0) < r.issue.lastSeen,
      assignee: r.issue.assigneeId
        ? { id: r.issue.assigneeId, name: names.get(r.issue.assigneeId) ?? "" }
        : null,
      stats: statsError ? null : (stats.get(r.issue.id) ?? null),
    })),
  };
}

const EMPTY_LOOKUP = new SchemaLookup({
  appId: "",
  version: 0,
  levels: [],
  categories: [],
  fields: [],
  rules: [],
});

/** Schema lookups for a team's apps among some ids, by app id. */
export function teamLookups(
  db: Db,
  teamId: string,
  appIds: string[],
): Map<string, SchemaLookup> {
  if (appIds.length === 0) return new Map();
  const rows = db
    .select({ id: app.id, schemaVersion: app.schemaVersion })
    .from(app)
    .where(and(inArray(app.id, appIds), eq(app.teamId, teamId)))
    .all();
  return new Map(
    [...appSchemas(db, rows)].map(([id, s]) => [id, new SchemaLookup(s)]),
  );
}

/** Issues a field search reaches at most. */
const FIELD_ISSUES = 5_000;

/**
 * The issues of some apps with events since `from` that meet `cond` over
 * errors.events: the fields asked all holding on one event, or a regular
 * expression matching. At most FIELD_ISSUES groups are read; `cut` says
 * there may have been more.
 */
async function issuesWithEvents(
  db: Db,
  ch: ChClient,
  nums: Map<string, number>,
  cond: string,
  params: ChParams,
  from: number,
): Promise<{ ids: string[]; cut: boolean }> {
  const apps = [...nums].map(([id, num]) => ({ id, num }));
  const found = await ch.query<{ app_num: number; hash: string }>(
    `SELECT DISTINCT app_num, toString(group_hash) AS hash
     FROM errors.events
     WHERE app_num IN {apps:Array(UInt32)}
       AND ts >= fromUnixTimestamp64Milli({from:Int64})
       AND ${cond}
     LIMIT {limit:UInt32}`,
    { ...params, apps: apps.map((a) => a.num), from, limit: FIELD_ISSUES },
  );
  const appOf = new Map(apps.map((a) => [a.num, a.id]));
  const ids = new Set<string>();
  const byApp = new Map<string, string[]>();
  for (const r of found) {
    const appId = appOf.get(Number(r.app_num));
    if (appId) byApp.set(appId, [...(byApp.get(appId) ?? []), r.hash]);
  }
  for (const [appId, hashes] of byApp)
    for (let i = 0; i < hashes.length; i += 500)
      for (const h of db
        .select({ issueId: issueHash.issueId })
        .from(issueHash)
        .where(
          and(
            eq(issueHash.appId, appId),
            inArray(issueHash.groupHash, hashes.slice(i, i + 500)),
          ),
        )
        .all())
        ids.add(h.issueId);
  return { ids: [...ids], cut: found.length >= FIELD_ISSUES };
}

/** A team's issue by id, with its app; nothing of another team's. */
export function teamIssue(
  db: Db,
  teamId: string,
  id: string,
): { issue: Issue; app: App } | undefined {
  const row = db
    .select({ issue, app })
    .from(issue)
    .innerJoin(app, eq(app.id, issue.appId))
    .where(and(eq(issue.id, id), eq(app.teamId, teamId)))
    .get();
  return row ?? undefined;
}

/** The issues of a team among some ids, for the bulk actions. */
export function teamIssues(db: Db, teamId: string, ids: string[]): Issue[] {
  if (ids.length === 0) return [];
  return db
    .select({ issue })
    .from(issue)
    .innerJoin(app, eq(app.id, issue.appId))
    .where(and(inArray(issue.id, ids.slice(0, 200)), eq(app.teamId, teamId)))
    .all()
    .map((r) => r.issue);
}

export function issueHashes(db: Db, issueId: string): string[] {
  return db
    .select({ hash: issueHash.groupHash })
    .from(issueHash)
    .where(eq(issueHash.issueId, issueId))
    .orderBy(asc(issueHash.groupHash))
    .all()
    .map((r) => r.hash);
}

export function markSeen(
  db: Db,
  userId: string,
  issueId: string,
  now: number,
): void {
  db.insert(issueSeen)
    .values({ userId, issueId, seenAt: now })
    .onConflictDoUpdate({
      target: [issueSeen.userId, issueSeen.issueId],
      set: { seenAt: now },
    })
    .run();
}

function note(
  db: Db,
  issueId: string,
  userId: string | null,
  kind: string,
  body: string,
  now: number,
): void {
  db.insert(issueActivity)
    .values({ id: newId(), issueId, userId, kind, body, createdAt: now })
    .run();
}

export type IssueChange =
  | { kind: "resolve" }
  /** Resolves once a release after `after` ("" for none yet) reports in. */
  | { kind: "resolve-next"; after: string }
  | { kind: "unresolve" }
  | { kind: "archive"; until: number | null }
  | { kind: "priority"; priority: IssuePriority }
  | { kind: "assign"; userId: string | null; name: string }
  | { kind: "review" };

/** A person's own resolve, reopen or archive ends any wait for a release. */
const NO_RELEASE_WAIT = {
  resolveAfter: null,
  resolveAfterAt: null,
  resolvedInRelease: null,
};

/** Applies one change to some issues, each with its activity line. */
export function changeIssues(
  db: Db,
  issues: Issue[],
  change: IssueChange,
  by: string,
  now: number,
): number {
  let changed = 0;
  db.transaction((tx) => {
    for (const it of issues) {
      const where = eq(issue.id, it.id);
      switch (change.kind) {
        case "resolve":
          if (it.status === "resolved") continue;
          tx.update(issue)
            .set({
              status: "resolved",
              resolvedAt: now,
              archivedUntil: null,
              ...NO_RELEASE_WAIT,
            })
            .where(where)
            .run();
          note(tx, it.id, by, "resolved", "", now);
          break;
        case "resolve-next":
          if (it.status !== "unresolved") continue;
          tx.update(issue)
            .set({
              resolveAfter: change.after,
              resolveAfterAt: now,
              resolvedInRelease: null,
            })
            .where(where)
            .run();
          note(tx, it.id, by, "resolve-next", change.after, now);
          break;
        case "unresolve":
          if (it.status === "unresolved") continue;
          tx.update(issue)
            .set({
              status: "unresolved",
              substatus: "ongoing",
              substatusAt: now,
              resolvedAt: null,
              archivedUntil: null,
              ...NO_RELEASE_WAIT,
            })
            .where(where)
            .run();
          note(tx, it.id, by, "unresolved", "", now);
          break;
        case "archive":
          tx.update(issue)
            .set({
              status: "archived",
              archivedUntil: change.until,
              resolvedAt: null,
              ...NO_RELEASE_WAIT,
            })
            .where(where)
            .run();
          note(
            tx,
            it.id,
            by,
            "archived",
            change.until ? new Date(change.until).toISOString() : "",
            now,
          );
          break;
        case "priority":
          if (it.priority === change.priority && it.prioritySet) continue;
          tx.update(issue)
            .set({ priority: change.priority, prioritySet: true })
            .where(where)
            .run();
          note(tx, it.id, by, "priority", change.priority, now);
          break;
        case "assign":
          if (it.assigneeId === change.userId) continue;
          tx.update(issue)
            .set({ assigneeId: change.userId })
            .where(where)
            .run();
          note(tx, it.id, by, "assigned", change.name, now);
          break;
        case "review":
          if (it.reviewedAt !== null) continue;
          tx.update(issue).set({ reviewedAt: now }).where(where).run();
          break;
      }
      changed++;
    }
  });
  return changed;
}

/**
 * Resolves the issue behind an issue alert that someone resolved, when it
 * is still open and in the same team as the alert's page. True when it
 * changed.
 */
export function resolveIssueFromAlert(
  db: Db,
  a: Alert,
  actor: Actor,
  now: number,
): boolean {
  if (a.via !== "issue") return false;
  const row = db
    .select({ it: issue, teamId: app.teamId })
    .from(issue)
    .innerJoin(app, eq(app.id, issue.appId))
    .where(eq(issue.id, a.dedupKey))
    .get();
  const page = db
    .select({ teamId: statusPage.userId })
    .from(statusPage)
    .where(eq(statusPage.id, a.pageId))
    .get();
  if (!row || !page || row.teamId !== page.teamId) return false;
  if (row.it.status !== "unresolved") return false;
  db.transaction((tx) => {
    tx.update(issue)
      .set({ status: "resolved", resolvedAt: now, archivedUntil: null })
      .where(eq(issue.id, row.it.id))
      .run();
    note(
      tx,
      row.it.id,
      actor.userId ?? null,
      "resolved",
      `with alert #${a.number} (${actor.by})`,
      now,
    );
  });
  return true;
}

export const COMMENT_MAX = 5_000;

export function addComment(
  db: Db,
  issueId: string,
  userId: string,
  body: string,
  now: number,
): string | null {
  const text = body.trim();
  if (text === "") return "Write something first.";
  if (text.length > COMMENT_MAX)
    return `Keep a comment to ${COMMENT_MAX.toLocaleString("en")} characters.`;
  note(db, issueId, userId, "comment", text, now);
  return null;
}

/**
 * Merges issues of one app into the first: their hashes, activity and
 * events then belong to it, and the others are removed.
 */
export function mergeIssues(
  db: Db,
  issues: Issue[],
  by: string,
  now: number,
): string | null {
  if (issues.length < 2) return "Pick two or more issues to merge.";
  const appId = issues[0].appId;
  if (issues.some((i) => i.appId !== appId))
    return "Only issues of the same app can be merged.";
  const [into, ...rest] = [...issues].sort((a, b) => a.num - b.num);
  db.transaction((tx) => {
    const ids = rest.map((i) => i.id);
    tx.update(issueHash)
      .set({ issueId: into.id })
      .where(inArray(issueHash.issueId, ids))
      .run();
    tx.update(issueActivity)
      .set({ issueId: into.id })
      .where(inArray(issueActivity.issueId, ids))
      .run();
    tx.update(issue)
      .set({
        firstSeen: Math.min(into.firstSeen, ...rest.map((i) => i.firstSeen)),
        lastSeen: Math.max(into.lastSeen, ...rest.map((i) => i.lastSeen)),
        timesSeen: into.timesSeen + rest.reduce((n, i) => n + i.timesSeen, 0),
        // Their hashes now point at it: counted, not assumed.
        hashCount: sql`(SELECT count(*) FROM ${issueHash} WHERE ${issueHash.issueId} = ${into.id})`,
      })
      .where(eq(issue.id, into.id))
      .run();
    tx.delete(issue).where(inArray(issue.id, ids)).run();
    note(
      tx,
      into.id,
      by,
      "merged",
      rest.map((i) => String(i.num)).join(","),
      now,
    );
  });
  return null;
}

export interface ActivityLine {
  id: string;
  kind: string;
  body: string;
  createdAt: number;
  who: string | null;
}

export function issueActivityLines(db: Db, issueId: string): ActivityLine[] {
  return db
    .select({
      id: issueActivity.id,
      kind: issueActivity.kind,
      body: issueActivity.body,
      createdAt: issueActivity.createdAt,
      name: user.name,
      email: user.email,
    })
    .from(issueActivity)
    .leftJoin(user, eq(user.id, issueActivity.userId))
    .where(eq(issueActivity.issueId, issueId))
    .orderBy(desc(issueActivity.createdAt))
    .limit(200)
    .all()
    .map((r) => ({
      id: r.id,
      kind: r.kind,
      body: r.body,
      createdAt: r.createdAt,
      who: r.name || r.email || null,
    }));
}
