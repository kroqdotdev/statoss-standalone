import { randomBytes } from "node:crypto";
import { and, asc, desc, eq, inArray, lt, ne, sql } from "drizzle-orm";
import type { Db } from "@/db";
import {
  app,
  issue,
  RULE_MATCHES,
  RULE_SUBJECTS,
  SCHEMA_KINDS,
  schemaChange,
  schemaItem,
  schemaPlan,
  schemaRule,
  user,
  type App,
  type IssuePriority,
  type RuleMatch,
  type RuleSubject,
  type SchemaChange,
  type SchemaItem,
  type SchemaKind,
  type SchemaRule,
  type SchemaVia,
} from "@/db/schema";
import { newId } from "./ids";
import {
  CATEGORY_COLORS,
  SCHEMA_COLORS,
  colorValue,
  type SchemaColor,
} from "./schema-colors";
import { teamMembers } from "./teams";

export { CATEGORY_COLORS, SCHEMA_COLORS, colorValue, type SchemaColor };

/**
 * An app's own levels, categories, fields and the rules that sort events
 * into them. Kept in SQLite, applied when events and
 * issues are read, changed the same way from the dashboard, the API and
 * the MCP, and every change recorded so it can be undone.
 */

/** OpenTelemetry's six severity ranges, highest first. */
export const SEVERITY_RANGES = [
  { like: "fatal", name: "Fatal", from: 21, to: 24 },
  { like: "error", name: "Error", from: 17, to: 20 },
  { like: "warning", name: "Warning", from: 13, to: 16 },
  { like: "info", name: "Info", from: 9, to: 12 },
  { like: "debug", name: "Debug", from: 5, to: 8 },
  { like: "trace", name: "Trace", from: 1, to: 4 },
] as const;
export type Like = (typeof SEVERITY_RANGES)[number]["like"];
export const LIKES: readonly Like[] = SEVERITY_RANGES.map((r) => r.like);

/** Sentry's five levels: always there, never merged or removed. */
export const BUILTIN_LEVELS: Readonly<Record<string, number>> = {
  fatal: 21,
  error: 17,
  warning: 13,
  info: 9,
  debug: 5,
};

/** Levels some SDKs send that rank somewhere other than error. */
const KNOWN_LEVELS: Readonly<Record<string, number>> = {
  trace: 1,
  notice: 10,
};

export const RANGE_COLORS: Readonly<Record<Like, SchemaColor>> = {
  fatal: "crimson",
  error: "red",
  warning: "amber",
  info: "ink",
  debug: "ash",
  trace: "ash",
};

/** Tags every event carries, kept with a label from the start. */
export const BUILTIN_FIELDS: Readonly<
  Record<string, { label: string; filterable: boolean }>
> = {
  environment: { label: "Environment", filterable: false },
  release: { label: "Release", filterable: false },
  level: { label: "Level", filterable: false },
  browser: { label: "Browser", filterable: true },
  os: { label: "OS", filterable: true },
  runtime: { label: "Runtime", filterable: true },
  url: { label: "URL", filterable: true },
  handled: { label: "Handled", filterable: true },
  mechanism: { label: "Mechanism", filterable: true },
  logger: { label: "Logger", filterable: true },
};

export const FIELD_TYPES = ["text", "number"] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

/** Rows an app may hold of each kind, seen and kept together. */
export const SCHEMA_CAPS: Readonly<Record<SchemaKind, number>> = {
  level: 50,
  category: 200,
  field: 300,
};
export const RULES_MAX = 50;
export const CHANGES_MAX = 50;
export const KEY_MAX: Readonly<Record<SchemaKind, number>> = {
  level: 32,
  category: 64,
  field: 200,
};
export const LABEL_MAX = 60;
export const UNIT_MAX = 16;
export const RULE_VALUE_MAX = 200;
export const PLAN_TTL_MS = 15 * 60 * 1000;

export const KIND_NAMES: Readonly<Record<SchemaKind, string>> = {
  level: "level",
  category: "category",
  field: "field",
};

export const KIND_PLURALS: Readonly<Record<SchemaKind, string>> = {
  level: "levels",
  category: "categories",
  field: "fields",
};

export const SUBJECT_NAMES: Readonly<Record<RuleSubject, string>> = {
  tag: "the tag",
  logger: "the logger",
  exception: "the exception type",
  culprit: "the culprit",
  title: "the title",
  message: "the message",
};

export const MATCH_NAMES: Readonly<Record<RuleMatch, string>> = {
  is: "is",
  starts: "starts with",
  contains: "contains",
};

/** A change refused, with the status and code the API answers with. */
export class SchemaError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 = 400,
    readonly code: string = status === 404
      ? "not_found"
      : status === 409
        ? "conflict"
        : "invalid",
  ) {
    super(message);
  }
}

// Reading

export function isBuiltinLevel(key: string): boolean {
  return Object.hasOwn(BUILTIN_LEVELS, key);
}

export function rangeOf(severity: number): (typeof SEVERITY_RANGES)[number] {
  return (
    SEVERITY_RANGES.find((r) => severity >= r.from && severity <= r.to) ??
    SEVERITY_RANGES[1]
  );
}

/** The severity a level of the app's own starts at, one above its range's built-in. */
export function severityFor(like: Like): number {
  return SEVERITY_RANGES.find((r) => r.like === like)!.from + 1;
}

/** The severity a level arriving unannounced gets, from the Sentry level beside it. */
export function seenSeverity(key: string, sentryLevel: string): number {
  if (isBuiltinLevel(key)) return BUILTIN_LEVELS[key];
  if (Object.hasOwn(KNOWN_LEVELS, key)) return KNOWN_LEVELS[key];
  const like = isBuiltinLevel(sentryLevel) ? (sentryLevel as Like) : "error";
  return severityFor(like);
}

/** PagerDuty's severity for a level's severity number. */
export function alertSeverityOf(
  severity: number,
): "critical" | "error" | "warning" | "info" {
  if (severity >= 21) return "critical";
  if (severity >= 17) return "error";
  if (severity >= 13) return "warning";
  return "info";
}

/** The priority a level gives an issue, until a person sets one. */
export function priorityOfSeverity(severity: number): IssuePriority {
  if (severity >= 17) return "high";
  if (severity >= 13) return "medium";
  return "low";
}

export interface LevelView {
  key: string;
  label: string;
  color: SchemaColor;
  severity: number;
  like: Like;
  kept: boolean;
  builtIn: boolean;
  mergedInto: string | null;
  firstSeen: number | null;
  lastSeen: number | null;
}

export interface CategoryView {
  key: string;
  label: string;
  color: SchemaColor;
  position: number;
  hidden: boolean;
  owner: { id: string; email: string } | null;
  kept: boolean;
  mergedInto: string | null;
  firstSeen: number | null;
  lastSeen: number | null;
}

export interface FieldView {
  key: string;
  label: string;
  type: FieldType;
  unit: string | null;
  filterable: boolean;
  kept: boolean;
  builtIn: boolean;
  mergedInto: string | null;
  position: number;
  firstSeen: number | null;
  lastSeen: number | null;
}

export interface RuleView {
  id: string;
  position: number;
  subject: RuleSubject;
  tagKey: string | null;
  match: RuleMatch;
  value: string;
  level: string | null;
  category: string | null;
}

export interface AppSchema {
  appId: string;
  version: number;
  levels: LevelView[];
  categories: CategoryView[];
  fields: FieldView[];
  rules: RuleView[];
}

function hashOf(text: string): number {
  let h = 0;
  for (let i = 0; i < text.length; i++)
    h = (Math.imul(h, 31) + text.charCodeAt(i)) | 0;
  return Math.abs(h);
}

function colorOr(value: string | null, fallback: SchemaColor): SchemaColor {
  return (SCHEMA_COLORS as readonly string[]).includes(value ?? "")
    ? (value as SchemaColor)
    : fallback;
}

/** What a category without a stored colour paints with: rows from before colours were stored at creation. */
function hashedColor(key: string): SchemaColor {
  return CATEGORY_COLORS[hashOf(key) % CATEGORY_COLORS.length];
}

/**
 * The order an own level picks its colour from: the categories' validated
 * order first, then the rest of the palette, and the chart's ink last: it
 * is the info level's default, so it goes to an own level only once every
 * other colour is taken.
 */
const LEVEL_COLORS: readonly SchemaColor[] = [
  ...CATEGORY_COLORS,
  // The neutrals last: grey reads as the ink, and both as volume.
  ...SCHEMA_COLORS.filter(
    (c) =>
      !CATEGORY_COLORS.includes(c) &&
      c !== "ink" &&
      c !== "ash" &&
      c !== "grey",
  ),
  "grey",
  "ink",
  "ash",
];

/**
 * The colour a new category or own level takes: the first of its order
 * that no level or category of the app paints with, and past the end the
 * one used least. Colours stored on rows count, and so do the ones rows
 * without a stored colour paint with.
 */
