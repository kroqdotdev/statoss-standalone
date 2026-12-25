import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNull,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { Db } from "@/db";
import {
  alert as alertTable,
  alertSource,
  app,
  issue,
  issueAlertFire,
  issueAlertRule,
  issueHash,
  project,
  statusPage,
  ISSUE_PRIORITIES,
  ISSUE_THROTTLES,
  type AlertSeverity,
  type AlertSource,
  type App,
  type Issue,
  type IssueAlertRule,
  type IssuePriority,
  type IssueThrottle,
} from "@/db/schema";
import type { Actor } from "./alert-records";
import type { ChClient, ChParams } from "./clickhouse";
import { env } from "./env";
import {
  applyGroups,
  finishPull,
  pullWindow,
  readGroups,
  type ApplyResult,
  type GroupRow,
  type Touched,
} from "./errors-sync";
import { setSourcePaging, teamPolicy } from "./escalation";
import { newId } from "./ids";
import { applyTo, applyTrigger } from "./intake";
import { projectOnCallPage } from "./on-call-page";
import { placeName, type OnCallPlace } from "./on-call-place";
import { PROJECT_ON_CALL, rulePageAllowed, rulePageId } from "./rule-page";
import {
  applyReleases,
  readReleases,
  resolveForReleases,
  type FreshRelease,
  type ReleaseRow,
} from "./releases";
import { throttled } from "./issue-throttle";
import { shortId, statKey } from "./issues";
import {
  GROUP_CHOICES,
  onCallOn,
  REPEAT_CHOICES,
  setSourceRouting,
  SOURCE_NAME_MAX,
  type SourceRouting,
} from "./on-call";
import {
  BUILTIN_LEVELS,
  alertSeverityOf,
  cachedLookup,
  levelOf,
} from "./app-schema";
import { applyRulesOrLater, noteSeen } from "./schema-sync";

/**
 * Issue alerts (step 12). A rule says when an app's issues alert: a new
 * issue, a regression, an escalation, or so many events in so many
 * minutes, if the issue and its events match. Each rule keeps a source of
 * kind "issues" on a page, which holds its name, where its alerts go and
 * who is paged, so an issue alert is an on-call alert like any other: it
 * pages, repeats, groups and shows in Slack with the same buttons. The
 * alert's dedup key is the issue's id, so one issue has one open alert per
 * rule, and resolving either resolves the other.
 */

export { throttled } from "./issue-throttle";

export const MAX_RULES = 20;
export const EVENT_MINUTES = [1, 5, 15, 60, 1440] as const;
export const EVENT_COUNT_MAX = 1_000_000;
/** Sentry's levels, lowest first. */
export const LEVELS = ["debug", "info", "warning", "error", "fatal"] as const;
export const ENVIRONMENTS_MAX = 10;
export const ENVIRONMENT_MAX = 64;
export const TAGS_MAX = 5;
export const TAG_KEY_MAX = 64;
export const TAG_VALUE_MAX = 200;
export const RELEASE_MAX = 200;
export const CATEGORIES_MAX = 20;
export const CATEGORY_MAX = 64;
/** An escalation: this many times the issue's hourly average over the week before. */
export const ESCALATION_FACTOR = 10;
/** And at least this many events in the hour. */
export const ESCALATION_FLOOR = 50;
export const DEFAULT_RULE_NAME = "New and regressed issues";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;

export type IssueTrigger = "new" | "regressed" | "escalating" | "volume";

export const TRIGGER_NAMES: Record<IssueTrigger, string> = {
  new: "New issue",
  regressed: "Regressed",
  escalating: "Escalating",
  volume: "Events",
};

export interface RuleInput {
  name: string;
  pageId: string;
  onNew: boolean;
  onRegressed: boolean;
  onEscalating: boolean;
  /** 0 is off. */
  eventCount: number;
  eventMinutes: number;
  minPriority: IssuePriority;
  minLevel: string | null;
  environments: string[];
  release: string | null;
  tags: Array<[string, string]>;
  /** Category keys the issue's category must read as one of; none for any. */
  categories: string[];
  throttle: IssueThrottle;
  enabled: boolean;
  routing: SourceRouting;
  /** "page", "none" or a policy's id; used on plans with escalation. */
  paging: string;
}

export interface RuleView {
  rule: IssueAlertRule;
  source: AlertSource;
  /** A status page, or its project's on-call page (src/lib/on-call-place.ts). */
  page: OnCallPlace;
}

/** A rule with what firing it needs: its app and its team. */
interface RuleRow extends RuleView {
  appNum: number;
  appSlug: string;
  appName: string;
  teamId: string;
}

