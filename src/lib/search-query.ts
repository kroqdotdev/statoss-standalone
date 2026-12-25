/*
 * The one search language of Issues, Explore and Logs:
 * what was written read into tokens, and tokens into terms joined by AND,
 * each clause of terms joined by OR. Each area turns the terms it can
 * into its own WHERE and refuses the rest in one clause: Logs in
 * src/lib/log-query.ts, Explore in src/lib/event-search.ts, Issues in
 * src/lib/issues.ts. No server-only imports: the Logs area's client code
 * adds and removes terms with it too.
 */

/**
 * OpenTelemetry's six severity ranges, as src/lib/app-schema.ts has them
 * (a test keeps the two the same), with the words people write for each.
 */
export const LOG_LEVELS = [
  {
    like: "fatal",
    from: 21,
    to: 24,
    words: [
      "fatal",
      "critical",
      "crit",
      "emerg",
      "emergency",
      "alert",
      "panic",
    ],
  },
  { like: "error", from: 17, to: 20, words: ["error", "err"] },
  { like: "warning", from: 13, to: 16, words: ["warning", "warn"] },
  { like: "info", from: 9, to: 12, words: ["info", "information", "notice"] },
  { like: "debug", from: 5, to: 8, words: ["debug"] },
  { like: "trace", from: 1, to: 4, words: ["trace"] },
] as const;

export type LogLevelLike = (typeof LOG_LEVELS)[number]["like"];

/** The range a word names, or undefined. */
export function levelRange(
  word: string,
): (typeof LOG_LEVELS)[number] | undefined {
  const w = word.toLowerCase();
  return LOG_LEVELS.find((l) => (l.words as readonly string[]).includes(w));
}

/** The range a severity number falls in; 0 and anything outside read as info. */
export function rangeOfSeverity(n: number): (typeof LOG_LEVELS)[number] {
  return LOG_LEVELS.find((l) => n >= l.from && n <= l.to) ?? LOG_LEVELS[3];
}

export const QUERY_MAX = 2_000;
/** Terms one search may hold, each value of a [list] counting as one. */
export const TERMS_MAX = 30;
export const VALUE_MAX = 500;
export const REGEX_MAX = 200;
export const KEY = /^[A-Za-z_@][A-Za-z0-9_.\-@/]{0,127}$/;

export type Compare = ">" | ">=" | "<" | "<=";

export type SearchTerm =
  /** A word or a phrase in the text, any case. */
  | { kind: "text"; value: string; not: boolean }
  /** A regular expression (RE2) over the text. */
  | { kind: "regex"; value: string; not: boolean }
  /** A column, attribute or field: equal, starting, ending or holding the value. */
  | {
      kind: "field";
      key: string;
      match: "is" | "starts" | "ends" | "holds";
      value: string;
      not: boolean;
    }
  /** A column, attribute or field read as a number. */
  | { kind: "compare"; key: string; op: Compare; value: number; not: boolean }
  /** A regular expression over a column or attribute (Logs). */
  | { kind: "fieldRegex"; key: string; value: string; not: boolean }
  /** The attribute or field is there (a column: is not empty). */
  | { kind: "has"; key: string; not: boolean }
  /** A severity range, or from one up or down; or a level by name. */
  | { kind: "level"; from: number; to: number; not: boolean }
  | { kind: "levelName"; value: string; not: boolean }
  /** A pattern by its hash, as the Logs patterns list gives it. */
  | { kind: "pattern"; hash: string; not: boolean }
  /** key:[a, b]: any of the terms, each of them key:a, key:b. */
  | { kind: "list"; terms: SearchTerm[]; not: boolean };

/** Terms joined by AND; each clause holds terms joined by OR. */
export interface SearchQuery {
  clauses: SearchTerm[][];
}

export type ParsedSearch =
  | {
      ok: true;
      query: SearchQuery;
      /** Each clause as it was written, for titles and links. */
      written: string[];
    }
  | { ok: false; error: string };