function nextColor(
  kind: SchemaKind,
  rows: Pick<SchemaItem, "kind" | "key" | "color" | "severity">[],
): SchemaColor {
  const used = new Map<SchemaColor, number>();
  const add = (c: SchemaColor) => used.set(c, (used.get(c) ?? 0) + 1);
  const levelRows = new Map(
    rows.filter((r) => r.kind === "level").map((r) => [r.key, r]),
  );
  for (const key of Object.keys(BUILTIN_LEVELS))
    add(
      colorOr(
        levelRows.get(key)?.color ?? null,
        RANGE_COLORS[rangeOf(BUILTIN_LEVELS[key]).like],
      ),
    );
  for (const r of rows) {
    if (r.kind === "level" && !isBuiltinLevel(r.key))
      add(
        colorOr(
          r.color,
          RANGE_COLORS[rangeOf(r.severity ?? seenSeverity(r.key, "")).like],
        ),
      );
    else if (r.kind === "category") add(colorOr(r.color, hashedColor(r.key)));
  }
  const order = kind === "level" ? LEVEL_COLORS : CATEGORY_COLORS;
  let best = order[0];
  for (const c of order) {
    if (!used.has(c)) return c;
    if (used.get(c)! < (used.get(best) ?? 0)) best = c;
  }
  return best;
}

/** The built-in levels' names until a team renames them. */
const BUILTIN_LABELS: Readonly<Record<string, string>> = {
  fatal: "Fatal",
  error: "Error",
  warning: "Warning",
  info: "Info",
  debug: "Debug",
};

function levelView(key: string, row: ItemRow | undefined): LevelView {
  const builtIn = isBuiltinLevel(key);
  const severity = builtIn
    ? BUILTIN_LEVELS[key]
    : (row?.severity ?? seenSeverity(key, ""));
  const like = rangeOf(severity).like;
  return {
    key,
    label: row?.label ?? BUILTIN_LABELS[key] ?? key,
    color: colorOr(row?.color ?? null, RANGE_COLORS[like]),
    severity,
    like,
    kept: builtIn || (row?.kept ?? false),
    builtIn,
    mergedInto: builtIn ? null : (row?.mergedInto ?? null),
    firstSeen: row?.firstSeen ?? null,
    lastSeen: row?.lastSeen ?? null,
  };
}

function categoryView(key: string, row: ItemRow | undefined): CategoryView {
  return {
    key,
    label: row?.label ?? key,
    color: colorOr(row?.color ?? null, hashedColor(key)),
    position: row?.position ?? 0,
    hidden: row?.hidden ?? false,
    owner:
      row?.ownerId && row.ownerEmail
        ? { id: row.ownerId, email: row.ownerEmail }
        : null,
    kept: row?.kept ?? false,
    mergedInto: row?.mergedInto ?? null,
    firstSeen: row?.firstSeen ?? null,
    lastSeen: row?.lastSeen ?? null,
  };
}

function fieldView(key: string, row: ItemRow | undefined): FieldView {
  const builtIn = BUILTIN_FIELDS[key];
  return {
    key,
    label: row?.label ?? builtIn?.label ?? key,
    type: row?.fieldType === "number" ? "number" : "text",
    unit: row?.unit ?? null,
    filterable: row ? row.filterable : (builtIn?.filterable ?? false),
    kept: row?.kept ?? Boolean(builtIn),
    builtIn: Boolean(builtIn),
    mergedInto: row?.mergedInto ?? null,
    position: row?.position ?? 0,
    firstSeen: row?.firstSeen ?? null,
    lastSeen: row?.lastSeen ?? null,
  };
}

type ItemRow = SchemaItem & { ownerEmail: string | null };

function itemRows(db: Db, appIds: string[]): ItemRow[] {
  if (appIds.length === 0) return [];
  return db
    .select({ item: schemaItem, ownerEmail: user.email })
    .from(schemaItem)
    .leftJoin(user, eq(user.id, schemaItem.ownerId))
    .where(inArray(schemaItem.appId, appIds))
    .all()
    .map((r) => ({ ...r.item, ownerEmail: r.ownerEmail }));
}

function ruleView(r: SchemaRule): RuleView {
  return {
    id: r.id,
    position: r.position,
    subject: r.subject,
    tagKey: r.tagKey,
    match: r.match,
    value: r.value,
    level: r.level,
    category: r.category,
  };
}

function build(
  a: Pick<App, "id" | "schemaVersion">,
  rows: ItemRow[],
  rules: SchemaRule[],
): AppSchema {
  const levels = new Map<string, LevelView>();
  for (const key of Object.keys(BUILTIN_LEVELS))
    levels.set(key, levelView(key, undefined));
  const categories: CategoryView[] = [];
  const fields: FieldView[] = [];
  for (const row of rows) {
    if (row.kind === "level") levels.set(row.key, levelView(row.key, row));
    else if (row.kind === "category")
      categories.push(categoryView(row.key, row));
    else fields.push(fieldView(row.key, row));
  }
  const byPosition = (
    x: { position: number; key: string },
    y: { position: number; key: string },
  ) => x.position - y.position || x.key.localeCompare(y.key);
  return {
    appId: a.id,
    version: a.schemaVersion,
    levels: [...levels.values()].sort(
      (x, y) => y.severity - x.severity || x.key.localeCompare(y.key),
    ),
    categories: categories.sort(byPosition),
    fields: fields.sort(byPosition),
    rules: rules
      .slice()
      .sort((x, y) => x.position - y.position)
      .map(ruleView),
  };
}

/** An app's whole schema, built-in levels included. */
export function appSchema(
  db: Db,
  a: Pick<App, "id" | "schemaVersion">,
): AppSchema {
  return build(
    a,
    itemRows(db, [a.id]),
    db.select().from(schemaRule).where(eq(schemaRule.appId, a.id)).all(),
  );
}

/**
 * Lookups the scheduler reuses across one pull's alerts and emails, by
 * app; a change or a newly seen value drops the app's.
 */
const lookups = new Map<string, SchemaLookup>();

function forget(appId: string): void {
  lookups.delete(appId);
}

/** An app's lookup, built once until its schema changes. */
export function cachedLookup(db: Db, appId: string): SchemaLookup {
  let found = lookups.get(appId);
  if (!found) {
    if (lookups.size >= 1000) lookups.clear();
    found = new SchemaLookup(appSchema(db, { id: appId, schemaVersion: 0 }));
    lookups.set(appId, found);
  }
  return found;
}

/** How one raw level of an app shows, for a line that names it. */
export function levelOf(db: Db, appId: string, raw: string): LevelView {
  return cachedLookup(db, appId).level(raw);
}

/** Several apps' schemas at once, by app id. */
export function appSchemas(
  db: Db,
  apps: Pick<App, "id" | "schemaVersion">[],
): Map<string, AppSchema> {
  const ids = apps.map((a) => a.id);
  const rows = itemRows(db, ids);
  const rules =
    ids.length === 0
      ? []
      : db
          .select()
          .from(schemaRule)
          .where(inArray(schemaRule.appId, ids))
          .all();
  return new Map(
    apps.map((a) => [
      a.id,
      build(
        a,
        rows.filter((r) => r.appId === a.id),
        rules.filter((r) => r.appId === a.id),
      ),
    ]),
  );
}

/**
 * Reads raw values through a schema: a level, category or field as it
 * shows, merges followed, and the raw values a shown one stands for.
 */
export class SchemaLookup {
  private levels = new Map<string, LevelView>();
  private categories = new Map<string, CategoryView>();
  private fields = new Map<string, FieldView>();

  constructor(readonly schema: AppSchema) {
    for (const l of schema.levels) this.levels.set(l.key, l);
    for (const c of schema.categories) this.categories.set(c.key, c);
    for (const f of schema.fields) this.fields.set(f.key, f);
  }

  /** How a raw level shows: its own row, the one it is merged into, or defaults. */
  level(raw: string): LevelView {
    const own = this.levels.get(raw) ?? levelView(raw, undefined);
    return (own.mergedInto && this.levels.get(own.mergedInto)) || own;
  }

  /** How a raw category shows; null for none or a hidden one. */
  category(raw: string): CategoryView | null {
    if (!raw) return null;
    const own = this.categories.get(raw) ?? categoryView(raw, undefined);
    const shown =
      (own.mergedInto && this.categories.get(own.mergedInto)) || own;
    return shown.hidden ? null : shown;
  }

  field(key: string): FieldView {
    const own = this.fields.get(key) ?? fieldView(key, undefined);
    return (own.mergedInto && this.fields.get(own.mergedInto)) || own;
  }

  /** The raw levels that show as the level a search names, by key or label. */
  levelKeys(name: string): string[] {
    return keysFor(name, this.schema.levels);
  }

  categoryKeys(name: string): string[] {
    return keysFor(name, this.schema.categories);
  }

  fieldKeys(name: string): string[] {
    return keysFor(name, this.schema.fields);
  }

  /**
   * The key a raw category reads as, merges followed, hidden or not; null
   * for none. For rules, which name categories by key alone.
   */
  categoryKeyOf(raw: string): string | null {
    if (!raw) return null;
    const own = this.categories.get(raw);
    return own?.mergedInto ?? raw;
  }

  /** Whether a name is one of the app's fields, by key or label. */
  knowsField(name: string): boolean {
    const wanted = name.trim().toLowerCase();
    return this.schema.fields.some(
      (f) => f.key.toLowerCase() === wanted || f.label.toLowerCase() === wanted,
    );
  }

