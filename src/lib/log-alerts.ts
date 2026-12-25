import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  type SQL,
} from "drizzle-orm";
import type { Db } from "@/db";
import {
  alert as alertTable,
  alertSource,
  app,
  logAlertRule,
  project,
  statusPage,
  LOG_ALERT_KINDS,
  type AlertSource,
  type App,
  type LogAlertKind,
  type LogAlertRule,
} from "@/db/schema";
import { latestAlert, openAlert } from "./alert-records";
import { ClickHouseError, type ChClient, type ChParams } from "./clickhouse";
import { env } from "./env";
import { newId } from "./ids";
import { applyTo, applyTrigger } from "./intake";
import { placeName, type OnCallPlace } from "./on-call-place";
import { rulePageAllowed, rulePageId } from "./rule-page";
import {
  ENVIRONMENT_MAX,
  ENVIRONMENTS_MAX,
  minutesText,
  PICK_A_PAGE,
  PLACE_COLUMNS,
  routingProblem,
  writeRouting,
} from "./issue-alerts";
import {
  logWhere,
  parseLogQuery,
  rangeOfSeverity,
  type LogQuery,
} from "./log-query";
import { isTooBroad } from "./logs";
import { onCallOn, SOURCE_NAME_MAX, type SourceRouting } from "./on-call";

/**
 * Log alerts. A rule of an app holds a search and
 * one condition over a window: at least N lines (match), fewer than N
 * (fewer), or none at all (absent). It fires once the condition has held
 * for its confirm minutes and resolves once it has been false for its
 * recover minutes. Each rule keeps a source of kind "logs" on a page, as
 * an issue rule does, which holds its name, where its alerts go and who is
 * paged, so a log alert is an on-call alert like any other. The alert's
 * dedup key is the rule's id: one rule has one open alert.
 *
 * A line counts in the window it arrived in (`observed`, when ClickHouse
 * wrote it), as issue volume counts events by when they were received, so
 * lines that arrive late still count and a quiet minute is not a gap in
 * shipping. Lines whose own time is more than a day before the window are
 * left out, which keeps a check to a few days' partitions.
 */

export const MAX_LOG_RULES = 20;
export const WINDOW_MIN = 1;
export const WINDOW_MAX = 1_440;
export const CONFIRM_MAX = 60;
export const RECOVER_MAX = 60;
export const THRESHOLD_MAX = 100_000_000;
/** Rules checked a minute at most; the ones checked longest ago go first. */
export const RULES_PER_MINUTE = 500;
/** Rules one ClickHouse statement counts for at most. */
export const RULES_PER_STATEMENT = 50;
/**
 * And what one statement may carry, in characters of SQL and parameters:
 * far inside ClickHouse's max_query_size (256 KiB) and its URI limit
 * (1 MiB), however long the searches are.
 */
export const STATEMENT_BUDGET = 192 * 1024;
/** Lines an alert carries as samples. */
export const SAMPLE_LINES = 5;
const SAMPLE_BODY_MAX = 300;

/** Heavy failures in a row, in minutes others were counted fine, before a rule is set apart. */
export const HEAVY_STREAK = 3;
/** How long a rule set apart as too heavy waits before it is counted again. */
export const HEAVY_RETRY_MS = 60 * 60_000;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** How far before its window a line's own time may be and still count. */
export const TS_SLACK_MS = DAY_MS;

export const LOG_KIND_NAMES: Record<LogAlertKind, string> = {
  match: "At least",
  fewer: "Fewer than",
  absent: "No lines",
};

export interface LogRuleInput {
  name: string;
  pageId: string;
  /** The search, as src/lib/log-query.ts reads it. */
  query: string;
  kind: LogAlertKind;
  /** Lines in the window; ignored for absent. */
  threshold: number;
  windowMinutes: number;
  confirmMinutes: number;
  recoverMinutes: number;
  environments: string[];
  enabled: boolean;
  routing: SourceRouting;
  /** "page", "none" or a policy's id; used on plans with escalation. */
  paging: string;
}

export interface LogRuleView {
  rule: LogAlertRule;
  source: AlertSource;
  /** A status page, or its project's on-call page (src/lib/on-call-place.ts). */
  page: OnCallPlace;
}

/** A rule with what checking it needs: its app and its team. */
interface LiveRule extends LogRuleView {
  appNum: number;
  appName: string;
  teamId: string;
}

export function logRuleEnvironments(
  rule: Pick<LogAlertRule, "environments">,
): string[] {
  if (!rule.environments) return [];
  try {
    const v = JSON.parse(rule.environments) as unknown;
    return Array.isArray(v)
      ? v.filter((x): x is string => typeof x === "string")
      : [];
  } catch {
    return [];
  }
}

function whole(n: number, min: number, max: number): boolean {
  return Number.isInteger(n) && n >= min && n <= max;
}