/**
 * What a key means differs by area; how a search is written does not.
 * Logs name columns and read key:/x/ as a regular expression; Issues and
 * Explore read level:<word> through each app's schema and key:/x/ as a
 * value, as Sentry does with paths.
 */
export interface Dialect {
  /** The column a lower-case key stands for; undefined for an attribute or a field. */
  columnOf?: (lowerKey: string) => string | undefined;
  /** Columns whose values are read in lower case, such as ids. */
  lowerColumns?: readonly string[];
  /** key:/x/ is a regular expression over the key; else a value with slashes. */
  fieldRegex: boolean;
  /** level:<word> names a level by name; else one of the six ranges first. */
  levelNames: boolean;
  /**
   * A /regex/ ends at a space or the end, so /api/users/ stays a word;
   * else whatever follows its closing slash is a token of its own.
   */
  regexEndsToken: boolean;
}

/** Issues and Explore: fields of the apps' schemas, levels by name. */
export const EVENT_DIALECT: Dialect = {
  fieldRegex: false,
  levelNames: true,
  regexEndsToken: true,
};

interface Token {
  text: string;
  /** Written in quotes or slashes as a whole: never OR, never key:value. */
  quoted: "phrase" | "regex" | null;
  not: boolean;
  /** Negated with !, which only key:value terms read so (as Sentry does). */
  bang: boolean;
  /** Where it was written, its sign included. */
  start: number;
  end: number;
}