  /** Whether the schema has a row for a raw level, or it is built in. */
  knowsLevel(rawLevel: string): boolean {
    return this.levels.has(rawLevel) || isBuiltinLevel(rawLevel);
  }

  /**
   * The priority a raw level gives. A level the schema has no row for yet
   * ranks by the Sentry level its event carried beside it.
   */
  priority(rawLevel: string, sentryLevel = ""): IssuePriority {
    return priorityOfSeverity(
      this.knowsLevel(rawLevel)
        ? this.level(rawLevel).severity
        : seenSeverity(rawLevel, sentryLevel),
    );
  }
}

function keysFor(
  name: string,
  rows: { key: string; label: string; mergedInto: string | null }[],
): string[] {
  const wanted = name.trim().toLowerCase();
  const matched = rows.filter(
    (r) => r.key.toLowerCase() === wanted || r.label.toLowerCase() === wanted,
  );
  if (matched.length === 0) return [name.trim()];
  // A merged row is searched as the one it reads as, with all merged into it.
  const targets = new Set(matched.map((r) => r.mergedInto ?? r.key));
  return [
    ...new Set([
      ...targets,
      ...rows
        .filter((r) => r.mergedInto !== null && targets.has(r.mergedInto))
        .map((r) => r.key),
    ]),
  ];
}

/** "When the logger is payments: category billing". */
export function describeRule(
  r: Pick<
    RuleView,
    "subject" | "tagKey" | "match" | "value" | "level" | "category"
  >,
): string {
  const what =
    r.subject === "tag"
      ? `the tag ${r.tagKey ?? ""}`
      : SUBJECT_NAMES[r.subject];
  const sets = [
    r.level === null ? null : `level ${r.level}`,
    r.category === null ? null : `category ${r.category}`,
  ]
    .filter(Boolean)
    .join(" and ");
  return `When ${what} ${MATCH_NAMES[r.match]} "${r.value}": ${sets}`;
}

// Changes

export interface RuleInput {
  subject: RuleSubject;
  tagKey: string | null;
  match: RuleMatch;
  value: string;
  level: string | null;
  category: string | null;
}

export type Change =
  | { op: "keep"; kind: SchemaKind; key: string }
  | {
      op: "set";
      kind: SchemaKind;
      key: string;
      label?: string | null;
      color?: SchemaColor | null;
      like?: Like;
      severity?: number;
      hidden?: boolean;
      owner?: string | null;
      type?: FieldType;
      unit?: string | null;
      filterable?: boolean;
    }
  | { op: "move"; kind: SchemaKind; key: string; position: number }
  | { op: "merge"; kind: SchemaKind; key: string; into: string }
  | { op: "unmerge"; kind: SchemaKind; key: string }
  | { op: "remove"; kind: SchemaKind; key: string }
  | { op: "add_rule"; rule: RuleInput; position?: number }
  | { op: "move_rule"; id: string; position: number }
  | { op: "remove_rule"; id: string };

const OPS = [
  "keep",
  "set",
  "move",
  "merge",
  "unmerge",
  "remove",
  "add_rule",
  "move_rule",
  "remove_rule",
] as const;

const CONTROL = /[\u0000-\u001f\u007f]/;

/** A level, category or field key as stored, or a thrown SchemaError. */
export function cleanKey(
  kind: SchemaKind,
  value: unknown,
  what = "key",
): string {
  if (typeof value !== "string")
    throw new SchemaError(`${what} must be a string.`);
  let key = value.trim();
  if (kind === "level") key = key.toLowerCase();
  if (key === "") throw new SchemaError(`${what} is empty.`);
  if (key.length > KEY_MAX[kind])
    throw new SchemaError(
      `A ${KIND_NAMES[kind]} is at most ${KEY_MAX[kind]} characters.`,
    );
  if (CONTROL.test(key))
    throw new SchemaError(`${what} has a control character.`);
  if (kind === "field" && key.startsWith("statoss."))
    throw new SchemaError("Tags starting with statoss. are not fields.");
  return key;
}

function cleanText(
  value: unknown,
  max: number,
  what: string,
  allowEmpty = false,
): string | null {
  if (value === null) return null;
  if (typeof value !== "string") throw new SchemaError(`${what} must be text.`);
  const text = value.trim();
  if (text === "") {
    if (allowEmpty) return null;
    throw new SchemaError(`${what} is empty.`);
  }
  if (text.length > max)
    throw new SchemaError(`${what} is at most ${max} characters.`);
  if (CONTROL.test(text))
    throw new SchemaError(`${what} has a control character.`);
  return text;
}

/** Text that must be there: null or missing is refused like empty. */
function requiredText(value: unknown, max: number, what: string): string {
  if (value === null || value === undefined)
    throw new SchemaError(`${what} is required.`);
  return cleanText(value, max, what)!;
}

function cleanPosition(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0)
    throw new SchemaError("position must be a whole number from 0.");
  return Math.min(value, 1000);
}

function oneOf<T extends string>(
  value: unknown,
  options: readonly T[],
  what: string,
): T {
  if (
    typeof value === "string" &&
    (options as readonly string[]).includes(value)
  )
    return value as T;
  throw new SchemaError(`${what} must be one of ${options.join(", ")}.`);
}

function cleanRule(raw: unknown): RuleInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new SchemaError("rule must be an object.");
  const r = raw as Record<string, unknown>;
  const subject = oneOf(r.subject, RULE_SUBJECTS, "rule.subject");
  const tagKey =
    subject === "tag" ? cleanKey("field", r.tagKey, "rule.tagKey") : null;
  const match = oneOf(r.match ?? "is", RULE_MATCHES, "rule.match");
  const value = requiredText(r.value, RULE_VALUE_MAX, "rule.value");
  const level =
    r.level === undefined || r.level === null || r.level === ""
      ? null
      : cleanKey("level", r.level, "rule.level");
  const category =
    r.category === undefined || r.category === null || r.category === ""
      ? null
      : cleanKey("category", r.category, "rule.category");
  if (level === null && category === null)
    throw new SchemaError("A rule sets a level, a category or both.");
  return { subject, tagKey, match, value, level, category };
}

/** The changes a caller sent, checked for shape; meaning is checked when applied. */
export function readChanges(raw: unknown, most = CHANGES_MAX): Change[] {
  if (!Array.isArray(raw))
    throw new SchemaError("changes must be a list of changes.");
  if (raw.length === 0) throw new SchemaError("changes is empty.");
  if (raw.length > most)
    throw new SchemaError(`At most ${most} changes at a time.`);
  return raw.map((item, i): Change => {
    try {
      return readChange(item);
    } catch (err) {
      if (err instanceof SchemaError)
        throw new SchemaError(`Change ${i + 1}: ${err.message}`, err.status);
      throw err;
    }
  });
}

function readChange(raw: unknown): Change {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new SchemaError("a change must be an object.");
  const c = raw as Record<string, unknown>;
  const op = oneOf(c.op, OPS, "op");
  if (op === "add_rule")
    return {
      op,
      rule: cleanRule(c.rule),
      ...(c.position === undefined
        ? {}
        : { position: cleanPosition(c.position) }),
    };
  if (op === "move_rule" || op === "remove_rule") {
    const id = requiredText(c.id, 64, "id");
    return op === "move_rule"
      ? { op, id, position: cleanPosition(c.position) }
      : { op, id };
  }
  const kind = oneOf(c.kind, SCHEMA_KINDS, "kind");
  const key = cleanKey(kind, c.key);
  switch (op) {
    case "keep":
    case "unmerge":
    case "remove":
      return { op, kind, key };
    case "move":
      if (kind === "level")
        throw new SchemaError("Levels are ordered by severity, not moved.");
      return { op, kind, key, position: cleanPosition(c.position) };
    case "merge":
      return { op, kind, key, into: cleanKey(kind, c.into, "into") };
    case "set":
      return readSet(kind, key, c);
  }
}

function readSet(
  kind: SchemaKind,
  key: string,
  c: Record<string, unknown>,
): Change {
  const allowed: Record<SchemaKind, string[]> = {
    level: ["label", "color", "like", "severity"],
    category: ["label", "color", "hidden", "owner"],
    field: ["label", "type", "unit", "filterable"],
  };
  for (const name of [
    "label",
    "color",
    "like",
    "severity",
    "hidden",
    "owner",
    "type",
    "unit",
    "filterable",
  ])
    if (c[name] !== undefined && !allowed[kind].includes(name))
      throw new SchemaError(
        `A ${KIND_NAMES[kind]} has no ${name}; it takes ${allowed[kind].join(", ")}.`,
      );
  const out: Extract<Change, { op: "set" }> = { op: "set", kind, key };
  if (c.label !== undefined)
    out.label = cleanText(c.label, LABEL_MAX, "label", true);
  if (c.color !== undefined)
    out.color =
      c.color === null || c.color === ""
        ? null
        : oneOf(c.color, SCHEMA_COLORS, "color");
  if (c.like !== undefined) out.like = oneOf(c.like, LIKES, "like");
  if (c.severity !== undefined) {
    const s = c.severity;
    if (typeof s !== "number" || !Number.isInteger(s) || s < 1 || s > 24)
      throw new SchemaError("severity must be a whole number from 1 to 24.");
    if (out.like !== undefined && rangeOf(s).like !== out.like)
      throw new SchemaError(
        `Severity ${s} is not in the ${out.like} range; ${out.like} runs ${rangeText(out.like)}.`,
      );
    out.severity = s;
  }
  if (c.hidden !== undefined) {
    if (typeof c.hidden !== "boolean")
      throw new SchemaError("hidden must be true or false.");
    out.hidden = c.hidden;
  }
  if (c.owner !== undefined)
    out.owner =
      c.owner === null || c.owner === ""
        ? null
        : cleanText(c.owner, 320, "owner");
  if (c.type !== undefined) out.type = oneOf(c.type, FIELD_TYPES, "type");
  if (c.unit !== undefined)
    out.unit = cleanText(c.unit, UNIT_MAX, "unit", true);
  if (c.filterable !== undefined) {
    if (typeof c.filterable !== "boolean")
      throw new SchemaError("filterable must be true or false.");
    out.filterable = c.filterable;
  }
  return out;
}

