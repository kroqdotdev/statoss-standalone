import type { SchemaLookup } from "./app-schema";
import { FIELD_KEYS_MAX, FIELDS_MAX, type FieldFilter } from "./schema-sql";
import {
  EVENT_DIALECT,
  parseSearch,
  type Compare,
  type SearchTerm,
} from "./search-query";

/**
 * Explore's search, read the same way on the page, in widgets and in the
 * API: the shared search language (src/lib/search-query.ts)
 * with level:, category: and fields read through each app's schema, as
 * ClickHouse conditions over errors.events. Issues reads its fields here
 * too.
 */

/** Explore's search box is at most this long, on the page, in the API and in widgets. */
export const EXPLORE_SEARCH_MAX = 200;

/** A field by its name in each app's schema; apps without it read the raw tag. */
export type FieldRef = Pick<FieldFilter, "keysByApp" | "rawKey">;

/** A term read through the chosen apps' schemas, ready to become SQL. */
export type EventTerm =
  /** Words or a phrase in the title, culprit or message, any case. */
  | { kind: "text"; value: string; not: boolean }
  /** A regular expression (RE2) over the title, culprit or message. */
  | { kind: "regex"; value: string; not: boolean }
  /** Per app, the raw levels or categories asked. */
  | { kind: "level"; byApp: Map<number, string[]>; not: boolean }
  | { kind: "category"; byApp: Map<number, string[]>; not: boolean }
  | {
      kind: "field";
      field: FieldRef;
      match: "is" | "starts" | "ends" | "holds";
      value: string;
      not: boolean;
    }
  | {
      kind: "compare";
      field: FieldRef;
      op: Compare;
      value: number;
      not: boolean;
    }
  | { kind: "has"; field: FieldRef; not: boolean }
  /** key:[a, b]: any of them. */
  | { kind: "any"; terms: EventTerm[]; not: boolean };

/** Keys Issues reads as an issue's own: elsewhere refused unless they name a field. */
export const ISSUE_KEYS: readonly string[] = [
  "is",
  "assigned",
  "priority",
  "age",
  "firstseen",
  "lastseen",
  "times_seen",
  "timesseen",
];

/** A field by name, per app that has it; null when none does. */
export function fieldRef(
  name: string,
  byNum: Map<number, SchemaLookup>,
): FieldRef | null {
  const keysByApp = new Map<number, string[]>();
  for (const [num, l] of byNum)
    if (l.knowsField(name)) keysByApp.set(num, l.fieldKeys(name));
  return keysByApp.size > 0 ? { keysByApp, rawKey: name } : null;
}

/** A field by name holding a value, per app that has it; null when none does. */
export function fieldFilter(
  name: string,
  value: string,
  byNum: Map<number, SchemaLookup>,
): FieldFilter | null {
  const ref = fieldRef(name, byNum);
  return ref ? { ...ref, value } : null;
}

/** Per app, the raw values some shown names stand for; undefined for none. */
export function perApp(
  names: string[],
  byNum: Map<number, SchemaLookup>,
  keysOf: (l: SchemaLookup, name: string) => string[],
): Map<number, string[]> | undefined {
  if (names.length === 0) return undefined;
  return new Map(
    [...byNum].map(([num, l]) => [
      num,
      [...new Set(names.flatMap((n) => keysOf(l, n)))],
    ]),
  );
}

/** Per app, the raw levels whose severity, merges followed, falls from `from` to `to`. */
export function levelsInRange<K>(
  byApp: Map<K, SchemaLookup>,
  from: number,
  to: number,
): Map<K, string[]> {
  return new Map(
    [...byApp].map(([app, l]) => [
      app,
      l.schema.levels
        .filter((x) => {
          const s = l.level(x.key).severity;
          return s >= from && s <= to;
        })
        .map((x) => x.key),
    ]),
  );
}

/**
 * A field term as an event term: the field each app's schema names, or
 * words `key:value` for a key no chosen app has, as before; a wildcard,
 * a comparison or has: on such a key is refused.
 */