/** Splits what was written into tokens: words, "phrases", /regexes/, key:"values", key:[lists]. */
function tokenize(input: string, dialect: Dialect): Token[] {
  const out: Token[] = [];
  let i = 0;
  const n = input.length;
  while (i < n) {
    while (i < n && /\s/.test(input[i])) i++;
    if (i >= n) break;
    const start = i;
    let not = false;
    let bang = false;
    if (input[i] === "-" && i + 1 < n && !/\s/.test(input[i + 1])) {
      not = true;
      i++;
    } else if (
      input[i] === "!" &&
      i + 1 < n &&
      !/[\s"/!-]/.test(input[i + 1])
    ) {
      not = true;
      bang = true;
      i++;
    }
    const from = i;
    if (input[i] === '"') {
      const end = input.indexOf('"', i + 1);
      const stop = end === -1 ? n : end;
      i = end === -1 ? n : end + 1;
      out.push({
        text: input.slice(from + 1, stop),
        quoted: "phrase",
        not,
        bang,
        start,
        end: i,
      });
      continue;
    }
    if (input[i] === "/") {
      const end = closingSlash(input, i + 1);
      if (end !== -1) {
        // /regex/i ignores case, as (?i) does.
        const flag =
          input[end + 1] === "i" && !/\S/.test(input[end + 2] ?? " ");
        const after = end + (flag ? 2 : 1);
        if (!dialect.regexEndsToken || after >= n || /\s/.test(input[after])) {
          const text = input.slice(i + 1, end);
          out.push({
            text: flag ? `(?i)${text}` : text,
            quoted: "regex",
            not,
            bang,
            start,
            end: after,
          });
          i = after;
          continue;
        }
      }
    }
    // A bare token, with a quoted, /regex/ or [list] value after its colon kept whole.
    while (i < n && !/\s/.test(input[i])) {
      const next = input[i + 1];
      if (
        input[i] === ":" &&
        (next === '"' || (next === "/" && dialect.fieldRegex))
      ) {
        const end =
          next === '"' ? input.indexOf('"', i + 2) : closingSlash(input, i + 2);
        if (end !== -1) {
          i = end + 1;
          continue;
        }
        if (next === '"') {
          i = n;
          break;
        }
      }
      if (input[i] === ":" && next === "[") {
        const end = closingBracket(input, i + 2);
        if (end !== -1) {
          i = end + 1;
          continue;
        }
      }
      i++;
    }
    out.push({
      text: input.slice(from, i),
      quoted: null,
      not,
      bang,
      start,
      end: i,
    });
  }
  return out;
}

/** The slash that closes a /regex/ begun before `from`, skipping \/; -1 for none. */
function closingSlash(input: string, from: number): number {
  for (let j = from; j < input.length; j++) {
    if (input[j] === "\\") {
      j++;
      continue;
    }
    if (input[j] === "/") return j;
  }
  return -1;
}

/** The ] that closes a [list] begun before `from`, skipping quoted values; -1 for none. */
function closingBracket(input: string, from: number): number {
  for (let j = from; j < input.length; j++) {
    if (input[j] === '"') {
      const q = input.indexOf('"', j + 1);
      if (q === -1) return -1;
      j = q;
      continue;
    }
    if (input[j] === "]") return j;
  }
  return -1;
}

/** A [list]'s values, split at commas outside quotes, quotes kept. */
function listItems(inner: string): string[] {
  const out: string[] = [];
  let at = 0;
  for (let j = 0; j <= inner.length; j++) {
    if (inner[j] === '"') {
      const q = inner.indexOf('"', j + 1);
      j = q === -1 ? inner.length - 1 : q;
      continue;
    }
    if (j === inner.length || inner[j] === ",") {
      const item = inner.slice(at, j).trim();
      if (item !== "") out.push(item);
      at = j + 1;
    }
  }
  return out;
}

/**
 * What a regular expression asks that RE2 (ClickHouse's) cannot do,
 * though JavaScript can: look ahead or behind, refer back to a group, or
 * hold on to what it matched (atomic groups, possessive repeats). Null
 * when it asks none of these. Escapes are skipped as RE2 reads them.
 */
function re2Problem(value: string): string | null {
  const re = "A regular expression in a search";
  let inClass = false;
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (inClass) {
      if (c === "\\") i++;
      else if (c === "]") inClass = false;
      continue;
    }
    if (c === "[") {
      inClass = true;
      // A ] first in a class is the character itself.
      if (value[i + 1] === "]") i++;
      else if (value[i + 1] === "^" && value[i + 2] === "]") i += 2;
      continue;
    }
    if (c === "\\") {
      const next = value[i + 1] ?? "";
      if (/[1-9]/.test(next) || (next === "k" && value[i + 2] === "<"))
        return `${re} cannot refer back to a group (\\1, \\k<name>).`;
      i++;
      continue;
    }
    if (c === "(" && value[i + 1] === "?") {
      const rest = value.slice(i + 2, i + 4);
      if (/^(=|!|<=|<!)/.test(rest))
        return `${re} cannot look ahead or behind ((?=, (?!, (?<=, (?<!).`;
      if (rest.startsWith(">")) return `${re} cannot use atomic groups ((?>).`;
    }
    if (c === "+" && /[*+?}]/.test(value[i - 1] ?? "") && value[i - 2] !== "\\")
      return `${re} cannot use possessive repeats (*+, ++, ?+).`;
  }
  return null;
}

/** Why a regular expression cannot be searched with, or null when it can. */
export function checkRegex(value: string): string | null {
  if (value === "") return "An empty regular expression finds everything.";
  if (value.length > REGEX_MAX)
    return `A regular expression is at most ${REGEX_MAX} characters.`;
  const re2 = re2Problem(value);
  if (re2) return re2;
  try {
    // RE2's leading flags, (?i) and the like, are not JavaScript's.
    new RegExp(value.replace(/^\(\?[imsU]+\)/, ""));
  } catch {
    return `/${value.slice(0, 40)}/ is not a regular expression.`;
  }
  return null;
}

function unquote(value: string): { value: string; quoted: boolean } {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"'))
    return { value: value.slice(1, -1), quoted: true };
  if (value.startsWith('"')) return { value: value.slice(1), quoted: true };
  return { value, quoted: false };
}