function rangeText(like: Like): string {
  const r = SEVERITY_RANGES.find((x) => x.like === like)!;
  return `${r.from} to ${r.to}`;
}

// A whole schema, as code declares it

/** Changes a whole declared schema may come to: every row of every kind at most. */
export const DESIRED_CHANGES_MAX =
  SCHEMA_CAPS.level + SCHEMA_CAPS.category + SCHEMA_CAPS.field + 2 * RULES_MAX;

type SetChange = Extract<Change, { op: "set" }>;

/**
 * A schema as code declares it: each value with only the settings it gives.
 * A kind the code says nothing of is null, and left as it is, prune or not.
 */
export interface DesiredSchema {
  levels: Map<string, SetChange> | null;
  categories: Map<string, SetChange> | null;
  fields: Map<string, SetChange> | null;
  rules: RuleInput[] | null;
}

const SETTINGS: Readonly<Record<SchemaKind, readonly string[]>> = {
  level: ["label", "color", "like", "severity"],
  category: ["label", "color", "hidden", "owner"],
  field: ["label", "type", "unit", "filterable"],
};

function desiredKind(
  kind: SchemaKind,
  raw: unknown,
  what: string,
): Map<string, SetChange> | null {
  if (raw === undefined || raw === null) return null;
  // A list of names, or names with their settings.
  let entries: [string, unknown][];
  if (Array.isArray(raw)) entries = raw.map((name) => [String(name), {}]);
  else if (typeof raw === "object")
    entries = Object.entries(raw as Record<string, unknown>);
  else throw new SchemaError(`${what} must be names, or names with settings.`);
  if (entries.length > SCHEMA_CAPS[kind])
    throw new SchemaError(
      `${what} holds at most ${SCHEMA_CAPS[kind]} ${KIND_PLURALS[kind]}.`,
    );
  const out = new Map<string, SetChange>();
  for (const [name, value] of entries) {
    const settings =
      kind === "level" && typeof value === "string" ? { like: value } : value;
    if (!settings || typeof settings !== "object" || Array.isArray(settings))
      throw new SchemaError(`${what}.${name} must be settings.`);
    // A misspelt setting is refused, not passed over.
    for (const k of Object.keys(settings))
      if (!SETTINGS[kind].includes(k))
        throw new SchemaError(
          `${what}.${name} has no ${k}; a ${KIND_NAMES[kind]} takes ${SETTINGS[kind].join(", ")}.`,
        );
    try {
      const key = cleanKey(kind, name);
      const set = readSet(kind, key, settings as Record<string, unknown>);
      if (set.op === "set") out.set(key, set);
    } catch (err) {
      if (err instanceof SchemaError)
        throw new SchemaError(`${what}.${name}: ${err.message}`);
      throw err;
    }
  }
  return out;
}

/** A declared schema, checked; unknown keys are refused. */
export function readDesired(raw: unknown): DesiredSchema {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new SchemaError(
      "desired must be a schema: levels, categories, fields, rules.",
    );
  const d = raw as Record<string, unknown>;
  for (const k of Object.keys(d))
    if (!["levels", "categories", "fields", "rules"].includes(k))
      throw new SchemaError(
        `desired has no ${k}; it takes levels, categories, fields and rules.`,
      );
  let rules: RuleInput[] | null = null;
  if (d.rules !== undefined && d.rules !== null) {
    if (!Array.isArray(d.rules))
      throw new SchemaError("desired.rules must be a list of rules.");
    if (d.rules.length > RULES_MAX)
      throw new SchemaError(`desired.rules holds at most ${RULES_MAX} rules.`);
    rules = d.rules.map((r, i) => {
      try {
        return cleanRule(r);
      } catch (err) {
        if (err instanceof SchemaError)
          throw new SchemaError(`desired.rules ${i + 1}: ${err.message}`);
        throw err;
      }
    });
  }
  return {
    levels: desiredKind("level", d.levels, "desired.levels"),
    categories: desiredKind("category", d.categories, "desired.categories"),
    fields: desiredKind("field", d.fields, "desired.fields"),
    rules,
  };
}

function ruleId(r: RuleInput): string {
  return JSON.stringify([
    r.subject,
    r.tagKey,
    r.match,
    r.value,
    r.level,
    r.category,
  ]);
}

/** A built-in field: there whatever the code says, so never pruned. */
function isBuiltinField(key: string): boolean {
  return Object.hasOwn(BUILTIN_FIELDS, key);
}

export interface DesiredResult {
  changes: Change[];
  /** What prune left in place, and why. */
  notes: string[];
}

/**
 * The changes that bring an app's schema to what code declares: each named
 * value set to the settings given that differ from how it reads now (a
 * built-in level or field reads as its defaults) and kept, rules it lists
 * added, and with `prune` the kept values and rules it leaves out removed.
 * A kind the code says nothing of is left alone. Prune never removes a
 * built-in level or field, a merged spelling, a value others are merged
 * into, or a value a rule that stays still names; it says so in `notes`.
 * Removals go first, so a kind at its cap can be reshaped in one plan.
 */
export function desiredChanges(
  db: Db,
  a: Pick<App, "id" | "teamId" | "schemaVersion">,
  desired: DesiredSchema,
  prune: boolean,
): DesiredResult {
  const rows = db
    .select()
    .from(schemaItem)
    .where(eq(schemaItem.appId, a.id))
    .all();
  const rowOf = (kind: SchemaKind, key: string) =>
    rows.find((r) => r.kind === kind && r.key === key);
  const lookup = new SchemaLookup(appSchema(db, a));
  const members = teamMembers(db, a.teamId);
  const ownerOf = (given: string | null) => {
    if (given === null) return null;
    const wanted = given.toLowerCase();
    return (
      members.find(
        (m) => m.userId === given || m.email.toLowerCase() === wanted,
      )?.userId ?? given
    );
  };
  const removals: Change[] = [];
  const sets: Change[] = [];
  const adds: Change[] = [];
  const notes: string[] = [];
  const rules = db
    .select()
    .from(schemaRule)
    .where(eq(schemaRule.appId, a.id))
    .orderBy(asc(schemaRule.position))
    .all();

  // Rules that stay, the code's own included, keep the values they name.
  const leaving = new Set<string>();
  if (prune && desired.rules !== null) {
    const wanted = new Set(desired.rules.map(ruleId));
    for (const r of rules)
      if (!wanted.has(ruleId(r))) {
        removals.push({ op: "remove_rule", id: r.id });
        leaving.add(r.id);
      }
  }
  const named = new Set<string>();
  for (const r of [
    ...rules.filter((x) => !leaving.has(x.id)),
    ...(desired.rules ?? []),
  ]) {
    if (r.level !== null) named.add(`level\u0000${r.level}`);
    if (r.category !== null) named.add(`category\u0000${r.category}`);
  }

  const kinds: [SchemaKind, Map<string, SetChange> | null][] = [
    ["level", desired.levels],
    ["category", desired.categories],
    ["field", desired.fields],
  ];
  for (const [kind, wanted] of kinds) {
    if (wanted === null) continue;
    for (const [key, set] of wanted) {
      const row = rowOf(kind, key);
      const builtIn =
        (kind === "level" && isBuiltinLevel(key)) ||
        (kind === "field" && isBuiltinField(key));
      // How it reads now: a value with no row reads as its defaults.
      const view =
        kind === "level"
          ? lookup.level(key)
          : kind === "category"
            ? (lookup.schema.categories.find((c) => c.key === key) ??
              lookup.category(key))
            : lookup.field(key);
      const want: SetChange = { op: "set", kind, key };
      let differs = false;
      const note = (k: keyof SetChange, same: boolean) => {
        if (set[k] === undefined || same) return;
        (want as Record<string, unknown>)[k] = set[k];
        differs = true;
      };
      note("label", (view?.label ?? key) === (set.label ?? key));
      if (kind !== "field")
        note(
          "color",
          set.color === null
            ? (row?.color ?? null) === null
            : (view as { color?: string } | null)?.color === set.color,
        );
      if (kind === "level") {
        const severity = (view as LevelView).severity;
        if (set.severity !== undefined)
          note("severity", set.severity === severity);
        else if (set.like !== undefined)
          note("like", rangeOf(severity).like === set.like);
      }
      if (kind === "category") {
        note("hidden", (row?.hidden ?? false) === set.hidden);
        if (set.owner !== undefined)
          note("owner", (row?.ownerId ?? null) === ownerOf(set.owner));
      }
      if (kind === "field") {
        const f = view as FieldView;
        note("type", f.type === set.type);
        note("unit", (f.unit ?? null) === (set.unit ?? null));
        note("filterable", f.filterable === set.filterable);
      }
      // A new value takes every setting the code gives it.
      if (!row && !builtIn) sets.push(set);
      else if (differs) sets.push(want);
      else if (row && !row.kept && !builtIn)
        sets.push({ op: "keep", kind, key });
    }
  }

  if (desired.rules !== null) {
    const have = new Set(rules.map(ruleId));
    for (const r of desired.rules)
      if (!have.has(ruleId(r))) {
        adds.push({ op: "add_rule", rule: r });
        have.add(ruleId(r));
      }
  }

  if (prune)
    for (const [kind, wanted] of kinds) {
      if (wanted === null) continue;
      for (const r of rows) {
        if (r.kind !== kind || !r.kept || r.mergedInto !== null) continue;
        if (wanted.has(r.key)) continue;
        if (kind === "level" && isBuiltinLevel(r.key)) continue;
        if (kind === "field" && isBuiltinField(r.key)) continue;
        const what = `the ${KIND_NAMES[kind]} ${r.key}`;
        if (rows.some((x) => x.kind === kind && x.mergedInto === r.key)) {
          notes.push(`Kept ${what}: values are merged into it.`);
          continue;
        }
        if (named.has(`${kind}\u0000${r.key}`)) {
          notes.push(`Kept ${what}: a rule sets it.`);
          continue;
        }
        removals.push({ op: "remove", kind, key: r.key });
      }
    }
  return { changes: [...removals, ...sets, ...adds], notes };
}