/** The input cleaned, or why it cannot be a rule. */
export function cleanLogRule(
  input: LogRuleInput,
): LogRuleInput | { error: string } {
  const name = input.name.trim();
  if (name === "") return { error: "Give the rule a name." };
  if (name.length > SOURCE_NAME_MAX)
    return { error: `Keep the name to ${SOURCE_NAME_MAX} characters.` };
  const query = input.query.trim();
  const parsed = parseLogQuery(query);
  if (!parsed.ok) return { error: parsed.error };
  if (!(LOG_ALERT_KINDS as readonly string[]).includes(input.kind))
    return { error: "Pick what the rule watches for." };
  const threshold = input.kind === "absent" ? 1 : input.threshold;
  if (!whole(threshold, 1, THRESHOLD_MAX))
    return {
      error: `Lines: a whole number from 1 to ${THRESHOLD_MAX.toLocaleString("en")}.`,
    };
  if (!whole(input.windowMinutes, WINDOW_MIN, WINDOW_MAX))
    return {
      error: `The window is ${WINDOW_MIN} to ${WINDOW_MAX.toLocaleString("en")} minutes.`,
    };
  if (!whole(input.confirmMinutes, 0, CONFIRM_MAX))
    return { error: `Holding is 0 to ${CONFIRM_MAX} minutes.` };
  if (!whole(input.recoverMinutes, 0, RECOVER_MAX))
    return { error: `Resolving is 0 to ${RECOVER_MAX} minutes.` };
  const environments = [
    ...new Set(input.environments.map((e) => e.trim()).filter((e) => e)),
  ];
  if (environments.length > ENVIRONMENTS_MAX)
    return { error: `Name up to ${ENVIRONMENTS_MAX} environments.` };
  if (environments.some((e) => e.length > ENVIRONMENT_MAX))
    return {
      error: `Keep each environment to ${ENVIRONMENT_MAX} characters.`,
    };
  return { ...input, name, query, threshold, environments };
}

/** The rule's own columns, from cleaned input. */
function ruleColumns(input: LogRuleInput) {
  return {
    query: input.query,
    kind: input.kind,
    threshold: input.threshold,
    windowMinutes: input.windowMinutes,
    confirmMinutes: input.confirmMinutes,
    recoverMinutes: input.recoverMinutes,
    environments:
      input.environments.length > 0 ? JSON.stringify(input.environments) : null,
    enabled: input.enabled,
  };
}

function viewsWhere(db: Db, where: SQL | undefined): LogRuleView[] {
  return db
    .select({
      rule: logAlertRule,
      source: alertSource,
      page: PLACE_COLUMNS,
    })
    .from(logAlertRule)
    .innerJoin(alertSource, eq(alertSource.id, logAlertRule.sourceId))
    .innerJoin(statusPage, eq(statusPage.id, alertSource.pageId))
    .leftJoin(project, eq(project.id, statusPage.projectId))
    .where(where)
    .orderBy(asc(logAlertRule.createdAt), asc(logAlertRule.id))
    .all();
}

/** An app's log alert rules, oldest first. */
export function appLogRules(db: Db, appId: string): LogRuleView[] {
  return viewsWhere(db, eq(logAlertRule.appId, appId));
}

export function appLogRule(
  db: Db,
  appId: string,
  ruleId: string,
): LogRuleView | undefined {
  if (!ruleId) return undefined;
  return viewsWhere(
    db,
    and(eq(logAlertRule.appId, appId), eq(logAlertRule.id, ruleId)),
  )[0];
}

/** The log rule a source belongs to, for the alert page's link back. */
export function logRuleOfSource(
  db: Db,
  sourceId: string,
): { ruleId: string; appId: string } | undefined {
  return db
    .select({ ruleId: logAlertRule.id, appId: logAlertRule.appId })
    .from(logAlertRule)
    .where(eq(logAlertRule.sourceId, sourceId))
    .get();
}

/**
 * Makes a log rule for an app, with its source on the page the input
 * names: a status page, or the app's project's on-call (src/lib/rule-page.ts).
 */
export function createLogRule(
  db: Db,
  a: App,
  given: LogRuleInput,
  now: number,
): { view: LogRuleView } | { error: string } {
  const input = cleanLogRule(given);
  if ("error" in input) return input;
  if (!rulePageAllowed(db, a, input.pageId)) return { error: PICK_A_PAGE };
  if (appLogRules(db, a.id).length >= MAX_LOG_RULES)
    return { error: `An app holds ${MAX_LOG_RULES} log alert rules.` };
  const problem = routingProblem(db, a.teamId, input);
  if (problem) return { error: problem };
  // Last, so a refused rule makes no on-call page.
  const pageId = rulePageId(db, a, input.pageId);
  if (!pageId) return { error: PICK_A_PAGE };
  const page = { id: pageId };
  const sourceId = newId();
  const ruleId = newId();
  db.transaction((tx) => {
    tx.insert(alertSource)
      .values({
        id: sourceId,
        pageId: page.id,
        name: input.name,
        kind: "logs",
        keyHash: `logs:${sourceId}`,
        key: "",
        paging: "none",
        createdAt: now,
      })
      .run();
    writeRouting(tx, sourceId, a.teamId, input);
    tx.insert(logAlertRule)
      .values({
        id: ruleId,
        appId: a.id,
        sourceId,
        ...ruleColumns(input),
        createdAt: now,
        updatedAt: now,
      })
      .run();
  });
  const view = appLogRule(db, a.id, ruleId);
  if (!view) throw new Error("log rule vanished");
  return { view };
}