export function fieldEventTerm(
  t: Extract<SearchTerm, { kind: "field" | "compare" | "has" }>,
  byNum: Map<number, SchemaLookup>,
): EventTerm | string {
  const field = fieldRef(t.key, byNum);
  if (t.kind === "has")
    return field
      ? { kind: "has", field, not: t.not }
      : `has:${t.key} names no field of these apps.`;
  if (t.kind === "compare")
    return field
      ? { kind: "compare", field, op: t.op, value: t.value, not: t.not }
      : `${t.key} names no field of these apps.`;
  if (field)
    return { kind: "field", field, match: t.match, value: t.value, not: t.not };
  if (t.match === "is")
    return { kind: "text", value: `${t.key}:${t.value}`, not: t.not };
  return `${t.key} names no field of these apps.`;
}

/** One term as Explore reads it, or what is wrong with it. */
function exploreTerm(
  t: SearchTerm,
  byNum: Map<number, SchemaLookup>,
): EventTerm | string {
  switch (t.kind) {
    case "text":
    case "regex":
      return t;
    case "levelName":
      return {
        kind: "level",
        byApp: perApp([t.value], byNum, (l, n) => l.levelKeys(n))!,
        not: t.not,
      };
    case "level":
      return {
        kind: "level",
        byApp: levelsInRange(byNum, t.from, t.to),
        not: t.not,
      };
    case "pattern":
      return "pattern: is for Logs.";
    case "fieldRegex":
      return "A regular expression over a field is for Logs.";
    case "list": {
      const terms: EventTerm[] = [];
      for (const x of t.terms) {
        const read = exploreTerm(x, byNum);
        if (typeof read === "string") return read;
        terms.push(read);
      }
      return { kind: "any", terms, not: t.not };
    }
    case "field":
    case "compare":
    case "has": {
      const lower = t.key.toLowerCase();
      if (lower === "category")
        return t.kind === "field" && t.match === "is"
          ? {
              kind: "category",
              byApp: perApp([t.value], byNum, (l, n) => l.categoryKeys(n))!,
              not: t.not,
            }
          : "category: takes a category's name.";
      if (ISSUE_KEYS.includes(lower) && !fieldRef(t.key, byNum))
        return `${t.key}: is for Issues.`;
      return fieldEventTerm(t, byNum);
    }
  }
}

/** Fields an event term names, for FIELDS_MAX. */
export function fieldCount(t: EventTerm): number {
  if (t.kind === "any") return t.terms.reduce((n, x) => n + fieldCount(x), 0);
  return t.kind === "field" || t.kind === "compare" || t.kind === "has" ? 1 : 0;
}

export type ExploreSearch =
  | {
      ok: true;
      /** Levels, categories and fields asked plainly, read as the filters are. */
      levels: string[];
      categories: string[];
      fields: FieldFilter[];
      /** The rest: clauses joined by AND, each of terms joined by OR. */
      clauses: EventTerm[][];
      /** Those clauses as written. */
      written: string[];
    }
  | { ok: false; error: string };

/**
 * Reads Explore's search through each app's schema. level:x, category:x
 * and field:value on their own read as the filter bar's lists, as they
 * always have; everything else becomes clauses for eventSearchSql.
 */
export function readExploreSearch(
  text: string,
  byNum: Map<number, SchemaLookup>,
): ExploreSearch {
  const parsed = parseSearch(text, EVENT_DIALECT);
  if (!parsed.ok) return parsed;
  const levels: string[] = [];
  const categories: string[] = [];
  const fields: FieldFilter[] = [];
  const clauses: EventTerm[][] = [];
  const written: string[] = [];
  let named = 0;
  for (const [i, clause] of parsed.query.clauses.entries()) {
    const only = clause.length === 1 && !clause[0].not ? clause[0] : null;
    if (only?.kind === "levelName") {
      levels.push(only.value);
      continue;
    }
    if (only?.kind === "field" && only.match === "is") {
      if (only.key.toLowerCase() === "category") {
        categories.push(only.value);
        continue;
      }
      const f = fieldFilter(only.key, only.value, byNum);
      if (f) {
        fields.push(f);
        continue;
      }
    }
    const terms: EventTerm[] = [];
    for (const t of clause) {
      const read = exploreTerm(t, byNum);
      if (typeof read === "string") return { ok: false, error: read };
      named += fieldCount(read);
      terms.push(read);
    }
    clauses.push(terms);
    written.push(parsed.written[i]);
  }
  if (fields.length + named > FIELDS_MAX)
    return {
      ok: false,
      error: `A search names at most ${FIELDS_MAX} fields.`,
    };
  return { ok: true, levels, categories, fields, clauses, written };
}