/** A row or rule's settings as they stood, for undo. */
type ItemState = Omit<SchemaItem, "updatedAt">;
type RuleState = SchemaRule;

export type SchemaTouched =
  | {
      type: "item";
      kind: SchemaKind;
      key: string;
      before: ItemState | null;
      after: ItemState | null;
    }
  | {
      type: "rule";
      id: string;
      before: RuleState | null;
      after: RuleState | null;
    };

/** What a change did to one row or rule, as a plan or a history shows it. */
export interface Effect {
  what: string;
  action: "added" | "changed" | "removed";
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

/** Settings that a change decides; seen times and the row's own id are left out. */
function itemSettings(s: ItemState | null): Record<string, unknown> | null {
  if (!s) return null;
  return {
    kept: s.kept,
    label: s.label,
    color: s.color,
    severity: s.severity,
    position: s.position,
    hidden: s.hidden,
    mergedInto: s.mergedInto,
    ownerId: s.ownerId,
    fieldType: s.fieldType,
    unit: s.unit,
    filterable: s.filterable,
  };
}

function ruleSettings(s: RuleState | null): Record<string, unknown> | null {
  if (!s) return null;
  return {
    position: s.position,
    subject: s.subject,
    tagKey: s.tagKey,
    match: s.match,
    value: s.value,
    level: s.level,
    category: s.category,
  };
}

function same(
  x: Record<string, unknown> | null,
  y: Record<string, unknown> | null,
): boolean {
  return JSON.stringify(x) === JSON.stringify(y);
}

function stateOf(row: SchemaItem | undefined): ItemState | null {
  if (!row) return null;
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { updatedAt, ...rest } = row;
  return rest;
}

/** Runs changes against an app inside a transaction, noting everything touched. */
class Writer {
  private before = new Map<string, ItemState | RuleState | null>();
  private items = new Map<string, { kind: SchemaKind; key: string }>();
  private ruleIds = new Set<string>();
  readonly lines: string[] = [];
  levelsChanged = false;
  rulesChanged = false;

  constructor(
    private db: Db,
    private a: Pick<App, "id" | "teamId">,
    private now: number,
  ) {}

  private item(kind: SchemaKind, key: string): SchemaItem | undefined {
    return this.db
      .select()
      .from(schemaItem)
      .where(
        and(
          eq(schemaItem.appId, this.a.id),
          eq(schemaItem.kind, kind),
          eq(schemaItem.key, key),
        ),
      )
      .get();
  }

  private noteItem(kind: SchemaKind, key: string): void {
    const id = `item:${kind}:${key}`;
    if (!this.before.has(id)) {
      this.before.set(id, stateOf(this.item(kind, key)));
      this.items.set(id, { kind, key });
    }
    if (kind === "level") this.levelsChanged = true;
  }

  private noteRule(id: string): void {
    const at = `rule:${id}`;
    if (!this.before.has(at)) {
      this.before.set(
        at,
        this.db.select().from(schemaRule).where(eq(schemaRule.id, id)).get() ??
          null,
      );
      this.ruleIds.add(id);
    }
    this.rulesChanged = true;
  }

  private exists(kind: SchemaKind, key: string): boolean {
    return (kind === "level" && isBuiltinLevel(key)) || !!this.item(kind, key);
  }

  /** Rows of a kind toward its cap; the built-in levels do not count. */
  private count(kind: SchemaKind): number {
    return this.db
      .select({ key: schemaItem.key })
      .from(schemaItem)
      .where(and(eq(schemaItem.appId, this.a.id), eq(schemaItem.kind, kind)))
      .all()
      .filter((r) => !(kind === "level" && isBuiltinLevel(r.key))).length;
  }

  /** The row, made kept when it is not there yet. */
  private ensure(kind: SchemaKind, key: string): SchemaItem {
    const found = this.item(kind, key);
    if (found) return found;
    if (
      !(kind === "level" && isBuiltinLevel(key)) &&
      this.count(kind) >= SCHEMA_CAPS[kind]
    )
      throw new SchemaError(
        `An app holds at most ${SCHEMA_CAPS[kind]} ${KIND_PLURALS[kind]}; remove one first.`,
      );
    this.noteItem(kind, key);
    const last =
      this.db
        .select({ p: sql<number>`max(${schemaItem.position})` })
        .from(schemaItem)
        .where(and(eq(schemaItem.appId, this.a.id), eq(schemaItem.kind, kind)))
        .get()?.p ?? -1;
    const builtInField = kind === "field" ? BUILTIN_FIELDS[key] : undefined;
    const row = {
      id: newId(),
      appId: this.a.id,
      kind,
      key,
      color:
        kind === "field" || (kind === "level" && isBuiltinLevel(key))
          ? null
          : nextColor(
              kind,
              this.db
                .select({
                  kind: schemaItem.kind,
                  key: schemaItem.key,
                  color: schemaItem.color,
                  severity: schemaItem.severity,
                })
                .from(schemaItem)
                .where(eq(schemaItem.appId, this.a.id))
                .all(),
            ),
      kept: true,
      severity:
        kind === "level"
          ? isBuiltinLevel(key)
            ? BUILTIN_LEVELS[key]
            : seenSeverity(key, "")
          : null,
      position: kind === "level" ? 0 : last + 1,
      filterable: builtInField?.filterable ?? false,
      label: builtInField?.label ?? null,
      createdAt: this.now,
      updatedAt: this.now,
    };
    this.db.insert(schemaItem).values(row).run();
    return this.item(kind, key)!;
  }

  private update(row: SchemaItem, set: Partial<SchemaItem>): void {
    this.noteItem(row.kind, row.key);
    this.db
      .update(schemaItem)
      .set({ ...set, updatedAt: this.now })
      .where(eq(schemaItem.id, row.id))
      .run();
  }

  private name(kind: SchemaKind, key: string): string {
    return `the ${KIND_NAMES[kind]} ${key}`;
  }

  run(c: Change): void {
    switch (c.op) {
      case "keep": {
        const had = this.item(c.kind, c.key);
        const row = this.ensure(c.kind, c.key);
        if (had && !had.kept) this.update(row, { kept: true });
        this.lines.push(`Kept ${this.name(c.kind, c.key)}`);
        return;
      }
      case "set":
        return this.set(c);
      case "move":
        return this.move(c.kind, c.key, c.position);
      case "merge":
        return this.merge(c.kind, c.key, c.into);
      case "unmerge": {
        const row = this.item(c.kind, c.key);
        if (!row)
          throw new SchemaError(
            `There is no ${KIND_NAMES[c.kind]} ${c.key}.`,
            404,
          );
        if (row.mergedInto !== null) this.update(row, { mergedInto: null });
        this.lines.push(`Unmerged ${this.name(c.kind, c.key)}`);
        return;
      }
      case "remove":
        return this.remove(c.kind, c.key);
      case "add_rule":
        return this.addRule(c.rule, c.position);
      case "move_rule": {
        const rules = this.rules();
        const at = rules.findIndex((r) => r.id === c.id);
        if (at < 0) throw new SchemaError(`There is no rule ${c.id}.`, 404);
        const [moved] = rules.splice(at, 1);
        rules.splice(Math.min(c.position, rules.length), 0, moved);
        this.renumberRules(rules);
        this.lines.push(`Moved a rule: ${describeRule(moved)}`);
        return;
      }
      case "remove_rule": {
        const rules = this.rules();
        const found = rules.find((r) => r.id === c.id);
        if (!found) throw new SchemaError(`There is no rule ${c.id}.`, 404);
        this.noteRule(found.id);
        this.db.delete(schemaRule).where(eq(schemaRule.id, found.id)).run();
        this.renumberRules(rules.filter((r) => r.id !== found.id));
        this.lines.push(`Removed a rule: ${describeRule(found)}`);
        return;
      }
    }
  }