/**
 * Resolves a rule's open alert, if it has one, as the rule itself or as
 * `by` says. True when one was resolved.
 */
function resolveOpen(
  db: Db,
  view: { rule: LogAlertRule; source: AlertSource },
  by: string,
  now: number,
): boolean {
  const open = openAlert(db, view.source.id, view.rule.id);
  if (!open) return false;
  return applyTo(db, open, "resolve", { by }, now) !== undefined;
}

/**
 * Changes a rule and its source. Its condition starts over: what held or
 * cleared under the old settings says nothing of the new. A rule turned
 * off resolves its alert, which nothing else would.
 */
export function updateLogRule(
  db: Db,
  a: App,
  view: LogRuleView,
  given: LogRuleInput,
  now: number,
): string | null {
  const input = cleanLogRule(given);
  if ("error" in input) return input.error;
  if (!rulePageAllowed(db, a, input.pageId, view.source.pageId))
    return PICK_A_PAGE;
  const problem = routingProblem(db, a.teamId, input);
  if (problem) return problem;
  const pageId = rulePageId(db, a, input.pageId);
  if (!pageId) return PICK_A_PAGE;
  const page = { id: pageId };
  const columns = ruleColumns(input);
  const was = view.rule;
  // Other lines have not been seen yet: a new search, kind or set of
  // environments waits for them again. A new N or W, a name or routing
  // watches the same lines, so a rule edited while its app is down still
  // pages.
  const sameLines =
    columns.query === was.query &&
    columns.kind === was.kind &&
    sameSet(input.environments, logRuleEnvironments(was));
  db.transaction((tx) => {
    tx.update(alertSource)
      .set({ name: input.name, pageId: page.id })
      .where(eq(alertSource.id, view.source.id))
      .run();
    writeRouting(tx, view.source.id, a.teamId, input);
    tx.update(logAlertRule)
      .set({
        ...columns,
        ...(sameLines ? {} : { armedAt: null }),
        holdingSince: null,
        clearSince: null,
        // Edited, it is counted again, from a window back.
        lastError: null,
        retryAt: null,
        lastWindowEnd: null,
        ...(input.enabled ? {} : { firing: false }),
        updatedAt: now,
      })
      .where(eq(logAlertRule.id, view.rule.id))
      .run();
  });
  if (!input.enabled) resolveOpen(db, view, "The rule was turned off", now);
  return null;
}

/**
 * Removes a rule. Its open alerts are resolved first, while the source
 * can still be read for the message.
 */
export function removeLogRule(db: Db, view: LogRuleView, now: number): number {
  const open = db
    .select()
    .from(alertTable)
    .where(
      and(eq(alertTable.scope, view.source.id), isNull(alertTable.resolvedAt)),
    )
    .all();
  for (const a of open)
    applyTo(db, a, "resolve", { by: "The rule was removed" }, now);
  // The rule goes with its source.
  db.delete(alertSource).where(eq(alertSource.id, view.source.id)).run();
  return open.length;
}

/** Removes every log rule of an app, before the app itself goes. */
export function removeAppLogRules(db: Db, appId: string, now: number): void {
  for (const view of appLogRules(db, appId)) removeLogRule(db, view, now);
}

/** A new rule's values: a search for errors, ten in five minutes. */
export function defaultLogRuleInput(pageId: string, query = ""): LogRuleInput {
  return {
    name: "",
    pageId,
    query,
    kind: "match",
    threshold: 10,
    windowMinutes: 5,
    confirmMinutes: 0,
    recoverMinutes: 5,
    environments: [],
    enabled: true,
    routing: {
      ownRouting: false,
      repeatMinutes: 0,
      groupMinutes: 0,
      destinationIds: [],
      memberIds: [],
    },
    paging: "none",
  };
}

// ---------------------------------------------------------------------------
// Words.

function lines(n: number): string {
  return `${n.toLocaleString("en")} ${n === 1 ? "line" : "lines"}`;
}

/** "At least 10 lines in 5 minutes", "No lines in an hour". */
export function conditionText(
  rule: Pick<LogAlertRule, "kind" | "threshold" | "windowMinutes">,
): string {
  const within = `in ${minutesText(rule.windowMinutes)}`;
  if (rule.kind === "absent") return `No lines ${within}`;
  return `${LOG_KIND_NAMES[rule.kind]} ${lines(rule.threshold)} ${within}`;
}

/** One line for a rule in a list. */
export function logRuleSummary(rule: LogAlertRule): string {
  const parts = [conditionText(rule)];
  parts.push(rule.query === "" ? "every line" : rule.query);
  const envs = logRuleEnvironments(rule);
  if (envs.length > 0) parts.push(envs.join(", "));
  if (rule.confirmMinutes > 0)
    parts.push(`fires after ${minutesText(rule.confirmMinutes)}`);
  return parts.join("; ");
}

/** The Logs area at a rule's search, its app, its environment and a range that covers its window. */
export function logSearchUrl(
  appId: string,
  rule: Pick<LogAlertRule, "query" | "windowMinutes" | "environments">,
): string {
  const q = new URLSearchParams();
  if (rule.query) q.set("q", rule.query);
  q.set("apps", appId);
  const envs = logRuleEnvironments(rule);
  if (envs.length === 1) q.set("env", envs[0]);
  q.set("range", rule.windowMinutes <= 60 ? "1h" : "24h");
  return `${env.appUrl.replace(/\/$/, "")}/app/logs?${q}`;
}