/** A key:value token as a term, or a string saying what is wrong; null when it is not one. */
function fieldTerm(
  text: string,
  not: boolean,
  d: Dialect,
): SearchTerm | string | null {
  const colon = text.indexOf(":");
  if (colon <= 0) return null;
  const key = text.slice(0, colon);
  const raw = text.slice(colon + 1);
  // Not a key: a time (12:30), a word ending in a colon, an address (https://).
  if (!KEY.test(key) || raw === "" || raw.startsWith("//")) return null;
  const lower = key.toLowerCase();
  const columnOf = (k: string) => d.columnOf?.(k);

  if (raw.startsWith("[") && raw.endsWith("]")) {
    const items = listItems(raw.slice(1, -1));
    if (items.length === 0) return `${key}:[] names no values.`;
    const terms: SearchTerm[] = [];
    for (const item of items) {
      const t = fieldTerm(`${key}:${item}`, false, d);
      if (typeof t === "string") return t;
      if (t === null || t.kind === "list")
        return `${key}:[${item.slice(0, 40)}] does not read; write key:[a, b].`;
      terms.push(t);
    }
    return terms.length === 1
      ? { ...terms[0], not }
      : { kind: "list", terms, not };
  }
  if (lower === "has") {
    if (!KEY.test(raw)) return `has:${raw.slice(0, 40)} does not name a field.`;
    return {
      kind: "has",
      key: columnOf(raw.toLowerCase()) ? raw.toLowerCase() : raw,
      not,
    };
  }
  if (lower === "pattern") {
    if (!/^\d{1,20}$/.test(raw)) return "pattern: takes a pattern's number.";
    return { kind: "pattern", hash: raw, not };
  }
  if (lower === "level") {
    const m = /^(>=|<=|>|<)?(.+)$/.exec(raw)!;
    const op = m[1] as Compare | undefined;
    const word = unquote(m[2]).value;
    const num = /^\d{1,2}$/.test(word) ? Number(word) : null;
    if (num !== null && (num < 1 || num > 24))
      return "level: takes a severity from 1 to 24.";
    if (d.levelNames && !op && num === null)
      return { kind: "levelName", value: word, not };
    const range = num === null ? levelRange(word) : undefined;
    if (num === null && !range) {
      if (op)
        return `level:${op} takes trace, debug, info, warn, error or fatal.`;
      return { kind: "levelName", value: word, not };
    }
    const from = num ?? range!.from;
    const to = num ?? range!.to;
    if (!op) return { kind: "level", from, to, not };
    if (op === ">=") return { kind: "level", from, to: 24, not };
    if (op === ">") return { kind: "level", from: to + 1, to: 24, not };
    if (op === "<=") return { kind: "level", from: 1, to, not };
    return { kind: "level", from: 1, to: from - 1, not };
  }

  const name = columnOf(lower) ? lower : key;
  if (d.fieldRegex && raw.startsWith("/")) {
    const end = closingSlash(raw, 1);
    const flag = end !== -1 && end === raw.length - 2 && raw.endsWith("i");
    if (end === raw.length - 1 || flag) {
      const value = (flag ? "(?i)" : "") + raw.slice(1, end);
      const problem = checkRegex(value);
      if (problem) return problem;
      return { kind: "fieldRegex", key: name, value, not };
    }
  }
  const cmp = /^(>=|<=|>|<)(-?\d+(?:\.\d+)?)$/.exec(raw);
  if (cmp) {
    if (columnOf(lower)) return `${key}: is not a number.`;
    return {
      kind: "compare",
      key: name,
      op: cmp[1] as Compare,
      value: Number(cmp[2]),
      not,
    };
  }
  const { value, quoted } = unquote(raw);
  if (value.length > VALUE_MAX)
    return `A value is at most ${VALUE_MAX} characters.`;
  let match: "is" | "starts" | "ends" | "holds" = "is";
  let v = value;
  if (!quoted) {
    const head = v.startsWith("*");
    const tail = v.endsWith("*") && v.length > 1;
    if (head && tail) match = "holds";
    else if (head) match = "ends";
    else if (tail) match = "starts";
    v = v.replace(/^\*/, "").replace(/\*$/, "");
    if (v === "") return { kind: "has", key: name, not };
  }
  const column = columnOf(name);
  if (column && d.lowerColumns?.includes(column)) v = v.toLowerCase();
  return { kind: "field", key: name, match, value: v, not };
}

