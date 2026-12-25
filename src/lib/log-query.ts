/*
 * The Logs search box: the shared
 * search language (src/lib/search-query.ts) with the Logs area's columns,
 * and its terms as ClickHouse SQL over errors.logs with bound parameters.
 * The Logs area, log alerts, the API and the MCP all search through it,
 * so a search finds the same lines everywhere. No server-only imports:
 * the area's client code adds and removes terms with it too.
 */
import {
  formatValue,
  parseSearch,
  writtenTokens,
  type Dialect,
  type ParsedSearch,
  type SearchQuery,
  type SearchTerm,
} from "./search-query";

export {
  formatValue,
  LOG_LEVELS,
  levelRange,
  QUERY_MAX,
  rangeOfSeverity,
  REGEX_MAX,
  TERMS_MAX,
  VALUE_MAX,
  type LogLevelLike,
} from "./search-query";

/** Columns a term may name, by the names people write. */
const COLUMNS: Readonly<Record<string, string>> = {
  service: "service",
  env: "environment",
  environment: "environment",
  release: "release",
  source: "source",
  trace: "trace_id",
  trace_id: "trace_id",
  span: "span_id",
  span_id: "span_id",
};

/**
 * The column a name stands for, or undefined. Own names only: constructor
 * and the other members every object has are attribute keys like any.
 */
function columnOf(name: string): string | undefined {
  return Object.hasOwn(COLUMNS, name) ? COLUMNS[name] : undefined;
}

/** Logs: columns by name, key:/x/ a regular expression, level:<word> a range first. */
export const LOG_DIALECT: Dialect = {
  columnOf,
  lowerColumns: ["trace_id", "span_id"],
  fieldRegex: true,
  levelNames: false,
  regexEndsToken: false,
};

export type LogTerm = SearchTerm;

/** Terms joined by AND; each clause holds terms joined by OR. */
export type LogQuery = SearchQuery;

export type ParsedLogQuery = ParsedSearch;

/** Reads the search box; forgiving, so a half-written search still finds lines. */
export function parseLogQuery(input: string): ParsedLogQuery {
  return parseSearch(input, LOG_DIALECT);
}

/** The SQL a query becomes, and the values it binds. */
export interface LogSql {
  /** "1" for a query with no terms. */
  sql: string;
  params: Record<string, string | number>;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * The WHERE condition for a query over errors.logs. Parameters are named
 * `<prefix>0`, `<prefix>1` and so on, so several queries can share one
 * statement (log alerts check many rules at once).
 */
export function logWhere(query: LogQuery, prefix = "lq"): LogSql {
  const params: Record<string, string | number> = {};
  let n = 0;
  const bind = (value: string | number, type: string) => {
    const name = `${prefix}${n++}`;
    params[name] = value;
    return `{${name}:${type}}`;
  };
  const column = (key: string) =>
    columnOf(key) ?? `attributes[${bind(key, "String")}]`;

  const one = (t: LogTerm): string => {
    switch (t.kind) {
      case "text":
        return `lower(body) LIKE ${bind(`%${escapeLike(t.value.toLowerCase())}%`, "String")}`;
      case "regex":
        return `match(body, ${bind(t.value, "String")})`;
      case "field": {
        const c = column(t.key);
        const v = bind(t.value, "String");
        if (t.match === "is") return `${c} = ${v}`;
        if (t.match === "starts") return `startsWith(${c}, ${v})`;
        if (t.match === "ends") return `endsWith(${c}, ${v})`;
        return `position(${c}, ${v}) > 0`;
      }
      case "compare":
        return `toFloat64OrNull(${column(t.key)}) ${t.op} ${bind(t.value, "Float64")}`;
      case "fieldRegex":
        return `match(${column(t.key)}, ${bind(t.value, "String")})`;
      case "has": {
        const c = columnOf(t.key);
        return c
          ? `${c} != ''`
          : `mapContains(attributes, ${bind(t.key, "String")})`;
      }
      case "level":
        if (t.from > t.to) return "0";
        return `severity_number BETWEEN ${bind(t.from, "UInt8")} AND ${bind(t.to, "UInt8")}`;
      case "levelName":
        return `lower(severity_text) = ${bind(t.value.toLowerCase(), "String")}`;
      case "pattern":
        return `pattern_hash = ${bind(t.hash, "UInt64")}`;
      case "list":
        return t.terms.map((x) => `(${one(x)})`).join(" OR ");
    }
  };
  const parts = query.clauses.map((clause) => {
    const ors = clause.map((t) => (t.not ? `NOT (${one(t)})` : `(${one(t)})`));
    return ors.length === 1 ? ors[0] : `(${ors.join(" OR ")})`;
  });
  return { sql: parts.length === 0 ? "1" : parts.join(" AND "), params };
}

/**
 * The search with `key:value` added, or `-key:value` when `exclude`; the
 * term or its opposite already there is taken out first.
 */
export function withTerm(
  input: string,
  key: string,
  value: string,
  exclude = false,
): string {
  const term = `${key}:${formatValue(value)}`;
  const kept = writtenTokens(input, LOG_DIALECT).filter(
    (t) => t !== term && t !== `-${term}` && t !== `!${term}`,
  );
  kept.push(exclude ? `-${term}` : term);
  return kept.join(" ");
}

/** The search without `key:value`, `-key:value` or `!key:value`. */
export function withoutTerm(input: string, key: string, value: string): string {
  const term = `${key}:${formatValue(value)}`;
  return writtenTokens(input, LOG_DIALECT)
    .filter((t) => t !== term && t !== `-${term}` && t !== `!${term}`)
    .join(" ");
}