// ---------------------------------------------------------------------------
// The state machine.

export interface RuleState {
  holdingSince: number | null;
  clearSince: number | null;
  firing: boolean;
}

/** Whether two lists hold the same values, in any order. */
function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const x = new Set(a);
  const y = new Set(b);
  return x.size === y.size && [...x].every((v) => y.has(v));
}

/**
 * Whether a fewer or absent rule is still waiting for its first lines:
 * not armed, and not firing either (one edited while firing goes on).
 */
export function waitingForLines(
  rule: Pick<LogAlertRule, "kind" | "armedAt" | "firing">,
): boolean {
  return !isArmed(rule) && !rule.firing;
}

/**
 * Whether a rule may fire yet. A match rule always may. A fewer or absent
 * rule waits until a count has found its condition false once (armedAt):
 * made before its app sends anything, it would otherwise fire at once on
 * lines that were never there.
 */
export function isArmed(rule: Pick<LogAlertRule, "kind" | "armedAt">): boolean {
  return rule.kind === "match" || rule.armedAt !== null;
}

/** Whether a rule's condition holds for a count of lines. */
export function conditionHolds(
  rule: Pick<LogAlertRule, "kind" | "threshold">,
  count: number,
): boolean {
  if (rule.kind === "match") return count >= rule.threshold;
  if (rule.kind === "fewer") return count < rule.threshold;
  return count === 0;
}

/**
 * One check of a rule: its next state, and whether it fires or resolves
 * now. The condition must hold for the confirm minutes before it fires,
 * and be false for the recover minutes before it resolves; 0 is at once.
 * A firing rule whose condition still holds stays quiet while its alert
 * is open; one whose alert someone resolved is re-armed first (rearmed).
 */
export function stepRule(
  state: RuleState,
  rule: Pick<
    LogAlertRule,
    "kind" | "threshold" | "confirmMinutes" | "recoverMinutes"
  >,
  count: number,
  now: number,
): RuleState & { fire: boolean; resolve: boolean } {
  if (conditionHolds(rule, count)) {
    const holdingSince = state.holdingSince ?? now;
    const fire =
      !state.firing && now - holdingSince >= rule.confirmMinutes * MINUTE_MS;
    return {
      holdingSince,
      clearSince: null,
      firing: state.firing || fire,
      fire,
      resolve: false,
    };
  }
  if (!state.firing)
    return {
      holdingSince: null,
      clearSince: null,
      firing: false,
      fire: false,
      resolve: false,
    };
  const clearSince = state.clearSince ?? now;
  const resolve = now - clearSince >= rule.recoverMinutes * MINUTE_MS;
  return {
    holdingSince: null,
    clearSince: resolve ? null : clearSince,
    firing: !resolve,
    fire: false,
    resolve,
  };
}

/**
 * The state of a firing rule whose alert someone resolved while the
 * condition still held: not firing, and holding as if from a window after
 * the resolve less its confirm minutes, so it fires again once the
 * condition has held for its window (or its confirm minutes, if longer)
 * since then. An absent heartbeat pages again a window after someone
 * resolved it while the service is still down.
 */
export function rearmed(
  rule: Pick<LogAlertRule, "windowMinutes" | "confirmMinutes">,
  resolvedAt: number,
): RuleState {
  return {
    holdingSince:
      resolvedAt +
      Math.max(0, rule.windowMinutes - rule.confirmMinutes) * MINUTE_MS,
    clearSince: null,
    firing: false,
  };
}

// ---------------------------------------------------------------------------
// Counting in ClickHouse.

/** What a count needs of a rule. */
export interface CountedRule {
  appNum: number;
  query: LogQuery;
  environments: string[];
  windowMinutes: number;
  /** Where the previous count's window ended, if the rule was counted. */
  prevEnd?: number | null;
}

/**
 * Where a rule's window starts for a count at `now`: a window back, or,
 * when the previous count's window ended later than that and within the
 * last two windows, where it ended. Checks run 60 to 65 seconds apart, so
 * a one-minute window would otherwise leave a few seconds between two
 * counts that no count sees; this way consecutive windows tile. A longer
 * silence (a rule just turned on, ClickHouse away) starts afresh.
 */
export function windowStart(
  rule: Pick<CountedRule, "windowMinutes" | "prevEnd">,
  now: number,
): number {
  const width = rule.windowMinutes * MINUTE_MS;
  const start = now - width;
  const prev = rule.prevEnd;
  if (prev == null || prev >= now || prev < now - 2 * width) return start;
  return Math.min(start, prev);
}

/**
 * One statement counting the lines of many rules: each rule's search,
 * with its own parameter prefix, inside a countIf over its app and its
 * window, the whole read over the widest window. Row 0 holds n0, n1 and
 * on, one per rule.
 */