/** How many terms a term counts as: a list, one per value. */
function weight(t: SearchTerm): number {
  return t.kind === "list" ? t.terms.length : 1;
}

/** Reads a search box; forgiving, so a half-written search still finds things. */
export function parseSearch(input: string, dialect: Dialect): ParsedSearch {
  if (input.length > QUERY_MAX)
    return { ok: false, error: `A search is at most ${QUERY_MAX} characters.` };
  const tokens = tokenize(input, dialect);
  const clauses: SearchTerm[][] = [];
  const starts: number[] = [];
  const written: string[] = [];
  let joinNext = false;
  let terms = 0;
  for (let t = 0; t < tokens.length; t++) {
    const tok = tokens[t];
    if (
      tok.quoted === null &&
      !tok.not &&
      tok.text === "OR" &&
      clauses.length > 0 &&
      t + 1 < tokens.length
    ) {
      joinNext = true;
      continue;
    }
    let term: SearchTerm;
    if (tok.quoted === "regex") {
      const problem = checkRegex(tok.text);
      if (problem) return { ok: false, error: problem };
      term = { kind: "regex", value: tok.text, not: tok.not };
    } else if (tok.quoted === "phrase") {
      if (tok.text.length > VALUE_MAX)
        return {
          ok: false,
          error: `A phrase is at most ${VALUE_MAX} characters.`,
        };
      if (tok.text === "") continue;
      term = { kind: "text", value: tok.text, not: tok.not };
    } else {
      const field = fieldTerm(tok.text, tok.not, dialect);
      if (typeof field === "string") return { ok: false, error: field };
      if (field) term = field;
      else {
        // ! negates key:value terms only: !word is the word as written.
        const value = tok.bang ? `!${tok.text}` : tok.text;
        if (value.length > VALUE_MAX)
          return {
            ok: false,
            error: `A word is at most ${VALUE_MAX} characters.`,
          };
        term = { kind: "text", value, not: tok.not && !tok.bang };
      }
    }
    terms += weight(term);
    if (terms > TERMS_MAX)
      return { ok: false, error: `A search has at most ${TERMS_MAX} terms.` };
    if (joinNext) {
      clauses[clauses.length - 1].push(term);
      written[written.length - 1] = input.slice(starts.at(-1), tok.end);
    } else {
      clauses.push([term]);
      starts.push(tok.start);
      written.push(input.slice(tok.start, tok.end));
    }
    joinNext = false;
  }
  return { ok: true, query: { clauses }, written };
}

/**
 * A value as a search box writes it: quoted when it holds a space, a
 * quote or a colon, or would read as a wildcard (`*`), a regular
 * expression (`/`), a comparison (`>`, `<`) or a list (`[`).
 */
export function formatValue(value: string): string {
  return /[\s":]/.test(value) ||
    /^[*<>[]|\*$|^\/.*\/i?$/.test(value) ||
    value === ""
    ? `"${value.replace(/"/g, "")}"`
    : value;
}

/** The tokens of a search as written, quotes and signs kept; a phrase left open is closed. */
export function writtenTokens(input: string, dialect: Dialect): string[] {
  return tokenize(input, dialect).map((t) => {
    const text = input.slice(t.start, t.end);
    const open =
      t.quoted === "phrase" &&
      (!text.endsWith('"') || text.length - (t.not ? 1 : 0) < 2);
    return open ? `${text}"` : text;
  });
}