  private set(c: Extract<Change, { op: "set" }>): void {
    const had = this.item(c.kind, c.key);
    const row = this.ensure(c.kind, c.key);
    const set: Partial<SchemaItem> = { kept: true };
    if (c.label !== undefined) set.label = c.label;
    if (c.kind === "level") {
      if (c.color !== undefined) set.color = c.color;
      if (c.like !== undefined || c.severity !== undefined) {
        if (isBuiltinLevel(c.key))
          throw new SchemaError(
            `The built-in level ${c.key} keeps severity ${BUILTIN_LEVELS[c.key]}.`,
          );
        // A new range moves the level to its start; one it is already in keeps it.
        set.severity =
          c.severity ??
          (row.severity !== null && rangeOf(row.severity).like === c.like
            ? row.severity
            : severityFor(c.like!));
      }
    } else if (c.kind === "category") {
      if (c.color !== undefined) set.color = c.color;
      if (c.hidden !== undefined) set.hidden = c.hidden;
      if (c.owner !== undefined) set.ownerId = this.owner(c.owner);
    } else {
      if (c.type !== undefined) set.fieldType = c.type;
      if (c.unit !== undefined) set.unit = c.unit;
      if (c.filterable !== undefined) set.filterable = c.filterable;
    }
    this.update(row, set);
    this.lines.push(`${had ? "Changed" : "Added"} ${this.name(c.kind, c.key)}`);
  }

  /** A team member by id or email; null clears. */
  private owner(given: string | null): string | null {
    if (given === null) return null;
    const wanted = given.toLowerCase();
    const found = teamMembers(this.db, this.a.teamId).find(
      (m) => m.userId === given || m.email.toLowerCase() === wanted,
    );
    if (!found) throw new SchemaError(`${given} is not a member of the team.`);
    return found.userId;
  }

  private ordered(kind: SchemaKind): SchemaItem[] {
    return this.db
      .select()
      .from(schemaItem)
      .where(and(eq(schemaItem.appId, this.a.id), eq(schemaItem.kind, kind)))
      .orderBy(asc(schemaItem.position), asc(schemaItem.key))
      .all();
  }

  private move(kind: SchemaKind, key: string, position: number): void {
    const rows = this.ordered(kind);
    const at = rows.findIndex((r) => r.key === key);
    if (at < 0)
      throw new SchemaError(`There is no ${KIND_NAMES[kind]} ${key}.`, 404);
    const [moved] = rows.splice(at, 1);
    rows.splice(Math.min(position, rows.length), 0, moved);
    rows.forEach((r, i) => {
      if (r.position !== i) this.update(r, { position: i });
    });
    this.lines.push(`Moved ${this.name(kind, key)}`);
  }

  private merge(kind: SchemaKind, key: string, into: string): void {
    if (key === into)
      throw new SchemaError(
        `A ${KIND_NAMES[kind]} cannot be merged into itself.`,
      );
    if (kind === "level" && isBuiltinLevel(key))
      throw new SchemaError(`The built-in level ${key} cannot be merged.`);
    const row = this.item(kind, key);
    if (!row)
      throw new SchemaError(`There is no ${KIND_NAMES[kind]} ${key}.`, 404);
    if (!this.exists(kind, into))
      throw new SchemaError(`There is no ${KIND_NAMES[kind]} ${into}.`, 404);
    const target = this.item(kind, into);
    if (target?.mergedInto)
      throw new SchemaError(
        `${into} is merged into ${target.mergedInto}; merge into ${target.mergedInto} instead.`,
      );
    // What read as this one now reads as the target, one step deep.
    for (const other of this.db
      .select()
      .from(schemaItem)
      .where(
        and(
          eq(schemaItem.appId, this.a.id),
          eq(schemaItem.kind, kind),
          eq(schemaItem.mergedInto, key),
        ),
      )
      .all())
      this.update(other, { mergedInto: into });
    this.update(row, { mergedInto: into, kept: true });
    this.lines.push(`Merged ${this.name(kind, key)} into ${into}`);
  }

  private remove(kind: SchemaKind, key: string): void {
    if (kind === "level" && isBuiltinLevel(key))
      throw new SchemaError(`The built-in level ${key} cannot be removed.`);
    const row = this.item(kind, key);
    if (!row)
      throw new SchemaError(`There is no ${KIND_NAMES[kind]} ${key}.`, 404);
    if (kind !== "field") {
      const naming = this.rules().find((r) =>
        kind === "level" ? r.level === key : r.category === key,
      );
      if (naming)
        throw new SchemaError(
          `A rule sets ${this.name(kind, key)} (${describeRule(naming)}); remove the rule first.`,
          409,
        );
    }
    for (const other of this.db
      .select()
      .from(schemaItem)
      .where(
        and(
          eq(schemaItem.appId, this.a.id),
          eq(schemaItem.kind, kind),
          eq(schemaItem.mergedInto, key),
        ),
      )
      .all())
      this.update(other, { mergedInto: null });
    this.noteItem(kind, key);
    this.db.delete(schemaItem).where(eq(schemaItem.id, row.id)).run();
    this.lines.push(`Removed ${this.name(kind, key)}`);
  }

  private rules(): SchemaRule[] {
    return this.db
      .select()
      .from(schemaRule)
      .where(eq(schemaRule.appId, this.a.id))
      .orderBy(asc(schemaRule.position), asc(schemaRule.createdAt))
      .all();
  }

  private renumberRules(rules: SchemaRule[]): void {
    rules.forEach((r, i) => {
      if (r.position === i) return;
      this.noteRule(r.id);
      this.db
        .update(schemaRule)
        .set({ position: i })
        .where(eq(schemaRule.id, r.id))
        .run();
    });
  }

  private addRule(input: RuleInput, position?: number): void {
    const rules = this.rules();
    if (rules.length >= RULES_MAX)
      throw new SchemaError(`An app holds at most ${RULES_MAX} rules.`);
    if (input.level !== null) this.ensureKept("level", input.level);
    if (input.category !== null) this.ensureKept("category", input.category);
    const id = newId();
    this.noteRule(id);
    this.db
      .insert(schemaRule)
      .values({
        id,
        appId: this.a.id,
        position: rules.length,
        ...input,
        createdAt: this.now,
      })
      .run();
    const made = this.db
      .select()
      .from(schemaRule)
      .where(eq(schemaRule.id, id))
      .get()!;
    rules.splice(Math.min(position ?? rules.length, rules.length), 0, made);
    this.renumberRules(rules);
    this.lines.push(`Added a rule: ${describeRule(input)}`);
  }

  private ensureKept(kind: SchemaKind, key: string): void {
    if (kind === "level" && isBuiltinLevel(key)) return;
    const had = this.item(kind, key);
    const row = this.ensure(kind, key);
    if (had && !had.kept) this.update(row, { kept: true });
  }