export function countSql(
  rules: readonly CountedRule[],
  now: number,
): { sql: string; params: ChParams } {
  const since = Math.min(...rules.map((r) => windowStart(r, now)));
  const params: ChParams = {
    apps: [...new Set(rules.map((r) => r.appNum))],
    since,
    to: now,
    tsFrom: since - TS_SLACK_MS,
  };
  const columns = rules.map((r, i) => {
    const w = logWhere(r.query, `r${i}q`);
    Object.assign(params, w.params);
    params[`r${i}a`] = r.appNum;
    params[`r${i}s`] = windowStart(r, now);
    const parts = [
      `app_num = {r${i}a:UInt32}`,
      `observed >= fromUnixTimestamp64Milli({r${i}s:Int64})`,
    ];
    if (r.environments.length > 0) {
      parts.push(`environment IN {r${i}e:Array(String)}`);
      params[`r${i}e`] = r.environments;
    }
    if (w.sql !== "1") parts.push(`(${w.sql})`);
    return `countIf(${parts.join(" AND ")}) AS n${i}`;
  });
  return {
    sql: `SELECT ${columns.join(",\n  ")}
FROM errors.logs
WHERE app_num IN {apps:Array(UInt32)}
  AND ts >= fromUnixTimestamp64Milli({tsFrom:Int64})
  AND observed >= fromUnixTimestamp64Milli({since:Int64})
  AND observed < fromUnixTimestamp64Milli({to:Int64})`,
    params,
  };
}

/** Roughly what a rule adds to a statement, in characters. */
function weight(r: CountedRule): number {
  const w = logWhere(r.query, "r00q");
  return (
    w.sql.length +
    200 +
    Object.values(w.params).reduce<number>(
      (n, v) => n + String(v).length * 3 + 12,
      0,
    ) +
    r.environments.reduce((n, e) => n + e.length * 3 + 4, 0)
  );
}

/** Rules in statements of at most RULES_PER_STATEMENT and STATEMENT_BUDGET. */
export function statements<T extends CountedRule>(rules: readonly T[]): T[][] {
  const out: T[][] = [];
  let batch: T[] = [];
  let used = 0;
  for (const r of rules) {
    const w = weight(r);
    if (
      batch.length > 0 &&
      (batch.length >= RULES_PER_STATEMENT || used + w > STATEMENT_BUDGET)
    ) {
      out.push(batch);
      batch = [];
      used = 0;
    }
    batch.push(r);
    used += w;
  }
  if (batch.length > 0) out.push(batch);
  return out;
}

/** Lines one app has that match a search in a window ending now, for the rule form. */
export async function countLines(
  ch: ChClient,
  rule: CountedRule,
  now: number,
): Promise<number> {
  const { sql, params } = countSql([rule], now);
  const rows = await ch.query<Record<string, string | number>>(sql, params);
  return Number(rows[0]?.n0 ?? 0);
}

/**
 * Whether ClickHouse refused a statement for what it says (HTTP 400: a
 * regular expression RE2 cannot compile, a syntax error), not for its own
 * trouble (a timeout, memory) or for being out of reach.
 */
export function refusedQuery(err: unknown): err is ClickHouseError {
  return err instanceof ClickHouseError && err.status === 400;
}

/**
 * Why a rule too heavy to count in time is set apart. It waits an hour
 * (HEAVY_RETRY_MS) and is counted again; the text says so.
 */
export const TOO_HEAVY =
  "Too slow to count: tried again after an hour. Narrow the search or shorten the window.";