/**
 * Clauses as ClickHouse conditions over errors.events for the apps
 * `appNums`, one per clause, every value bound under `prefix`. They name
 * lvl and cat, so a statement selects the level and category under those
 * aliases (src/lib/schema-sql.ts).
 */
export function eventSearchSql(
  clauses: EventTerm[][],
  appNums: number[],
  prefix = "es",
): {
  conds: string[];
  params: Record<string, string | number | string[] | number[]>;
} {
  const params: Record<string, string | number | string[] | number[]> = {};
  let n = 0;
  const bind = (value: string | number | string[] | number[], type: string) => {
    const name = `${prefix}${n++}`;
    params[name] = value;
    return `{${name}:${type}}`;
  };
  // Apps that read a name the same way share one branch.
  const grouped = (of: (num: number) => string[] | undefined) => {
    const groups = new Map<string, { values: string[]; apps: number[] }>();
    for (const num of appNums) {
      const values = of(num);
      if (!values) continue;
      const id = JSON.stringify(values);
      const g = groups.get(id) ?? { values, apps: [] };
      g.apps.push(num);
      groups.set(id, g);
    }
    return [...groups.values()];
  };
  const among = (byApp: Map<number, string[]>, expr: string) => {
    const groups = grouped((num) => byApp.get(num));
    if (groups.length === 0) return "0";
    return groups
      .map(
        (g) =>
          `(app_num IN ${bind(g.apps, "Array(UInt32)")} AND has(${bind(g.values, "Array(String)")}, ${expr}))`,
      )
      .join(" OR ");
  };
  const onField = (f: FieldRef, test: (key: string) => string) =>
    grouped((num) =>
      (f.keysByApp.get(num) ?? [f.rawKey]).slice(0, FIELD_KEYS_MAX),
    )
      .map(
        (g) =>
          `(app_num IN ${bind(g.apps, "Array(UInt32)")} AND (${g.values
            .map((k) => test(bind(k, "String")))
            .join(" OR ")}))`,
      )
      .join(" OR ") || "0";

  const one = (t: EventTerm): string => {
    switch (t.kind) {
      case "text": {
        const v = bind(t.value, "String");
        return `positionCaseInsensitiveUTF8(title, ${v}) > 0 OR positionCaseInsensitiveUTF8(culprit, ${v}) > 0 OR positionCaseInsensitiveUTF8(message, ${v}) > 0`;
      }
      case "regex": {
        const v = bind(t.value, "String");
        return `match(title, ${v}) OR match(culprit, ${v}) OR match(message, ${v})`;
      }
      case "level":
        return among(t.byApp, "lvl");
      case "category":
        return among(t.byApp, "cat");
      case "field": {
        const v = bind(t.value, "String");
        const test =
          t.match === "is"
            ? (k: string) => `tags[${k}] = ${v}`
            : t.match === "starts"
              ? (k: string) => `startsWith(tags[${k}], ${v})`
              : t.match === "ends"
                ? (k: string) => `endsWith(tags[${k}], ${v})`
                : (k: string) => `position(tags[${k}], ${v}) > 0`;
        return onField(t.field, test);
      }
      case "compare": {
        const v = bind(t.value, "Float64");
        return onField(
          t.field,
          (k) => `toFloat64OrNull(tags[${k}]) ${t.op} ${v}`,
        );
      }
      case "has":
        return onField(t.field, (k) => `mapContains(tags, ${k})`);
      case "any":
        return t.terms.map((x) => `(${one(x)})`).join(" OR ");
    }
  };
  const conds = clauses.map((clause) => {
    const ors = clause.map((t) => (t.not ? `NOT (${one(t)})` : `(${one(t)})`));
    return ors.length === 1 ? ors[0] : `(${ors.join(" OR ")})`;
  });
  return { conds, params };
}
