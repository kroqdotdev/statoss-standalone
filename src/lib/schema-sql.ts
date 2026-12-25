import type { RuleMatch, RuleSubject, SchemaRule } from "@/db/schema";

/**
 * An event's level and category as ClickHouse expressions over
 * errors.events: the event's own statoss.level and
 * statoss.category tags first, then each app's rules in order, then the
 * event's Sentry level (or no category). Every value is a bound parameter.
 */

export interface SchemaSql {
  level: string;
  category: string;
  params: Record<string, string | number>;
}

/** What of a rule the expressions read. */
export type RuleFields = Pick<
  SchemaRule,
  "position" | "subject" | "tagKey" | "match" | "value" | "level" | "category"
>;

/**
 * errors.events keeps the two tags as columns of their own, own_level and
 * own_category (intake/schema.sql), so reading a level or a category
 * does not read every tag of every row. Rows written before the columns
 * existed compute them from tags as they are read.
 */
export const OWN_LEVEL = `if(own_level != '', own_level, level)`;
export const OWN_CATEGORY = `own_category`;

function column(subject: RuleSubject, tagParam: string | null): string {
  switch (subject) {
    case "tag":
      return `tags[{${tagParam}:String}]`;
    case "logger":
      return `tags['logger']`;
    case "exception":
      return "exception_type";
    case "culprit":
      return "culprit";
    case "title":
      return "title";
    case "message":
      return "message";
  }
}

function test(match: RuleMatch, col: string, valueParam: string): string {
  const value = `{${valueParam}:String}`;
  switch (match) {
    case "is":
      return `${col} = ${value}`;
    case "starts":
      return `startsWith(${col}, ${value})`;
    case "contains":
      return `position(${col}, ${value}) > 0`;
  }
}

/**
 * The level and category of an event under the rules of each app given,
 * by app number. Apps not given read their events' own values only.
 * `prefix` keeps the parameters apart from the rest of a query's.
 */
export function schemaSql(
  rulesByApp: Map<number, RuleFields[]>,
  prefix = "sr",
): SchemaSql {
  const params: Record<string, string | number> = {};
  const levels: string[] = [];
  const categories: string[] = [];
  let n = 0;
  for (const [num, rules] of rulesByApp) {
    const appParam = `${prefix}a${n}`;
    params[appParam] = num;
    for (const r of rules.slice().sort((x, y) => x.position - y.position)) {
      const i = n++;
      const tagParam = r.subject === "tag" ? `${prefix}k${i}` : null;
      if (tagParam) params[tagParam] = r.tagKey ?? "";
      params[`${prefix}v${i}`] = r.value;
      const when = `app_num = {${appParam}:UInt32} AND ${test(
        r.match,
        column(r.subject, tagParam),
        `${prefix}v${i}`,
      )}`;
      if (r.level !== null) {
        params[`${prefix}l${i}`] = r.level;
        levels.push(`${when}, {${prefix}l${i}:String}`);
      }
      if (r.category !== null) {
        params[`${prefix}c${i}`] = r.category;
        categories.push(`${when}, {${prefix}c${i}:String}`);
      }
    }
    if (rules.length === 0) n++;
  }
  return {
    level:
      levels.length === 0
        ? OWN_LEVEL
        : `multiIf(own_level != '', own_level, ${levels.join(", ")}, level)`,
    category:
      categories.length === 0
        ? OWN_CATEGORY
        : `multiIf(own_category != '', own_category, ${categories.join(", ")}, '')`,
    params,
  };
}

/** Rules a query may carry at once, so its text stays small. */
export const RULES_PER_QUERY = 200;

/** Splits apps' rules into groups of at most RULES_PER_QUERY rules. */
export function ruleBatches<T>(
  rulesByApp: Map<number, T[]>,
): Map<number, T[]>[] {
  const out: Map<number, T[]>[] = [];
  let batch = new Map<number, T[]>();
  let size = 0;
  for (const [num, rules] of rulesByApp) {
    if (size > 0 && size + rules.length > RULES_PER_QUERY) {
      out.push(batch);
      batch = new Map();
      size = 0;
    }
    batch.set(num, rules);
    size += rules.length;
  }
  if (batch.size > 0) out.push(batch);
  return out;
}

/**
 * A field that must hold a value: per app, the tag keys it stands for in
 * that app's schema (a merged field's keys count as one); apps that have
 * no such field read the raw tag `rawKey`.
 */
export interface FieldFilter {
  value: string;
  keysByApp: Map<number, string[]>;
  rawKey: string;
}

/** Fields one search may name, and keys one field may stand for. */
export const FIELDS_MAX = 10;
export const FIELD_KEYS_MAX = 20;

/**
 * One ClickHouse condition per field for events of `appNums`, apps that
 * read a field the same way sharing one branch. Values are bound.
 */
export function fieldSql(
  fields: FieldFilter[],
  appNums: number[],
  prefix = "ff",
): { conds: string[]; params: Record<string, string | number[]> } {
  const params: Record<string, string | number[]> = {};
  const conds = fields.slice(0, FIELDS_MAX).map((f, i) => {
    const groups = new Map<string, { keys: string[]; apps: number[] }>();
    for (const num of appNums) {
      const keys = (f.keysByApp.get(num) ?? [f.rawKey]).slice(
        0,
        FIELD_KEYS_MAX,
      );
      const id = JSON.stringify(keys);
      const g = groups.get(id) ?? { keys, apps: [] };
      g.apps.push(num);
      groups.set(id, g);
    }
    params[`${prefix}v${i}`] = f.value.slice(0, 200);
    const branches = [...groups.values()].map((g, gi) => {
      params[`${prefix}a${i}_${gi}`] = g.apps;
      const tests = g.keys.map((k, j) => {
        params[`${prefix}k${i}_${gi}_${j}`] = k;
        return `tags[{${prefix}k${i}_${gi}_${j}:String}] = {${prefix}v${i}:String}`;
      });
      return `(app_num IN {${prefix}a${i}_${gi}:Array(UInt32)} AND (${tests.join(" OR ")}))`;
    });
    return `(${branches.join(" OR ")})`;
  });
  return { conds, params };
}

/**
 * `expr` among each app's own values, apps with the same values sharing
 * a branch; null when nothing is asked. Apps left out match nothing.
 */
export function perAppIn(
  expr: string,
  byApp: Map<number, string[]> | undefined,
  appNums: number[],
  prefix: string,
): { cond: string | null; params: Record<string, string[] | number[]> } {
  const params: Record<string, string[] | number[]> = {};
  if (!byApp) return { cond: null, params };
  const groups = new Map<string, { values: string[]; apps: number[] }>();
  for (const num of appNums) {
    const values = byApp.get(num);
    if (!values) continue;
    const id = JSON.stringify(values);
    const g = groups.get(id) ?? { values, apps: [] };
    g.apps.push(num);
    groups.set(id, g);
  }
  if (groups.size === 0) return { cond: "0", params };
  const branches = [...groups.values()].map((g, i) => {
    params[`${prefix}a${i}`] = g.apps;
    params[`${prefix}v${i}`] = g.values;
    return `(app_num IN {${prefix}a${i}:Array(UInt32)} AND has({${prefix}v${i}:Array(String)}, ${expr}))`;
  });
  return { cond: `(${branches.join(" OR ")})`, params };
}