/** What ClickHouse said when it refused a search, short. */
export function refusalText(err: ClickHouseError): string {
  const said = err.message.replace(/^ClickHouse answered \d+: /, "");
  const exception = /DB::Exception: ([\s\S]*)/.exec(said)?.[1] ?? said;
  return exception
    .replace(/^OptimizedRegularExpression: /, "")
    .split(/\. Look at |\n| \(version /)[0]
    .replace(/[.\s]+$/, "")
    .slice(0, 200);
}

/**
 * Why ClickHouse will not run a search, as a sentence for the form or the
 * API; null when it runs, does not read, or ClickHouse cannot be asked (the
 * rule is saved, and a search refused later is set apart when counted).
 * Two probes: the search over no lines, which ClickHouse parses and types,
 * and each regular expression on its own, which it compiles.
 */
export async function searchRefusal(
  ch: ChClient | null,
  search: string,
): Promise<string | null> {
  if (!ch) return null;
  const parsed = parseLogQuery(search.trim());
  if (!parsed.ok) return null;
  const w = logWhere(parsed.query, "pq");
  const regexes = parsed.query.clauses
    .flat()
    .flatMap((t) =>
      t.kind === "regex" || t.kind === "fieldRegex" ? [t.value] : [],
    );
  try {
    await ch.query(
      `SELECT count() AS n FROM errors.logs
       WHERE app_num = {pnone:UInt32} AND (${w.sql})`,
      { ...w.params, pnone: 0 },
    );
    if (regexes.length > 0)
      await ch.query(
        `SELECT ${regexes.map((_, i) => `match('', {px${i}:String}) AS m${i}`).join(", ")}`,
        Object.fromEntries(regexes.map((r, i) => [`px${i}`, r])),
      );
    return null;
  } catch (err) {
    if (refusedQuery(err))
      return `Logs cannot run this search: ${refusalText(err)}.`;
    console.error("[log-alerts] search not checked", err);
    return null;
  }
}

export interface SampleLine {
  at: number;
  severity: number;
  level: string;
  service: string;
  environment: string;
  body: string;
}

/** Up to SAMPLE_LINES of a rule's newest lines in its window. */
export async function sampleLines(
  ch: ChClient,
  rule: CountedRule,
  now: number,
): Promise<SampleLine[]> {
  const since = windowStart(rule, now);
  const w = logWhere(rule.query, "sq");
  const params: ChParams = {
    ...w.params,
    a: rule.appNum,
    since,
    to: now,
    tsFrom: since - TS_SLACK_MS,
    n: SAMPLE_LINES,
    cut: SAMPLE_BODY_MAX,
  };
  const envs =
    rule.environments.length > 0 ? "AND environment IN {e:Array(String)}" : "";
  if (envs) params.e = rule.environments;
  const rows = await ch.query<{
    at: string;
    sev: number;
    st: string;
    service: string;
    environment: string;
    body: string;
  }>(
    `SELECT toUnixTimestamp64Milli(ts) AS at, severity_number AS sev,
       severity_text AS st, service, environment,
       substringUTF8(body, 1, {cut:UInt32}) AS body
     FROM errors.logs
     WHERE app_num = {a:UInt32}
       AND ts >= fromUnixTimestamp64Milli({tsFrom:Int64})
       AND observed >= fromUnixTimestamp64Milli({since:Int64})
       AND observed < fromUnixTimestamp64Milli({to:Int64})
       ${envs}
       AND (${w.sql})
     ORDER BY observed DESC, ts DESC
     LIMIT {n:UInt32}`,
    params,
  );
  return rows.map((r) => ({
    at: Number(r.at),
    severity: Number(r.sev),
    level: r.st || rangeOfSeverity(Number(r.sev)).like,
    service: r.service,
    environment: r.environment,
    body: r.body,
  }));
}

function stamp(ts: number): string {
  return `${new Date(ts).toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

/** A sample as the alert's details show it: time, level, service and body. */
export function sampleText(s: SampleLine): string {
  const level = s.level.toUpperCase();
  const service = s.service ? ` ${s.service}` : "";
  return `${stamp(s.at)} ${level}${service}: ${s.body}`;
}

// ---------------------------------------------------------------------------
// Checking once a minute.

/**
 * The enabled rules of every team, none while on-call is off.
 * A rule set apart as too heavy comes back once its retry time has passed.
 */
function liveRules(db: Db, now: number, ids?: string[]): LiveRule[] {
  if (ids && ids.length === 0) return [];
  const seen = new Map<string, boolean>();
  const open = (teamId: string) => {
    let ok = seen.get(teamId);
    if (ok === undefined) {
      ok = onCallOn();
      seen.set(teamId, ok);
    }
    return ok;
  };
  return db
    .select({
      rule: logAlertRule,
      source: alertSource,
      page: PLACE_COLUMNS,
      pageTeam: statusPage.userId,
      appNum: app.num,
      appName: app.name,
      teamId: app.teamId,
    })
    .from(logAlertRule)
    .innerJoin(alertSource, eq(alertSource.id, logAlertRule.sourceId))
    .innerJoin(statusPage, eq(statusPage.id, alertSource.pageId))
    .leftJoin(project, eq(project.id, statusPage.projectId))
    .innerJoin(app, eq(app.id, logAlertRule.appId))
    .where(
      and(
        eq(logAlertRule.enabled, true),
        // A search ClickHouse refused waits for the rule to be edited; one
        // too heavy to count waits until its retry time.
        or(
          isNull(logAlertRule.lastError),
          and(isNotNull(logAlertRule.retryAt), lte(logAlertRule.retryAt, now)),
        ),
        ids ? inArray(logAlertRule.id, ids) : undefined,
      ),
    )
    .all()
    .filter((r) => r.pageTeam === r.teamId && open(r.teamId))
    .map((r) => ({
      rule: r.rule,
      source: r.source,
      page: r.page,
      appNum: r.appNum,
      appName: r.appName,
      teamId: r.teamId,
    }));
}

/** A live rule with its search read. */
interface Due extends CountedRule {
  live: LiveRule;
}

/**
 * The rules due this minute: at most RULES_PER_MINUTE, those checked
 * longest ago (or never) first, in order of their windows so a statement
 * reads about as far back as its rules need. A rule whose search no
 * longer reads is left as it is.
 */
export function dueRules(db: Db, now: number = Date.now()): Due[] {
  return liveRules(db, now)
    .sort(
      (x, y) =>
        (x.rule.lastCheckedAt ?? -1) - (y.rule.lastCheckedAt ?? -1) ||
        x.rule.createdAt - y.rule.createdAt,
    )
    .flatMap((live): Due[] => {
      const parsed = parseLogQuery(live.rule.query);
      if (!parsed.ok) return [];
      return [
        {
          live,
          appNum: live.appNum,
          query: parsed.query,
          environments: logRuleEnvironments(live.rule),
          windowMinutes: live.rule.windowMinutes,
          prevEnd: live.rule.lastWindowEnd,
        },
      ];
    })
    .slice(0, RULES_PER_MINUTE)
    .sort((x, y) => x.windowMinutes - y.windowMinutes || x.appNum - y.appNum);
}

/** Opens a rule's alert: what it counted, up to five lines, and the search. */
function fire(
  db: Db,
  row: LiveRule,
  count: number,
  samples: SampleLine[],
  now: number,
): void {
  const rule = row.rule;
  const within = minutesText(rule.windowMinutes);
  const summary =
    rule.kind === "absent"
      ? `${row.source.name}: no lines in ${within}`
      : rule.kind === "fewer"
        ? `${row.source.name}: ${lines(count)} in ${within}, fewer than ${rule.threshold.toLocaleString("en")}`
        : `${row.source.name}: ${lines(count)} in ${within}`;
  const fields: Record<string, string> = {
    app: row.appName,
    search: rule.query === "" ? "(every line)" : rule.query,
    condition: conditionText(rule),
    lines: String(count),
  };
  const envs = logRuleEnvironments(rule);
  if (envs.length > 0) fields.environments = envs.join(", ");
  samples.forEach((s, i) => {
    fields[`line ${i + 1}`] = sampleText(s);
  });
  applyTrigger(
    db,
    {
      source: row.source,
      page: { id: row.page.id, name: placeName(row.page), userId: row.teamId },
    },
    {
      dedupKey: rule.id,
      summary,
      severity: "error",
      affected: row.appName,
      details: {
        description: `${conditionText(rule)} matched the search.`,
        details: fields,
        links: [
          { href: logSearchUrl(rule.appId, rule), text: "Open the search" },
        ],
      },
      via: "log",
    },
    now,
  );
}

export interface CheckResult {
  checked: number;
  fired: number;
  resolved: number;
  /** Statements that failed; their rules were counted one at a time, or wait. */
  failed: number;
  /**
   * Rules set apart: ClickHouse refused the search on its own (until the
   * rule is edited), or it was too heavy to count three minutes in a row
   * (tried again after an hour).
   */
  refused: number;
}

/**
 * Heavy failures in a row by rule, counted only in minutes other rules
 * were counted fine (ClickHouse slow all round is not a heavy search).
 * Kept in memory: a restart starts the count again. The rule's updatedAt
 * goes with it, so an edited rule starts afresh.
 */
const heavyStreaks = new Map<string, { n: number; updatedAt: number }>();

/** Forgets every heavy streak (for tests). */
export function forgetHeavyStreaks(): void {
  heavyStreaks.clear();
}

/** Keeps a rule's error and, for a heavy one, when it is tried again. */
function setApart(
  db: Db,
  was: LogAlertRule,
  error: string,
  retryAt: number | null,
  now: number,
): void {
  db.update(logAlertRule)
    .set({ lastError: error, retryAt, lastCheckedAt: now })
    .where(
      and(
        eq(logAlertRule.id, was.id),
        eq(logAlertRule.updatedAt, was.updatedAt),
      ),
    )
    .run();
}

/**
 * Counts a statement's rules, null for each that could not be counted
 * this minute. When the statement fails, its rules are counted one at a
 * time, so one rule's search never silences the rest: a rule ClickHouse
 * refuses on its own gets its error kept and waits until it is edited.
 * A rule that hit ClickHouse's time or memory limits alone is returned in
 * `heavy`, for the minute to weigh (see weighHeavy); ClickHouse out of
 * reach, or in trouble of its own, leaves the rest waiting with their
 * state kept; `stop` then ends the minute when it is out of reach.
 */
async function countBatch(
  ch: ChClient,
  db: Db,
  batch: Due[],
  now: number,
  windowEnd: number,
  result: CheckResult,
): Promise<{ counts: (number | null)[]; stop: boolean; heavy: Due[] }> {
  try {
    const { sql, params } = countSql(batch, windowEnd);
    const rows = await ch.query<Record<string, string | number>>(sql, params);
    return {
      counts: batch.map((_, i) => Number(rows[0]?.[`n${i}`] ?? 0)),
      stop: false,
      heavy: [],
    };
  } catch (err) {
    result.failed++;
    if (!(err instanceof ClickHouseError)) {
      console.error("[log-alerts] ClickHouse out of reach", err);
      return { counts: batch.map(() => null), stop: true, heavy: [] };
    }
    console.error("[log-alerts] rules not counted together", err);
  }
  const counts: (number | null)[] = batch.map(() => null);
  const heavy: Due[] = [];
  for (const [i, due] of batch.entries()) {
    try {
      counts[i] = await countLines(ch, due, windowEnd);
    } catch (err) {
      // Out of reach: the minute ends, every rule keeps its state.
      if (!(err instanceof ClickHouseError)) {
        console.error("[log-alerts] ClickHouse out of reach", err);
        return { counts, stop: true, heavy };
      }
      if (isTooBroad(err)) {
        // After a slowdown every search can hit a limit: weighed at the
        // end of the minute, against the rules that were counted fine.
        console.error("[log-alerts] rule too heavy to count", err);
        heavy.push(due);
      } else if (refusedQuery(err)) {
        setApart(db, due.live.rule, refusalText(err), null, now);
        result.refused++;
      } else {
        // ClickHouse's own trouble skips only this rule this minute.
        console.error("[log-alerts] rule not counted", err);
      }
    }
  }
  return { counts, stop: false, heavy };
}

/**
 * Weighs the minute's heavy failures. A rule that hit the limits three
 * minutes in a row, each time while other rules were counted fine, is set
 * apart for an hour; any rule counted fine starts its count again. In a
 * minute nothing was counted fine, the count stands as it was.
 */
function weighHeavy(
  db: Db,
  heavy: Due[],
  fine: number,
  now: number,
  result: CheckResult,
): void {
  if (fine === 0) return;
  for (const due of heavy) {
    const was = due.live.rule;
    const kept = heavyStreaks.get(was.id);
    const n = (kept && kept.updatedAt === was.updatedAt ? kept.n : 0) + 1;
    if (n < HEAVY_STREAK) {
      heavyStreaks.set(was.id, { n, updatedAt: was.updatedAt });
      continue;
    }
    heavyStreaks.delete(was.id);
    setApart(db, was, TOO_HEAVY, now + HEAVY_RETRY_MS, now);
    result.refused++;
  }
}

/**
 * A rule's state as the check takes it: a firing rule whose alert is no
 * longer open, because someone resolved it, re-armed (see rearmed).
 */
function stateOf(db: Db, row: LiveRule): RuleState {
  const r = row.rule;
  if (!r.firing || openAlert(db, row.source.id, r.id)) return r;
  const last = latestAlert(db, row.source.id, r.id);
  return rearmed(r, last?.resolvedAt ?? r.lastFiredAt ?? r.updatedAt);
}

/**
 * The minute's check: every due rule counted, RULES_PER_STATEMENT a
 * statement, each rule's state moved on, alerts opened and resolved. A
 * rule changed, turned off or removed while ClickHouse answered is left
 * for the next minute. `now` is this box's clock, for what is written;
 * the windows end at `windowEnd`, ClickHouse's clock (else `now`), which
 * `observed` is set by.
 */
export async function checkLogRules(
  ch: ChClient,
  db: Db,
  now: number,
  windowEnd: number = now,
): Promise<CheckResult> {
  const result: CheckResult = {
    checked: 0,
    fired: 0,
    resolved: 0,
    failed: 0,
    refused: 0,
  };
  const heavy: Due[] = [];
  let fine = 0;
  for (const batch of statements(dueRules(db, now))) {
    const counted = await countBatch(ch, db, batch, now, windowEnd, result);
    const { counts, stop } = counted;
    heavy.push(...counted.heavy);
    const fresh = new Map(
      liveRules(
        db,
        now,
        batch.map((d) => d.live.rule.id),
      ).map((r) => [r.rule.id, r]),
    );
    for (const [i, due] of batch.entries()) {
      const count = counts[i];
      if (count === null) continue;
      fine++;
      const was = due.live.rule;
      heavyStreaks.delete(was.id);
      const row = fresh.get(was.id);
      if (!row || row.rule.updatedAt !== was.updatedAt) continue;
      const holds = conditionHolds(row.rule, count);
      // Not armed and still holding: it waits, and nothing moves. One
      // already firing (its condition edited since) goes on as it was.
      const waiting = waitingForLines(row.rule) && holds;
      const next = waiting
        ? {
            holdingSince: null,
            clearSince: null,
            firing: false,
            fire: false,
            resolve: false,
          }
        : stepRule(stateOf(db, row), row.rule, count, now);
      if (next.fire) {
        let samples: SampleLine[] = [];
        if (row.rule.kind !== "absent" && count > 0)
          try {
            samples = await sampleLines(ch, due, windowEnd);
          } catch (err) {
            console.error("[log-alerts] sample lines not read", err);
          }
        // Changed or turned off while the samples were read: next minute.
        const still = db
          .select({ at: logAlertRule.updatedAt, on: logAlertRule.enabled })
          .from(logAlertRule)
          .where(eq(logAlertRule.id, was.id))
          .get();
        if (!still || still.at !== was.updatedAt || !still.on) continue;
        try {
          fire(db, row, count, samples, now);
          result.fired++;
        } catch (err) {
          // Not fired: the next minute tries again.
          console.error("[log-alerts] alert not opened", err);
          next.fire = false;
          next.firing = false;
        }
      }
      if (next.resolve)
        try {
          if (resolveOpen(db, row, `${row.source.name} (log alert rule)`, now))
            result.resolved++;
        } catch (err) {
          // Not resolved: still firing, so the next minute tries again.
          console.error("[log-alerts] alert not resolved", err);
          next.firing = true;
          next.clearSince = row.rule.clearSince ?? now;
        }
      db.update(logAlertRule)
        .set({
          holdingSince: next.holdingSince,
          clearSince: next.clearSince,
          firing: next.firing,
          lastCheckedAt: now,
          lastWindowEnd: windowEnd,
          lastCount: count,
          ...(row.rule.armedAt === null && !holds ? { armedAt: now } : {}),
          ...(next.fire ? { lastFiredAt: now } : {}),
          // Counted again after waiting as too heavy: back to normal.
          ...(row.rule.lastError ? { lastError: null, retryAt: null } : {}),
        })
        .where(
          and(
            eq(logAlertRule.id, was.id),
            eq(logAlertRule.updatedAt, was.updatedAt),
          ),
        )
        .run();
      result.checked++;
    }
    if (stop) break;
  }
  weighHeavy(db, heavy, fine, now, result);
  return result;
}