function strings(json: string | null): unknown[] {
  if (!json) return [];
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

export function ruleEnvironments(rule: IssueAlertRule): string[] {
  return strings(rule.environments).filter(
    (v): v is string => typeof v === "string",
  );
}

export function ruleTags(rule: IssueAlertRule): Array<[string, string]> {
  return strings(rule.tags).filter(
    (v): v is [string, string] =>
      Array.isArray(v) &&
      v.length === 2 &&
      typeof v[0] === "string" &&
      typeof v[1] === "string",
  );
}

export function ruleCategories(rule: IssueAlertRule): string[] {
  return strings(rule.categories).filter(
    (v): v is string => typeof v === "string",
  );
}

/**
 * Whether a rule looks at the events themselves, not only at the issue.
 * The level and the categories are the issue's, read through the app's
 * schema (see fireIfDue).
 */
export function hasEventFilters(rule: IssueAlertRule): boolean {
  return (
    rule.release !== null ||
    ruleEnvironments(rule).length > 0 ||
    ruleTags(rule).length > 0
  );
}

/** The input cleaned, or why it cannot be a rule. */
export function cleanRule(input: RuleInput): RuleInput | { error: string } {
  const name = input.name.trim();
  if (name === "") return { error: "Give the rule a name." };
  if (name.length > SOURCE_NAME_MAX)
    return { error: `Keep the name to ${SOURCE_NAME_MAX} characters.` };
  const count = Number.isInteger(input.eventCount) ? input.eventCount : -1;
  if (count < 0 || count > EVENT_COUNT_MAX)
    return {
      error: `Events: a whole number up to ${EVENT_COUNT_MAX.toLocaleString("en")}, or 0 for off.`,
    };
  if (!(EVENT_MINUTES as readonly number[]).includes(input.eventMinutes))
    return { error: "Pick how many minutes the events are counted over." };
  if (!input.onNew && !input.onRegressed && !input.onEscalating && count === 0)
    return { error: "Pick at least one thing to alert on." };
  if (!(ISSUE_PRIORITIES as readonly string[]).includes(input.minPriority))
    return { error: "Pick a priority." };
  if (
    input.minLevel !== null &&
    !(LEVELS as readonly string[]).includes(input.minLevel)
  )
    return { error: "Pick a level." };
  const environments = [
    ...new Set(input.environments.map((e) => e.trim()).filter((e) => e)),
  ];
  if (environments.length > ENVIRONMENTS_MAX)
    return { error: `Name up to ${ENVIRONMENTS_MAX} environments.` };
  if (environments.some((e) => e.length > ENVIRONMENT_MAX))
    return {
      error: `Keep each environment to ${ENVIRONMENT_MAX} characters.`,
    };
  const release = input.release?.trim() || null;
  if (release !== null && release.length > RELEASE_MAX)
    return { error: `Keep the release to ${RELEASE_MAX} characters.` };
  if (release === "*") return { error: "A release of * is any release." };
  const tags: Array<[string, string]> = [];
  for (const [k, v] of input.tags) {
    const key = k.trim();
    if (key === "" && v.trim() === "") continue;
    if (key === "") return { error: "Give each tag a name." };
    if (key.length > TAG_KEY_MAX || v.length > TAG_VALUE_MAX)
      return {
        error: `Keep tag names to ${TAG_KEY_MAX} characters and values to ${TAG_VALUE_MAX}.`,
      };
    tags.push([key, v.trim()]);
  }
  if (tags.length > TAGS_MAX) return { error: `Name up to ${TAGS_MAX} tags.` };
  const categories = [
    ...new Set(input.categories.map((c) => c.trim()).filter((c) => c)),
  ];
  if (categories.length > CATEGORIES_MAX)
    return { error: `Name up to ${CATEGORIES_MAX} categories.` };
  if (categories.some((c) => c.length > CATEGORY_MAX))
    return { error: `Keep each category to ${CATEGORY_MAX} characters.` };
  if (!(ISSUE_THROTTLES as readonly string[]).includes(input.throttle))
    return { error: "Pick how often an issue may alert." };
  return {
    ...input,
    name,
    eventCount: count,
    environments,
    release,
    tags,
    categories,
  };
}

/** The rule's own columns, from cleaned input. */
function ruleColumns(input: RuleInput) {
  return {
    onNew: input.onNew,
    onRegressed: input.onRegressed,
    onEscalating: input.onEscalating,
    eventCount: input.eventCount,
    eventMinutes: input.eventMinutes,
    minPriority: input.minPriority,
    minLevel: input.minLevel,
    environments:
      input.environments.length > 0 ? JSON.stringify(input.environments) : null,
    release: input.release,
    tags: input.tags.length > 0 ? JSON.stringify(input.tags) : null,
    categories:
      input.categories.length > 0 ? JSON.stringify(input.categories) : null,
    throttle: input.throttle,
    enabled: input.enabled,
  };
}

/** A rule's page as views read it, with its project for an on-call page. */
export const PLACE_COLUMNS = {
  id: statusPage.id,
  name: statusPage.name,
  internal: statusPage.internal,
  projectId: statusPage.projectId,
  projectName: project.name,
};

function viewsWhere(db: Db, where: SQL | undefined): RuleView[] {
  return db
    .select({
      rule: issueAlertRule,
      source: alertSource,
      page: PLACE_COLUMNS,
    })
    .from(issueAlertRule)
    .innerJoin(alertSource, eq(alertSource.id, issueAlertRule.sourceId))
    .innerJoin(statusPage, eq(statusPage.id, alertSource.pageId))
    .leftJoin(project, eq(project.id, statusPage.projectId))
    .where(where)
    .orderBy(asc(issueAlertRule.createdAt), asc(issueAlertRule.id))
    .all();
}

/** An app's rules, oldest first. */
export function appRules(db: Db, appId: string): RuleView[] {
  return viewsWhere(db, eq(issueAlertRule.appId, appId));
}

export function appRule(
  db: Db,
  appId: string,
  ruleId: string,
): RuleView | undefined {
  return viewsWhere(
    db,
    and(eq(issueAlertRule.appId, appId), eq(issueAlertRule.id, ruleId)),
  )[0];
}

/** The rule a source belongs to, for the alert page's link back. */
export function ruleOfSource(
  db: Db,
  sourceId: string,
): { ruleId: string; appId: string } | undefined {
  return db
    .select({ ruleId: issueAlertRule.id, appId: issueAlertRule.appId })
    .from(issueAlertRule)
    .where(eq(issueAlertRule.sourceId, sourceId))
    .get();
}

/**
 * Why the routing or paging cannot be saved, checked before anything is
 * written, so a bad form changes nothing. Log alert rules check theirs
 * the same way.
 */
export function routingProblem(
  db: Db,
  teamId: string,
  input: Pick<RuleInput, "routing" | "paging">,
): string | null {
  if (
    !(REPEAT_CHOICES as readonly number[]).includes(input.routing.repeatMinutes)
  )
    return "Pick how often an alert repeats.";
  if (
    input.routing.groupMinutes !== undefined &&
    !(GROUP_CHOICES as readonly number[]).includes(input.routing.groupMinutes)
  )
    return "Pick how long alerts are grouped.";
  if (
    onCallOn() &&
    input.paging !== "page" &&
    input.paging !== "none" &&
    !teamPolicy(db, teamId, input.paging)
  )
    return "Pick one of the team's policies.";
  return null;
}

/**
 * Where a rule's alerts go and who they page, onto its source; paging
 * only on plans with escalation, elsewhere left as it was.
 */
export function writeRouting(
  db: Db,
  sourceId: string,
  teamId: string,
  input: Pick<RuleInput, "routing" | "paging">,
): void {
  setSourceRouting(db, { id: sourceId }, teamId, input.routing);
  if (onCallOn()) setSourcePaging(db, { id: sourceId }, teamId, input.paging);
}

/** Said when a rule names a page it cannot be on. */
export const PICK_A_PAGE = "Pick one of the team's pages.";

/**
 * Makes a rule for an app, with its source on the page the input names:
 * a status page, or the app's project's on-call (src/lib/rule-page.ts).
 */
export function createRule(
  db: Db,
  a: App,
  given: RuleInput,
  now: number,
): { view: RuleView } | { error: string } {
  const input = cleanRule(given);
  if ("error" in input) return input;
  if (!rulePageAllowed(db, a, input.pageId)) return { error: PICK_A_PAGE };
  if (appRules(db, a.id).length >= MAX_RULES)
    return { error: `An app holds ${MAX_RULES} rules.` };
  const problem = routingProblem(db, a.teamId, input);
  if (problem) return { error: problem };
  // Last, so a refused rule makes no on-call page.
  const pageId = rulePageId(db, a, input.pageId);
  if (!pageId) return { error: PICK_A_PAGE };
  const page = { id: pageId };
  const sourceId = newId();
  const ruleId = newId();
  db.insert(alertSource)
    .values({
      id: sourceId,
      pageId: page.id,
      name: input.name,
      kind: "issues",
      keyHash: `issues:${sourceId}`,
      key: "",
      paging: "none",
      createdAt: now,
    })
    .run();
  writeRouting(db, sourceId, a.teamId, input);
  db.insert(issueAlertRule)
    .values({
      id: ruleId,
      appId: a.id,
      sourceId,
      ...ruleColumns(input),
      createdAt: now,
    })
    .run();
  db.update(app).set({ rulesSeeded: true }).where(eq(app.id, a.id)).run();
  const view = appRule(db, a.id, ruleId);
  if (!view) throw new Error("rule vanished");
  return { view };
}

/** Changes a rule and its source. */
export function updateRule(
  db: Db,
  a: App,
  view: RuleView,
  given: RuleInput,
): string | null {
  const input = cleanRule(given);
  if ("error" in input) return input.error;
  if (!rulePageAllowed(db, a, input.pageId, view.source.pageId))
    return PICK_A_PAGE;
  const problem = routingProblem(db, a.teamId, input);
  if (problem) return problem;
  const pageId = rulePageId(db, a, input.pageId);
  if (!pageId) return PICK_A_PAGE;
  const page = { id: pageId };
  db.update(alertSource)
    .set({ name: input.name, pageId: page.id })
    .where(eq(alertSource.id, view.source.id))
    .run();
  writeRouting(db, view.source.id, a.teamId, input);
  db.update(issueAlertRule)
    .set(ruleColumns(input))
    .where(eq(issueAlertRule.id, view.rule.id))
    .run();
  return null;
}

/**
 * Removes a rule. Its open alerts are resolved first, while the source can
 * still be read for the message; their issues stay as they are.
 */
export function removeRule(db: Db, view: RuleView, now: number): number {
  const open = db
    .select()
    .from(alertTable)
    .where(
      and(eq(alertTable.scope, view.source.id), isNull(alertTable.resolvedAt)),
    )
    .all();
  for (const a of open)
    applyTo(db, a, "resolve", { by: "The rule was removed" }, now, null, {
      keepIssue: true,
    });
  // The rule and what it fired go with its source.
  db.delete(alertSource).where(eq(alertSource.id, view.source.id)).run();
  return open.length;
}

/** Removes every rule of an app, before the app itself goes. */
export function removeAppRules(db: Db, appId: string, now: number): void {
  for (const view of appRules(db, appId)) removeRule(db, view, now);
}

/** The rule every app starts with: new and regressed high-priority issues, once per release, paging nobody. */
export function defaultRuleInput(pageId: string): RuleInput {
  return {
    name: DEFAULT_RULE_NAME,
    pageId,
    onNew: true,
    onRegressed: true,
    onEscalating: false,
    eventCount: 0,
    eventMinutes: 60,
    minPriority: "high",
    minLevel: null,
    environments: [],
    release: null,
    tags: [],
    categories: [],
    throttle: "release",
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

/**
 * The default rule for a new app, made with it when that makes no page:
 * the app shows on a status page, or its project already has an on-call
 * page. Otherwise it waits for the app's first issue (ensureDefaultRule),
 * so an app that never sends one leaves its project as it was.
 */
export function defaultRuleWithApp(
  db: Db,
  a: App,
  now: number,
): RuleView | undefined {
  if (!a.pageId && !(a.projectId && projectOnCallPage(db, a.projectId)))
    return undefined;
  return ensureDefaultRule(db, a, now);
}

/**
 * Makes an app's default rule once, when its team has on-call: on the page
 * the app shows on, else on its project's on-call (made for it when the
 * project has no status page). An app in no project and on no page gets
 * none. Not again after someone removes it.
 */
export function ensureDefaultRule(
  db: Db,
  a: App,
  now: number,
): RuleView | undefined {
  if (a.rulesSeeded) return undefined;
  const pageId = a.pageId ?? (a.projectId ? PROJECT_ON_CALL : null);
  if (!pageId) return undefined;
  if (!onCallOn()) return undefined;
  const made = createRule(db, a, defaultRuleInput(pageId), now);
  return "error" in made ? undefined : made.view;
}

// ---------------------------------------------------------------------------
// Matching: the issue in SQLite, the events in ClickHouse.

const PRIORITY_RANK: Record<IssuePriority, number> = {
  low: 0,
  medium: 1,
  high: 2,
};

export function priorityOk(it: IssuePriority, min: IssuePriority): boolean {
  return PRIORITY_RANK[it] >= PRIORITY_RANK[min];
}

/**
 * The events a rule takes, as a ClickHouse condition: its app, and its
 * environments, release and tags. Values travel as parameters named after
 * `n`. Its level is judged on the issue, through the app's schema, so the
 * rule and the alert it opens rank a level the same way.
 */
export function filterSql(
  rule: IssueAlertRule,
  appNum: number,
  n: string,
): { sql: string; params: ChParams } {
  const parts = [`app_num = {${n}a:UInt32}`];
  const params: ChParams = { [`${n}a`]: appNum };
  const envs = ruleEnvironments(rule);
  if (envs.length > 0) {
    parts.push(`environment IN {${n}e:Array(String)}`);
    params[`${n}e`] = envs;
  }
  if (rule.release !== null) {
    if (rule.release.endsWith("*")) {
      parts.push(`startsWith(release, {${n}r:String})`);
      params[`${n}r`] = rule.release.slice(0, -1);
    } else {
      parts.push(`release = {${n}r:String}`);
      params[`${n}r`] = rule.release;
    }
  }
  ruleTags(rule).forEach(([k, v], i) => {
    parts.push(`tags[{${n}k${i}:String}] = {${n}v${i}:String}`);
    params[`${n}k${i}`] = k;
    params[`${n}v${i}`] = v;
  });
  return { sql: parts.join(" AND "), params };
}

/** One rule's count over one group, and the release of its latest event. */
interface Match {
  n: number;
  release: string;
}

/** Rule id, then statKey(app num, hash). */
type Matches = Map<string, Map<string, Match>>;

/** The enabled rules of some apps (every app when null); none with on-call off. */
function liveRules(db: Db, appIds: string[] | null, where?: SQL): RuleRow[] {
  if (!onCallOn() || (appIds !== null && appIds.length === 0)) return [];
  return db
    .select({
      rule: issueAlertRule,
      source: alertSource,
      page: PLACE_COLUMNS,
      pageTeam: statusPage.userId,
      appNum: app.num,
      appSlug: app.slug,
      appName: app.name,
      teamId: app.teamId,
    })
    .from(issueAlertRule)
    .innerJoin(alertSource, eq(alertSource.id, issueAlertRule.sourceId))
    .innerJoin(statusPage, eq(statusPage.id, alertSource.pageId))
    .leftJoin(project, eq(project.id, statusPage.projectId))
    .innerJoin(app, eq(app.id, issueAlertRule.appId))
    .where(
      and(
        eq(issueAlertRule.enabled, true),
        appIds === null ? undefined : inArray(issueAlertRule.appId, appIds),
        where,
      ),
    )
    .orderBy(asc(issueAlertRule.createdAt), asc(issueAlertRule.id))
    .all()
    .filter((r) => r.pageTeam === r.teamId)
    .map((r) => ({
      rule: r.rule,
      source: r.source,
      page: r.page,
      appNum: r.appNum,
      appSlug: r.appSlug,
      appName: r.appName,
      teamId: r.teamId,
    }));
}

/**
 * Rules a ClickHouse query takes at most: each adds its filter twice, so a
 * batch stays far inside the server's max_query_size (256 KiB).
 */
export const RULES_PER_QUERY = 40;

function batches<T>(list: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += RULES_PER_QUERY)
    out.push(list.slice(i, i + RULES_PER_QUERY));
  return out;
}

/**
 * For the rules that look at events, which of the span's groups have
 * events they take: a count and a release per rule, RULES_PER_QUERY
 * rules a query. A batch that fails costs its own rules this span and is
 * logged; it never holds the pull back, so issues keep coming for every
 * team.
 */
async function matchFiltered(
  ch: ChClient,
  rules: RuleRow[],
  span: { from: number; to: number },
): Promise<Matches> {
  const matches: Matches = new Map();
  for (const batch of batches(rules.filter((r) => hasEventFilters(r.rule)))) {
    const params: ChParams = {
      from: span.from,
      to: span.to,
      apps: [...new Set(batch.map((r) => r.appNum))],
    };
    const columns = batch.map((r, i) => {
      const f = filterSql(r.rule, r.appNum, `f${i}`);
      Object.assign(params, f.params);
      return `countIf(${f.sql}) AS n${i}, argMaxIf(release, ts, ${f.sql}) AS r${i}`;
    });
    let rows: Record<string, string | number>[];
    try {
      rows = await ch.query<Record<string, string | number>>(
        `SELECT app_num, toString(group_hash) AS hash, ${columns.join(", ")}
         FROM errors.events
         WHERE inserted > fromUnixTimestamp64Milli({from:Int64})
           AND inserted <= fromUnixTimestamp64Milli({to:Int64})
           AND app_num IN {apps:Array(UInt32)}
         GROUP BY app_num, group_hash`,
        params,
      );
    } catch (err) {
      console.error("[issue-alerts] rule filters not read", err);
      continue;
    }
    batch.forEach((r, i) => {
      const byGroup = new Map<string, Match>();
      for (const row of rows) {
        const n = Number(row[`n${i}`] ?? 0);
        if (n > 0)
          byGroup.set(statKey(Number(row.app_num), String(row.hash)), {
            n,
            release: String(row[`r${i}`] ?? ""),
          });
      }
      matches.set(r.rule.id, byGroup);
    });
  }
  return matches;
}

// ---------------------------------------------------------------------------
// Firing.

/** PagerDuty's severity for an issue's level, as its app's schema ranks it. */
export function severityOf(
  level: string,
  appId: string | null = null,
  db: Db | null = null,
): AlertSeverity {
  if (appId && db) return alertSeverityOf(levelOf(db, appId, level).severity);
  return alertSeverityOf(BUILTIN_LEVELS[level] ?? 17);
}

function issueUrl(issueId: string): string {
  return `${env.appUrl.replace(/\/$/, "")}/app/issues/${issueId}`;
}

function describe(
  trigger: IssueTrigger,
  row: RuleRow,
  events: number | null,
): string {
  switch (trigger) {
    case "new":
      return `A new issue in ${row.appName}.`;
    case "regressed":
      return `Seen again in ${row.appName} after it was resolved.`;
    case "escalating":
      return `${events ?? 0} events in the last hour, ${ESCALATION_FACTOR} times its usual or more.`;
    case "volume":
      return `${events ?? 0} events in ${minutesText(row.rule.eventMinutes)}.`;
  }
}

export function minutesText(m: number): string {
  if (m === 1) return "a minute";
  if (m === 60) return "an hour";
  if (m === 1440) return "a day";
  return `${m} minutes`;
}

/**
 * Opens the rule's alert for an issue, or counts onto the one open, unless
 * the rule already did for this issue as its trigger and throttle allow.
 * True when it fired.
 */
function fireIfDue(
  db: Db,
  row: RuleRow,
  it: Issue,
  trigger: IssueTrigger,
  release: string,
  events: number | null,
  now: number,
): boolean {
  // The level as the app's schema ranks it: the rule's gate, and the
  // severity and label of the alert it opens.
  const level = levelOf(db, it.appId, it.level);
  if (
    row.rule.minLevel !== null &&
    level.severity < (BUILTIN_LEVELS[row.rule.minLevel] ?? 0)
  )
    return false;
  // The category the same way, by key: a merged spelling counts as its
  // target, and another category's label never matches.
  const categories = ruleCategories(row.rule);
  if (categories.length > 0) {
    // A rule naming a spelling merged since names its target too.
    const lookup = cachedLookup(db, it.appId);
    const shown = lookup.categoryKeyOf(it.category);
    if (
      shown === null ||
      !categories.some((c) => lookup.categoryKeyOf(c) === shown)
    )
      return false;
  }
  const fires = db
    .select({
      release: issueAlertFire.release,
      firedAt: issueAlertFire.firedAt,
    })
    .from(issueAlertFire)
    .where(
      and(
        eq(issueAlertFire.ruleId, row.rule.id),
        eq(issueAlertFire.issueId, it.id),
      ),
    )
    .all();
  // An issue is new once; a regression alerts once until the next one.
  if (trigger === "new" && fires.length > 0) return false;
  if (trigger === "regressed" && fires.some((f) => f.firedAt >= it.substatusAt))
    return false;
  // A regression is not held back by "once per release": someone resolved
  // the issue and it is back, in the release that was alerted on or not.
  // The throttles by time still hold it, as they do any trigger.
  const releaseOnly = row.rule.throttle === "release";
  if (
    !(trigger === "regressed" && releaseOnly) &&
    throttled(row.rule.throttle, fires, release, now)
  )
    return false;
  const id = shortId(row.appSlug, it.num);
  const fields: Record<string, string> = {
    issue: id,
    app: row.appName,
    trigger: TRIGGER_NAMES[trigger],
    level: level.label,
  };
  if (release !== "") fields.release = release;
  if (events !== null) fields.events = String(events);
  applyTrigger(
    db,
    {
      source: row.source,
      page: { id: row.page.id, name: placeName(row.page), userId: row.teamId },
    },
    {
      dedupKey: it.id,
      summary: `${id}: ${it.title}`,
      severity: alertSeverityOf(level.severity),
      affected: it.culprit || null,
      details: {
        description: describe(trigger, row, events),
        details: fields,
        links: [{ href: issueUrl(it.id), text: `Open ${id}` }],
      },
      via: "issue",
    },
    now,
    `${row.source.name} (issue alert rule)`,
  );
  db.insert(issueAlertFire)
    .values({ ruleId: row.rule.id, issueId: it.id, release, firedAt: now })
    .onConflictDoUpdate({
      target: [
        issueAlertFire.ruleId,
        issueAlertFire.issueId,
        issueAlertFire.release,
      ],
      set: { firedAt: now },
    })
    .run();
  db.update(issueAlertRule)
    .set({ lastFiredAt: now })
    .where(eq(issueAlertRule.id, row.rule.id))
    .run();
  return true;
}

/** The rules a pull looks at: those for new issues and regressions. */
const PULL_RULES = or(
  eq(issueAlertRule.onNew, true),
  eq(issueAlertRule.onRegressed, true),
);

/**
 * The rules that follow a pull: each touched issue that is new or
 * regressed, with events its rule takes in the pull, alerts. Apps that
 * got their first issue get their default rule first. Needs no ClickHouse:
 * what the rules with event filters take was read with the groups.
 */
export function alertOnPull(
  db: Db,
  touched: readonly Touched[],
  groups: readonly GroupRow[],
  matches: Matches,
  now: number,
): number {
  if (touched.length === 0) return 0;
  const appIds = [...new Set(touched.map((t) => t.appId))];
  const madeIn = new Set(touched.filter((t) => t.made).map((t) => t.appId));
  if (madeIn.size > 0)
    for (const a of db
      .select()
      .from(app)
      .where(and(inArray(app.id, [...madeIn]), eq(app.rulesSeeded, false)))
      .all())
      ensureDefaultRule(db, a, now);
  const rules = liveRules(db, appIds, PULL_RULES);
  if (rules.length === 0) return 0;
  const byApp = new Map<string, RuleRow[]>();
  for (const r of rules)
    byApp.set(r.rule.appId, [...(byApp.get(r.rule.appId) ?? []), r]);
  const issues = new Map(
    db
      .select()
      .from(issue)
      .where(inArray(issue.id, [...new Set(touched.map((t) => t.issueId))]))
      .all()
      .map((i) => [i.id, i]),
  );
  const groupOf = new Map(
    groups.map((g) => [statKey(g.app_num, g.hash), g] as const),
  );
  // One alert per rule and issue, however many of its hashes came in.
  const due = new Map<
    string,
    { row: RuleRow; it: Issue; trigger: IssueTrigger; release: string }
  >();
  for (const t of touched) {
    const it = issues.get(t.issueId);
    if (!it || it.status !== "unresolved") continue;
    const key = statKey(t.appNum, t.hash);
    for (const row of byApp.get(t.appId) ?? []) {
      const r = row.rule;
      if (!priorityOk(it.priority, r.minPriority)) continue;
      // Only what happened since the rule was made: a rule added today
      // says nothing of a regression or a new issue from last week.
      const trigger: IssueTrigger | null =
        r.onRegressed &&
        it.substatus === "regressed" &&
        it.substatusAt >= r.createdAt
          ? "regressed"
          : r.onNew && it.substatus === "new" && it.createdAt >= r.createdAt
            ? "new"
            : null;
      if (!trigger) continue;
      let release: string;
      if (hasEventFilters(r)) {
        const m = matches.get(r.id)?.get(key);
        if (!m) continue;
        release = m.release;
      } else release = groupOf.get(key)?.release ?? "";
      const k = `${r.id}:${it.id}`;
      if (!due.has(k)) due.set(k, { row, it, trigger, release });
    }
  }
  let fired = 0;
  for (const d of due.values())
    try {
      if (fireIfDue(db, d.row, d.it, d.trigger, d.release, null, now)) fired++;
    } catch (err) {
      console.error("[issue-alerts] alert failed", err);
    }
  return fired;
}

/**
 * The scheduler's pull: the groups since the last one, what the rules with
 * event filters take of them, the issues, then the alerts. `now` is this
 * box's clock, for what is written here; `chNow` is ClickHouse's, which
 * the cursor and its window are read by (see pullWindow).
 */
export async function pullAndAlert(
  ch: ChClient,
  db: Db,
  now: number,
  chNow: number = now,
): Promise<ApplyResult & { groups: number; alerts: number }> {
  const span = pullWindow(db, chNow);
  if (!span)
    return {
      made: 0,
      updated: 0,
      regressed: 0,
      touched: [],
      groups: 0,
      alerts: 0,
    };
  const groups = await readGroups(ch, span.from, span.to);
  if (groups.length > 0) {
    await applyRulesOrLater(ch, db, groups, span);
    // Before the issues: a level seen for the first time sets their priority.
    await noteSeen(ch, db, span, now);
  }
  const nums = [...new Set(groups.map((g) => g.app_num))];
  const appIds =
    nums.length === 0
      ? []
      : db
          .select({ id: app.id })
          .from(app)
          .where(inArray(app.num, nums))
          .all()
          .map((a) => a.id);
  const matches = await matchFiltered(
    ch,
    liveRules(db, appIds, PULL_RULES),
    span,
  );
  // Releases ride along; a failed read costs this span's counts only.
  let releases: ReleaseRow[] = [];
  if (groups.length > 0)
    try {
      releases = await readReleases(ch, span.from, span.to);
    } catch (err) {
      console.error("[releases] not read", err);
    }
  const result = applyGroups(db, groups, now);
  let fresh: FreshRelease[] = [];
  try {
    fresh = applyReleases(db, releases, now);
  } catch (err) {
    console.error("[releases] not applied", err);
  }
  finishPull(db, span.to, now);
  // Issues waiting for the next release close with their alerts. The
  // cursor has moved, so nothing here may keep the alerts below from going.
  try {
    for (const r of resolveForReleases(db, fresh, now))
      resolveIssueAlerts(db, [r.issueId], { by: `Release ${r.version}` }, now);
  } catch (err) {
    console.error("[releases] resolving for a new release failed", err);
  }
  let alerts = 0;
  try {
    alerts = alertOnPull(db, result.touched, groups, matches, now);
  } catch (err) {
    console.error("[issue-alerts] alerting after the pull failed", err);
  }
  return { ...result, groups: groups.length, alerts };
}

/** The issue a group belongs to in an app, by its number and hash. */
function issuesByGroup(
  db: Db,
  pairs: Array<{ appNum: number; hash: string }>,
): Map<string, Issue> {
  const out = new Map<string, Issue>();
  if (pairs.length === 0) return out;
  const rows = db
    .select({ it: issue, num: app.num, hash: issueHash.groupHash })
    .from(issueHash)
    .innerJoin(issue, eq(issue.id, issueHash.issueId))
    .innerJoin(app, eq(app.id, issueHash.appId))
    .where(
      and(
        inArray(app.num, [...new Set(pairs.map((p) => p.appNum))]),
        inArray(issueHash.groupHash, [...new Set(pairs.map((p) => p.hash))]),
      ),
    )
    .all();
  for (const r of rows) out.set(statKey(r.num, r.hash), r.it);
  return out;
}

/** Groups one app brings to a volume read, the busiest first, so one app cannot crowd out the rest. */
export const VOLUME_ROWS_PER_APP = 200;

/** Merged hashes one volume read maps onto their issues, at most. */
const MERGED_MAX = 10_000;

/**
 * The hashes of merged issues among some apps, each with its issue's
 * first hash: ClickHouse counts a merged issue's events as one group.
 * Group hashes come from an event's content alone, so two apps can hold
 * the same one: each pair names its app too. Only issues that hold more
 * than one hash are read (issue.hash_count, kept by mergeIssues, with a
 * partial index on it).
 */
export function mergedHashes(
  db: Db,
  appNums: number[],
): { apps: number[]; from: bigint[]; to: bigint[] } {
  const rows = db
    .select({
      appNum: app.num,
      hash: issueHash.groupHash,
      issueId: issueHash.issueId,
    })
    .from(issue)
    .innerJoin(app, eq(app.id, issue.appId))
    .innerJoin(issueHash, eq(issueHash.issueId, issue.id))
    .where(and(inArray(app.num, appNums), sql`${issue.hashCount} > 1`))
    .limit(MERGED_MAX)
    .all();
  const byIssue = new Map<string, { appNum: number; hashes: bigint[] }>();
  for (const r of rows) {
    const held = byIssue.get(r.issueId) ?? { appNum: r.appNum, hashes: [] };
    held.hashes.push(BigInt(r.hash));
    byIssue.set(r.issueId, held);
  }
  const apps: number[] = [];
  const from: bigint[] = [];
  const to: bigint[] = [];
  for (const { appNum, hashes } of byIssue.values()) {
    const first = hashes.reduce((a, b) => (b < a ? b : a));
    for (const h of hashes)
      if (h !== first) {
        apps.push(appNum);
        from.push(h);
        to.push(first);
      }
  }
  return { apps, from, to };
}

interface Hit {
  ruleId: string;
  appNum: number;
  hash: string;
  trigger: IssueTrigger;
  n: number;
  release: string;
}

/**
 * The rules that count events: so many in so many minutes, and issues
 * escalating against their week. Run once a minute; each reads what
 * arrived up to now by ClickHouse's clock (`chNow`; `now` is this box's,
 * for what is written). RULES_PER_QUERY rules a query, and a query that
 * fails costs its own rules this minute.
 */
export async function alertOnVolume(
  ch: ChClient,
  db: Db,
  now: number,
  chNow: number = now,
): Promise<number> {
  const rules = liveRules(db, null, VOLUME_RULES);
  if (rules.length === 0) return 0;
  const merged = mergedHashes(db, [...new Set(rules.map((r) => r.appNum))]);
  // A merged issue's hashes count as its first, within their own app.
  const key =
    merged.from.length > 0
      ? "transform((app_num, group_hash), arrayZip({ma:Array(UInt32)}, {mf:Array(UInt64)}), {mt:Array(UInt64)}, group_hash)"
      : "group_hash";
  const base: ChParams =
    merged.from.length > 0
      ? { ma: merged.apps, mf: merged.from, mt: merged.to }
      : {};
  const read = async (sqlText: string, params: ChParams) => {
    try {
      return await ch.query<Record<string, string | number>>(sqlText, {
        ...base,
        ...params,
      });
    } catch (err) {
      console.error("[issue-alerts] volume not read", err);
      return [];
    }
  };
  const hits: Hit[] = [];
  for (const batch of batches(rules.filter((r) => r.rule.eventCount > 0))) {
    const params: ChParams = {
      to: chNow,
      since:
        chNow - Math.max(...batch.map((r) => r.rule.eventMinutes)) * MINUTE_MS,
      apps: [...new Set(batch.map((r) => r.appNum))],
    };
    const columns: string[] = [];
    const having: string[] = [];
    batch.forEach((r, i) => {
      const f = filterSql(r.rule, r.appNum, `f${i}`);
      Object.assign(params, f.params);
      params[`s${i}`] = chNow - r.rule.eventMinutes * MINUTE_MS;
      params[`k${i}`] = r.rule.eventCount;
      const cond = `received >= fromUnixTimestamp64Milli({s${i}:Int64}) AND ${f.sql}`;
      columns.push(
        `countIf(${cond}) AS n${i}, argMaxIf(release, received, ${cond}) AS r${i}`,
      );
      having.push(`n${i} >= {k${i}:UInt64}`);
    });
    const rows = await read(
      `SELECT app_num, ${key} AS g, toString(g) AS hash, ${columns.join(", ")}
       FROM errors.events
       WHERE app_num IN {apps:Array(UInt32)}
         AND received >= fromUnixTimestamp64Milli({since:Int64})
         AND received <= fromUnixTimestamp64Milli({to:Int64})
       GROUP BY app_num, g
       HAVING ${having.join(" OR ")}
       ORDER BY count() DESC
       LIMIT ${VOLUME_ROWS_PER_APP} BY app_num`,
      params,
    );
    for (const row of rows)
      batch.forEach((r, i) => {
        const n = Number(row[`n${i}`] ?? 0);
        if (Number(row.app_num) === r.appNum && n >= r.rule.eventCount)
          hits.push({
            ruleId: r.rule.id,
            appNum: r.appNum,
            hash: String(row.hash),
            trigger: "volume",
            n,
            release: String(row[`r${i}`] ?? ""),
          });
      });
  }
  for (const batch of batches(rules.filter((r) => r.rule.onEscalating))) {
    const params: ChParams = {
      to: chNow,
      hour: chNow - HOUR_MS,
      week: chNow - HOUR_MS - WEEK_MS,
      floor: ESCALATION_FLOOR,
      factor: ESCALATION_FACTOR,
      apps: [...new Set(batch.map((r) => r.appNum))],
    };
    const having: string[] = [];
    const columns = batch.map((r, i) => {
      const f = filterSql(r.rule, r.appNum, `f${i}`);
      Object.assign(params, f.params);
      const recent = `received >= fromUnixTimestamp64Milli({hour:Int64}) AND ${f.sql}`;
      having.push(
        `(h${i} >= {floor:UInt64} AND h${i} * 168 >= {factor:UInt64} * w${i})`,
      );
      return `countIf(${recent}) AS h${i},
        countIf(received < fromUnixTimestamp64Milli({hour:Int64}) AND ${f.sql}) AS w${i},
        argMaxIf(release, received, ${recent}) AS r${i}`;
    });
    // Only groups busy in the last hour are counted back a week.
    const rows = await read(
      `SELECT app_num, ${key} AS g, toString(g) AS hash, ${columns.join(", ")}
       FROM errors.events
       WHERE app_num IN {apps:Array(UInt32)}
         AND received >= fromUnixTimestamp64Milli({week:Int64})
         AND received <= fromUnixTimestamp64Milli({to:Int64})
         AND (app_num, ${key}) IN (
           SELECT app_num, ${key} FROM errors.events
           WHERE app_num IN {apps:Array(UInt32)}
             AND received >= fromUnixTimestamp64Milli({hour:Int64})
             AND received <= fromUnixTimestamp64Milli({to:Int64})
           GROUP BY app_num, ${key}
           HAVING count() >= {floor:UInt64})
       GROUP BY app_num, g
       HAVING ${having.join(" OR ")}
       ORDER BY count() DESC
       LIMIT ${VOLUME_ROWS_PER_APP} BY app_num`,
      params,
    );
    for (const row of rows)
      batch.forEach((r, i) => {
        const h = Number(row[`h${i}`] ?? 0);
        const w = Number(row[`w${i}`] ?? 0);
        if (
          Number(row.app_num) === r.appNum &&
          h >= ESCALATION_FLOOR &&
          h * 168 >= ESCALATION_FACTOR * w
        )
          hits.push({
            ruleId: r.rule.id,
            appNum: r.appNum,
            hash: String(row.hash),
            trigger: "escalating",
            n: h,
            release: String(row[`r${i}`] ?? ""),
          });
      });
  }
  if (hits.length === 0) return 0;
  // The rules as they are now: one removed, turned off or moved while
  // ClickHouse answered fires nowhere, or on its new page.
  const fresh = new Map(
    liveRules(
      db,
      null,
      and(
        inArray(issueAlertRule.id, [...new Set(hits.map((h) => h.ruleId))]),
        VOLUME_RULES,
      ),
    ).map((r) => [r.rule.id, r]),
  );
  const issues = issuesByGroup(db, hits);
  const done = new Set<string>();
  let fired = 0;
  for (const h of hits) {
    const row = fresh.get(h.ruleId);
    if (!row || row.appNum !== h.appNum) continue;
    if (h.trigger === "volume" && row.rule.eventCount === 0) continue;
    if (h.trigger === "escalating" && !row.rule.onEscalating) continue;
    const it = issues.get(statKey(h.appNum, h.hash));
    if (!it || it.appId !== row.rule.appId || it.status !== "unresolved")
      continue;
    if (!priorityOk(it.priority, row.rule.minPriority)) continue;
    // A day-old issue has a week to be compared with; a younger one is new.
    if (h.trigger === "escalating" && it.firstSeen > now - DAY_MS) continue;
    const k = `${row.rule.id}:${it.id}:${h.trigger}`;
    if (done.has(k)) continue;
    done.add(k);
    try {
      if (fireIfDue(db, row, it, h.trigger, h.release, h.n, now)) fired++;
    } catch (err) {
      console.error("[issue-alerts] volume alert failed", err);
    }
  }
  return fired;
}

/** The rules the volume read looks at: those that count events or watch for escalations. */
const VOLUME_RULES = or(
  gt(issueAlertRule.eventCount, 0),
  eq(issueAlertRule.onEscalating, true),
);

// ---------------------------------------------------------------------------
// Issues and their alerts.

/**
 * Resolves the open alerts of issues that someone resolved, archived or
 * merged away. Their issues are left as they are now.
 */
export function resolveIssueAlerts(
  db: Db,
  issueIds: string[],
  actor: Actor,
  now: number,
): number {
  if (issueIds.length === 0) return 0;
  const open = db
    .select()
    .from(alertTable)
    .where(
      and(
        eq(alertTable.via, "issue"),
        inArray(alertTable.dedupKey, issueIds),
        isNull(alertTable.resolvedAt),
      ),
    )
    .all();
  for (const a of open)
    applyTo(db, a, "resolve", actor, now, null, { keepIssue: true });
  return open.length;
}

/** An issue's alerts on the team's pages, newest first, each page by the name on-call gives it. */
export function issueAlerts(
  db: Db,
  teamId: string,
  issueId: string,
  limit = 10,
) {
  return (
    db
      .select({
        id: alertTable.id,
        pageId: alertTable.pageId,
        page: PLACE_COLUMNS,
        number: alertTable.number,
        status: alertTable.status,
        createdAt: alertTable.createdAt,
        rule: alertSource.name,
      })
      .from(alertTable)
      .innerJoin(statusPage, eq(statusPage.id, alertTable.pageId))
      .leftJoin(project, eq(project.id, statusPage.projectId))
      .leftJoin(alertSource, eq(alertSource.id, alertTable.sourceId))
      .where(
        and(
          eq(alertTable.via, "issue"),
          eq(alertTable.dedupKey, issueId),
          eq(statusPage.userId, teamId),
        ),
      )
      .orderBy(sql`${alertTable.createdAt} DESC`)
      .limit(limit)
      .all()
      // An on-call page is named by its project (src/lib/on-call-place.ts).
      .map(({ page, ...r }) => ({ ...r, pageName: placeName(page) }))
  );
}

/** One line for a rule in a list: what it alerts on and how often. */
export function ruleSummary(rule: IssueAlertRule): string {
  const when: string[] = [];
  if (rule.onNew) when.push("new issues");
  if (rule.onRegressed) when.push("regressions");
  if (rule.onEscalating) when.push("escalations");
  if (rule.eventCount > 0)
    when.push(
      `${rule.eventCount.toLocaleString("en")} events in ${minutesText(rule.eventMinutes)}`,
    );
  const text = when.join(", ");
  const parts = [text.charAt(0).toUpperCase() + text.slice(1)];
  if (rule.minPriority !== "low") parts.push(`${rule.minPriority} priority`);
  if (rule.minLevel) parts.push(`${rule.minLevel} and up`);
  const envs = ruleEnvironments(rule);
  if (envs.length > 0) parts.push(envs.join(", "));
  if (rule.release) parts.push(`release ${rule.release}`);
  const tags = ruleTags(rule);
  if (tags.length > 0) parts.push(tags.map(([k, v]) => `${k}=${v}`).join(", "));
  const categories = ruleCategories(rule);
  if (categories.length > 0)
    parts.push(
      `${categories.length === 1 ? "category" : "categories"} ${categories.join(", ")}`,
    );
  parts.push(THROTTLE_NAMES[rule.throttle].toLowerCase());
  return parts.join("; ");
}

export const THROTTLE_NAMES: Record<IssueThrottle, string> = {
  release: "Once per release",
  "30": "At most every 30 minutes",
  "60": "At most every hour",
  "1440": "At most once a day",
  "10080": "At most once a week",
};