  /** Everything touched, as it was before and is now. */
  touched(): SchemaTouched[] {
    const out: SchemaTouched[] = [];
    for (const [id, { kind, key }] of this.items)
      out.push({
        type: "item",
        kind,
        key,
        before: this.before.get(id) as ItemState | null,
        after: stateOf(this.item(kind, key)),
      });
    for (const id of this.ruleIds)
      out.push({
        type: "rule",
        id,
        before: this.before.get(`rule:${id}`) as RuleState | null,
        after:
          this.db
            .select()
            .from(schemaRule)
            .where(eq(schemaRule.id, id))
            .get() ?? null,
      });
    return out.filter((t) =>
      t.type === "item"
        ? !same(itemSettings(t.before), itemSettings(t.after))
        : !same(ruleSettings(t.before), ruleSettings(t.after)),
    );
  }
}

/** How each touched row or rule changed, for a plan or a history. */
export function effectsOf(touched: SchemaTouched[]): Effect[] {
  return touched.map((t) => {
    const what =
      t.type === "item"
        ? `${KIND_NAMES[t.kind]} ${t.key}`
        : `rule ${describeRule((t.after ?? t.before)!)}`;
    const before =
      t.type === "item" ? itemSettings(t.before) : ruleSettings(t.before);
    const after =
      t.type === "item" ? itemSettings(t.after) : ruleSettings(t.after);
    return {
      what,
      action:
        before === null ? "added" : after === null ? "removed" : "changed",
      before,
      after,
    };
  });
}

/** Moves the priority of the app's issues at each level, where nobody set one. */
function reprioritize(db: Db, a: Pick<App, "id" | "schemaVersion">): void {
  const lookup = new SchemaLookup(appSchema(db, a));
  // A level with no row ranked by the Sentry level beside it, which the
  // issue does not keep: the pull set its priority, and it stays.
  const levels = db
    .selectDistinct({ level: issue.level })
    .from(issue)
    .where(and(eq(issue.appId, a.id), eq(issue.prioritySet, false)))
    .all()
    .filter(({ level }) => lookup.knowsLevel(level));
  for (const { level } of levels)
    db.update(issue)
      .set({ priority: lookup.priority(level) })
      .where(
        and(
          eq(issue.appId, a.id),
          eq(issue.level, level),
          eq(issue.prioritySet, false),
          ne(issue.priority, lookup.priority(level)),
        ),
      )
      .run();
}

export interface Actor {
  /** The person, or the person who made the API key. */
  id: string | null;
  label: string;
  via: SchemaVia;
}

export interface Applied {
  change: SchemaChange;
  effects: Effect[];
  rulesChanged: boolean;
}

class Rollback extends Error {}

function runChanges(
  db: Db,
  a: App,
  changes: Change[],
  now: number,
): { writer: Writer; touched: SchemaTouched[] } {
  const writer = new Writer(db, a, now);
  for (const [i, c] of changes.entries())
    try {
      writer.run(c);
    } catch (err) {
      if (err instanceof SchemaError)
        throw new SchemaError(
          changes.length > 1 ? `Change ${i + 1}: ${err.message}` : err.message,
          err.status,
          err.code,
        );
      throw err;
    }
  return { writer, touched: writer.touched() };
}

function record(
  db: Db,
  a: App,
  actor: Actor,
  summary: string,
  changes: unknown,
  touched: SchemaTouched[],
  levelsChanged: boolean,
  rulesChanged: boolean,
  now: number,
  undoOf: string | null = null,
): SchemaChange {
  forget(a.id);
  const current = db.select().from(app).where(eq(app.id, a.id)).get()!;
  db.update(app)
    .set({
      schemaVersion: current.schemaVersion + 1,
      ...(rulesChanged ? { rulesVersion: current.rulesVersion + 1 } : {}),
    })
    .where(eq(app.id, a.id))
    .run();
  if (levelsChanged)
    reprioritize(db, { id: a.id, schemaVersion: current.schemaVersion + 1 });
  const row = {
    id: newId(),
    appId: a.id,
    at: now,
    actorId: actor.id,
    actor: actor.label.slice(0, 200),
    via: actor.via,
    summary: summary.slice(0, 1000) || "No change",
    changes: JSON.stringify(changes),
    touched: JSON.stringify(touched),
    undoOf,
    undoneAt: null,
  };
  db.insert(schemaChange).values(row).run();
  return row;
}

/** Applies changes at once, as the dashboard does, and records them. */
export function applyChanges(
  db: Db,
  a: App,
  changes: Change[],
  actor: Actor,
  now: number,
): Applied {
  return db.transaction((tx) => {
    const { writer, touched } = runChanges(tx, a, changes, now);
    const change = record(
      tx,
      a,
      actor,
      writer.lines.join("; "),
      changes,
      touched,
      writer.levelsChanged,
      writer.rulesChanged,
      now,
    );
    return {
      change,
      effects: effectsOf(touched),
      rulesChanged: writer.rulesChanged,
    };
  });
}

export interface Plan {
  handle: string;
  expiresAt: number;
  version: number;
  summary: string;
  effects: Effect[];
  warnings: string[];
  /** A merge or a remove: an agent should ask its person first. */
  confirm: boolean;
}

/**
 * Checks changes by running them and rolling them back, and keeps them
 * under a handle that `applyPlan` takes within 15 minutes.
 */
export function planChanges(
  db: Db,
  given: App,
  changes: Change[],
  keyId: string,
  now: number,
): Plan {
  // As it stands now, so the plan's version is the one it was checked on.
  const a = db.select().from(app).where(eq(app.id, given.id)).get() ?? given;
  let summary = "";
  let effects: Effect[] = [];
  try {
    db.transaction((tx) => {
      const { writer, touched } = runChanges(tx, a, changes, now);
      summary = writer.lines.join("; ");
      effects = effectsOf(touched);
      throw new Rollback();
    });
  } catch (err) {
    if (!(err instanceof Rollback)) throw err;
  }
  const warnings: string[] = [];
  for (const c of changes) {
    if (c.op !== "merge" && c.op !== "remove") continue;
    if (c.kind === "field") continue;
    const column = c.kind === "level" ? issue.level : issue.category;
    const n =
      db
        .select({ n: sql<number>`count(*)` })
        .from(issue)
        .where(and(eq(issue.appId, a.id), eq(column, c.key)))
        .get()?.n ?? 0;
    if (n > 0)
      warnings.push(
        c.op === "merge"
          ? `${n} ${n === 1 ? "issue reads" : "issues read"} as ${c.into} after this.`
          : `${n} ${n === 1 ? "issue keeps" : "issues keep"} the ${KIND_NAMES[c.kind]} ${c.key}; it shows as seen again when events name it.`,
      );
  }
  db.delete(schemaPlan).where(lt(schemaPlan.expiresAt, now)).run();
  const handle = randomBytes(18).toString("base64url");
  const expiresAt = now + PLAN_TTL_MS;
  db.insert(schemaPlan)
    .values({
      id: handle,
      appId: a.id,
      version: a.schemaVersion,
      changes: JSON.stringify(changes),
      keyId,
      expiresAt,
    })
    .run();
  return {
    handle,
    expiresAt,
    version: a.schemaVersion,
    summary: summary || "No change",
    effects,
    warnings,
    confirm: changes.some((c) => c.op === "merge" || c.op === "remove"),
  };
}

/** Applies a plan by its handle, if the schema has not changed since. */
export function applyPlan(
  db: Db,
  a: App,
  handle: unknown,
  keyId: string,
  actor: Actor,
  now: number,
): Applied {
  if (typeof handle !== "string" || handle === "")
    throw new SchemaError("handle is required: the one plan gave.");
  const plan = db
    .select()
    .from(schemaPlan)
    .where(and(eq(schemaPlan.id, handle), eq(schemaPlan.appId, a.id)))
    .get();
  if (!plan || plan.keyId !== keyId || plan.expiresAt < now)
    throw new SchemaError(
      "No such plan for this app and key, or it expired; plan again.",
      404,
    );
  // As it stands now, not as the caller read it before awaiting a body.
  const current = db.select().from(app).where(eq(app.id, a.id)).get();
  if (!current || plan.version !== current.schemaVersion)
    throw new SchemaError(
      "The schema changed since the plan; plan again.",
      409,
    );
  const applied = applyChanges(
    db,
    current,
    readChanges(JSON.parse(plan.changes), DESIRED_CHANGES_MAX),
    actor,
    now,
  );
  db.delete(schemaPlan).where(eq(schemaPlan.id, handle)).run();
  return applied;
}

/** An app's changes, newest first. */
export function schemaChanges(
  db: Db,
  appId: string,
  limit = 20,
): SchemaChange[] {
  return db
    .select()
    .from(schemaChange)
    .where(eq(schemaChange.appId, appId))
    .orderBy(desc(schemaChange.at), desc(schemaChange.id))
    .limit(Math.max(1, Math.min(limit, 100)))
    .all();
}

export function touchedOf(change: SchemaChange): SchemaTouched[] {
  try {
    const parsed = JSON.parse(change.touched) as unknown;
    return Array.isArray(parsed) ? (parsed as SchemaTouched[]) : [];
  } catch {
    return [];
  }
}

/**
 * Puts back what a change touched, if each row and rule still reads as
 * the change left it; otherwise says which changed since.
 */
export function undoChange(
  db: Db,
  a: App,
  changeId: string,
  actor: Actor,
  now: number,
): Applied {
  return db.transaction((tx) => {
    const change = tx
      .select()
      .from(schemaChange)
      .where(and(eq(schemaChange.id, changeId), eq(schemaChange.appId, a.id)))
      .get();
    if (!change) throw new SchemaError("There is no such change.", 404);
    if (change.undoneAt !== null)
      throw new SchemaError("That change is already undone.", 409);
    const touched = touchedOf(change);
    const itemNow = (kind: SchemaKind, key: string) =>
      stateOf(
        tx
          .select()
          .from(schemaItem)
          .where(
            and(
              eq(schemaItem.appId, a.id),
              eq(schemaItem.kind, kind),
              eq(schemaItem.key, key),
            ),
          )
          .get(),
      );
    const ruleNow = (id: string) =>
      tx.select().from(schemaRule).where(eq(schemaRule.id, id)).get() ?? null;
    // A row or rule only renumbered since, by another's move or removal,
    // is not changed: its place is kept unless this change moved it.
    const placed = (t: SchemaTouched) =>
      t.before !== null &&
      t.after !== null &&
      t.before.position !== t.after.position;
    const unplaced = (x: Record<string, unknown> | null, t: SchemaTouched) =>
      x === null || placed(t) ? x : { ...x, position: null };
    const moved = touched.filter((t) => {
      if (t.type === "rule")
        return !same(
          unplaced(ruleSettings(ruleNow(t.id)), t),
          unplaced(ruleSettings(t.after), t),
        );
      const current = itemNow(t.kind, t.key);
      // A removed value that events brought back as seen is no change.
      if (t.after === null && current !== null && isFresh(current))
        return false;
      return !same(
        unplaced(itemSettings(current), t),
        unplaced(itemSettings(t.after), t),
      );
    });
    if (moved.length > 0)
      throw new SchemaError(
        `Changed since: ${moved
          .slice(0, 5)
          .map((t) =>
            t.type === "item" ? `the ${KIND_NAMES[t.kind]} ${t.key}` : "a rule",
          )
          .join(", ")}. Undo the later change first.`,
        409,
      );
    let levels = false;
    let rules = false;
    const back: SchemaTouched[] = [];
    // An owner who has left since is not put back.
    const members = new Set(teamMembers(tx, a.teamId).map((m) => m.userId));
    for (const t of touched) {
      if (t.type === "item") {
        if (t.kind === "level") levels = true;
        const current = itemNow(t.kind, t.key);
        if (current)
          tx.delete(schemaItem).where(eq(schemaItem.id, current.id)).run();
        if (t.before)
          tx.insert(schemaItem)
            .values({
              ...t.before,
              ownerId:
                t.before.ownerId && members.has(t.before.ownerId)
                  ? t.before.ownerId
                  : null,
              position:
                current && !placed(t) ? current.position : t.before.position,
              // Seen times keep running while the change stood.
              firstSeen: current?.firstSeen ?? t.before.firstSeen,
              lastSeen: current?.lastSeen ?? t.before.lastSeen,
              updatedAt: now,
            })
            .run();
        back.push({ ...t, before: t.after, after: itemNow(t.kind, t.key) });
      } else {
        rules = true;
        const current = ruleNow(t.id);
        tx.delete(schemaRule).where(eq(schemaRule.id, t.id)).run();
        if (t.before)
          tx.insert(schemaRule)
            .values({
              ...t.before,
              position:
                current && !placed(t) ? current.position : t.before.position,
            })
            .run();
        back.push({ ...t, before: t.after, after: ruleNow(t.id) });
      }
    }
    // Rows put back one by one must still make a whole schema.
    const problem = schemaProblem(tx, a.id);
    if (problem)
      throw new SchemaError(
        `Undoing it would leave ${problem}. Undo the later change first.`,
        409,
      );
    tx.update(schemaChange)
      .set({ undoneAt: now })
      .where(eq(schemaChange.id, change.id))
      .run();
    const made = record(
      tx,
      a,
      actor,
      `Undid: ${change.summary}`,
      { undo: change.id },
      back,
      levels,
      rules,
      now,
      change.id,
    );
    return { change: made, effects: effectsOf(back), rulesChanged: rules };
  });
}

/** A row as events alone leave it: nothing anyone set on it. */
function isFresh(r: ItemState): boolean {
  const builtInField = r.kind === "field" ? BUILTIN_FIELDS[r.key] : undefined;
  // A new category or own level is given a colour as it is first seen; until
  // someone keeps it, that colour is not a setting.
  const untouched =
    (r.color === null || (!r.kept && r.kind !== "field")) &&
    r.hidden === false &&
    r.mergedInto === null &&
    r.ownerId === null &&
    r.fieldType === null &&
    r.unit === null;
  if (!untouched) return false;
  if (builtInField)
    return (
      r.label === builtInField.label && r.filterable === builtInField.filterable
    );
  if (r.kind === "level" && isBuiltinLevel(r.key)) return r.label === null;
  return !r.kept && r.label === null && !r.filterable;
}

/**
 * What, if anything, keeps an app's schema from standing as the changes
 * would leave it: a merge into a row that is gone or merged itself, a rule
 * naming a level or category that is gone, or more rows than the caps.
 */
function schemaProblem(db: Db, appId: string): string | null {
  const rows = db
    .select()
    .from(schemaItem)
    .where(eq(schemaItem.appId, appId))
    .all();
  const byKey = new Map(rows.map((r) => [`${r.kind}\u0000${r.key}`, r]));
  const there = (kind: SchemaKind, key: string) =>
    (kind === "level" && isBuiltinLevel(key)) ||
    byKey.has(`${kind}\u0000${key}`);
  for (const r of rows) {
    if (r.mergedInto === null) continue;
    const target = byKey.get(`${r.kind}\u0000${r.mergedInto}`);
    if (!there(r.kind, r.mergedInto) || r.mergedInto === r.key)
      return `the ${KIND_NAMES[r.kind]} ${r.key} merged into ${r.mergedInto}, which is gone`;
    if (target?.mergedInto)
      return `the ${KIND_NAMES[r.kind]} ${r.key} merged into ${r.mergedInto}, which is merged into ${target.mergedInto}`;
  }
  const rules = db
    .select()
    .from(schemaRule)
    .where(eq(schemaRule.appId, appId))
    .all();
  for (const r of rules) {
    if (r.level !== null && !there("level", r.level))
      return `a rule setting the level ${r.level}, which is gone`;
    if (r.category !== null && !there("category", r.category))
      return `a rule setting the category ${r.category}, which is gone`;
  }
  if (rules.length > RULES_MAX) return `more than ${RULES_MAX} rules`;
  for (const kind of SCHEMA_KINDS) {
    const n = rows.filter(
      (r) => r.kind === kind && !(kind === "level" && isBuiltinLevel(r.key)),
    ).length;
    if (n > SCHEMA_CAPS[kind])
      return `more than ${SCHEMA_CAPS[kind]} ${KIND_PLURALS[kind]}`;
  }
  return null;
}

// Seen values

/** A value events named in the last pull, as ClickHouse counted it. */
export interface SeenValue {
  appNum: number;
  kind: SchemaKind;
  key: string;
  /** For levels: the Sentry level beside it. */
  like: string;
}

/**
 * Notes values the pull saw: new ones become seen rows within the caps,
 * known ones get a new last seen. Built-in levels and fields arrive kept.
 */
export function recordSeen(db: Db, values: SeenValue[], now: number): number {
  if (values.length === 0) return 0;
  const nums = [...new Set(values.map((v) => v.appNum))];
  const apps = db
    .select({ id: app.id, num: app.num })
    .from(app)
    .where(inArray(app.num, nums))
    .all();
  let added = 0;
  for (const a of apps) {
    forget(a.id);
    const mine = values.filter((v) => v.appNum === a.num);
    db.transaction((tx) => {
      const rows = tx
        .select({
          kind: schemaItem.kind,
          key: schemaItem.key,
          position: schemaItem.position,
          color: schemaItem.color,
          severity: schemaItem.severity,
        })
        .from(schemaItem)
        .where(eq(schemaItem.appId, a.id))
        .all();
      const known = new Set(rows.map((r) => `${r.kind}\u0000${r.key}`));
      const counts: Record<SchemaKind, number> = {
        level: 0,
        category: 0,
        field: 0,
      };
      const last: Record<SchemaKind, number> = {
        level: -1,
        category: -1,
        field: -1,
      };
      for (const r of rows) {
        if (!(r.kind === "level" && isBuiltinLevel(r.key))) counts[r.kind]++;
        last[r.kind] = Math.max(last[r.kind], r.position);
      }
      const seen: Record<SchemaKind, string[]> = {
        level: [],
        category: [],
        field: [],
      };
      for (const v of mine) {
        let key: string;
        try {
          key = cleanKey(v.kind, v.key);
        } catch {
          continue;
        }
        if (known.has(`${v.kind}\u0000${key}`)) {
          seen[v.kind].push(key);
          continue;
        }
        const builtIn = v.kind === "level" && isBuiltinLevel(key);
        if (!builtIn && counts[v.kind] >= SCHEMA_CAPS[v.kind]) continue;
        known.add(`${v.kind}\u0000${key}`);
        if (!builtIn) counts[v.kind]++;
        const builtInField =
          v.kind === "field" ? BUILTIN_FIELDS[key] : undefined;
        const severity = v.kind === "level" ? seenSeverity(key, v.like) : null;
        const color =
          v.kind === "field" || builtIn ? null : nextColor(v.kind, rows);
        rows.push({
          kind: v.kind,
          key,
          position: 0,
          color,
          severity,
        });
        tx.insert(schemaItem)
          .values({
            id: newId(),
            appId: a.id,
            kind: v.kind,
            key,
            color,
            kept:
              (v.kind === "level" && isBuiltinLevel(key)) ||
              builtInField !== undefined,
            label: builtInField?.label ?? null,
            severity,
            position: v.kind === "level" ? 0 : ++last[v.kind],
            filterable: builtInField?.filterable ?? false,
            firstSeen: now,
            lastSeen: now,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoNothing()
          .run();
        added++;
      }
      for (const kind of SCHEMA_KINDS)
        for (let i = 0; i < seen[kind].length; i += 200)
          tx.update(schemaItem)
            .set({
              lastSeen: now,
              firstSeen: sql`coalesce(${schemaItem.firstSeen}, ${now})`,
            })
            .where(
              and(
                eq(schemaItem.appId, a.id),
                eq(schemaItem.kind, kind),
                inArray(schemaItem.key, seen[kind].slice(i, i + 200)),
              ),
            )
            .run();
    });
  }
  return added;
}

/** Rows seen and not kept yet, per app, for the app list's hint. */
export function unkeptCount(db: Db, appId: string): number {
  return (
    db
      .select({ n: sql<number>`count(*)` })
      .from(schemaItem)
      .where(and(eq(schemaItem.appId, appId), eq(schemaItem.kept, false)))
      .get()?.n ?? 0
  );
}
