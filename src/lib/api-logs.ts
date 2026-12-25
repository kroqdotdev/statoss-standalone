import { and, count, eq, isNull } from "drizzle-orm";
import type { Db } from "@/db";
import {
  alert as alertTable,
  VIEW_AREAS,
  type App,
  type Issue,
  type LogAlertKind,
} from "@/db/schema";
import { ApiError, requireWrite, type Caller } from "./api";
import {
  checkRuleRefs,
  confirmed,
  flag,
  given,
  listPage,
  defaultRulePage,
  ruleReaches,
  text as bodyText,
  texts,
  whole,
} from "./api-apps";
import { keyApp, writableApp } from "./api-schema";
import {
  argApps,
  issueResource,
  people,
  personOf,
  type Args,
} from "./api-issues";
import { teamApps } from "./apps";
import { auditKey } from "./audit";
import { clickhouse } from "./clickhouse";
import { teamLookups } from "./issues";
import {
  appLogRule,
  appLogRules,
  createLogRule,
  defaultLogRuleInput,
  waitingForLines,
  logRuleEnvironments,
  logRuleSummary,
  logSearchUrl,
  removeLogRule,
  searchRefusal,
  updateLogRule,
  type LogRuleInput,
  type LogRuleView,
} from "./log-alerts";
import { QUERY_MAX } from "./log-query";
import {
  LOG_APPS_MAX,
  getLog,
  logContext,
  logFacets,
  logPatterns,
  logVolume,
  readLogSearch,
  searchLogs,
  tailLogs,
  traceIssues,
  type LogRange,
  type LogScope,
  type LogWindowInput,
} from "./logs";
import {
  createView,
  getView,
  isViewArea,
  listViews,
  removeView,
  updateView,
  viewResource,
  type ViewOut,
} from "./saved-views";
import { onCallOn, sourceTicks } from "./on-call";
import { callerApps } from "./sentry-api";

/**
 * Logs and saved views in the REST API and the keyed MCP endpoint, so both answer the same. Every call takes
 * its arguments as one object: the MCP's as given, the REST query's as
 * queryArgs reads it. Lines are read through src/lib/logs.ts,
 * which answers 503 when ClickHouse is missing or failing and 422 when a
 * search is too broad to answer in time.
 */

const bad = (message: string) => new ApiError(400, message, "bad_request");
const notFound = (message: string) => new ApiError(404, message, "not_found");
const noSuchView = () => notFound("No such view for this key.");

/**
 * Views are the team's, not an app's: a token held to one app does not
 * reach them, as it does not reach dashboards.
 */
function viewsOn(caller: Caller): void {
  if (caller.oauth?.appId) throw notFound("Not found.");
}

/** Before a view's body is read: a 403 for a read key. */
export function requireViewsWrite(caller: Caller): void {
  viewsOn(caller);
  requireWrite(caller);
}

// Arguments

function text(args: Args, name: string, max: number): string {
  const v = args[name];
  if (v === undefined || v === null) return "";
  if (typeof v !== "string") throw bad(`${name} is text.`);
  if (v.length > max) throw bad(`${name} is at most ${max} characters.`);
  return v;
}

/** A time: ISO 8601, or milliseconds since 1970. */
function timeArg(args: Args, name: string): number | undefined {
  const v = args[name];
  if (v === undefined || v === null || v === "") return undefined;
  const ms =
    typeof v === "number"
      ? v
      : typeof v === "string"
        ? /^\d{1,15}$/.test(v)
          ? Number(v)
          : Date.parse(v)
        : NaN;
  if (!Number.isSafeInteger(ms) || ms < 0)
    throw bad(`${name} is a time: ISO 8601, or milliseconds since 1970.`);
  return ms;
}

/** A whole number as given; logs.ts says when it is out of range. */
function limitArg(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return typeof value === "number" ? value : Number(value);
}

/** range, or from and to; from and to win when both are given. */
function windowOf(args: Args): LogWindowInput {
  const range = text(args, "range", 10);
  return {
    range: range === "" ? undefined : (range as LogRange),
    from: timeArg(args, "from"),
    to: timeArg(args, "to"),
  };
}

/**
 * The apps (appId alone, else apps by id or slug, else every app the key
 * reaches, at most 50), the environment and the search.
 */
function scopeOf(db: Db, caller: Caller, args: Args): LogScope {
  const apps = argApps(db, caller, args);
  if (apps.length > LOG_APPS_MAX)
    throw bad(
      `This key reaches ${apps.length} apps; name up to ${LOG_APPS_MAX} with apps.`,
    );
  const environment = text(args, "environment", 64).trim();
  return {
    apps,
    environment: environment === "" ? null : environment,
    query: readLogSearch(text(args, "q", QUERY_MAX)),
  };
}

function token(args: Args, name: string): string | null {
  const v = args[name];
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string") throw bad(`${name} is the text a call gave.`);
  return v;
}

// Lines

/** Lines that match, newest first, with a cursor for the next page. */
export async function searchLogsFor(
  db: Db,
  caller: Caller,
  args: Args,
  now: number,
) {
  return searchLogs(db, {
    ...scopeOf(db, caller, args),
    ...windowOf(args),
    cursor: token(args, "cursor"),
    limit: limitArg(args.limit),
    now,
  });
}

/** Lines written after the token, oldest first, with the token to go on from. */
export async function tailLogsFor(db: Db, caller: Caller, args: Args) {
  return tailLogs(db, {
    ...scopeOf(db, caller, args),
    after: token(args, "after"),
    limit: limitArg(args.limit),
  });
}

/**
 * One line of an app (app or appId names it), with the 25 lines either
 * side of it from its app and service, and the issues of its trace among
 * the apps the key reaches.
 */
export async function getLogFor(
  db: Db,
  caller: Caller,
  id: string,
  args: Args,
) {
  const ref = args.appId ?? args.app;
  if (ref === undefined || ref === null || ref === "")
    throw bad("app names the line's app: its id or slug.");
  const [a] = argApps(db, caller, { appId: ref });
  const line = await getLog(db, a, id);
  if (!line) throw notFound("No such log line for this key.");
  const reach = callerApps(db, caller);
  const [context, traced] = await Promise.all([
    logContext(db, a, line),
    line.traceId
      ? traceIssues(db, reach, line.traceId, Date.parse(line.time))
      : Promise.resolve([]),
  ]);
  return { ...line, context, issues: traceResources(db, caller, traced) };
}

function traceResources(
  db: Db,
  caller: Caller,
  found: Array<{ issue: Issue; app: App }>,
) {
  const lookups = teamLookups(db, caller.userId, [
    ...new Set(found.map((f) => f.app.id)),
  ]);
  const who = people(
    db,
    found.map((f) => f.issue.assigneeId),
  );
  return found.flatMap(({ issue, app }) => {
    const lookup = lookups.get(app.id);
    if (!lookup) return [];
    return [
      issueResource({
        issue,
        app,
        level: lookup.level(issue.level),
        category: lookup.category(issue.category),
        who,
        counts: null,
      }),
    ];
  });
}

/** Lines per bucket by severity range over the range. */
export async function logVolumeFor(
  db: Db,
  caller: Caller,
  args: Args,
  now: number,
) {
  return logVolume({ ...scopeOf(db, caller, args), ...windowOf(args), now });
}

/** Counts by level, service, environment and the commonest attributes. */
export async function logFacetsFor(
  db: Db,
  caller: Caller,
  args: Args,
  now: number,
) {
  return logFacets({ ...scopeOf(db, caller, args), ...windowOf(args), now });
}

/** The commonest patterns, each with its newest line and level mix. */
export async function logPatternsFor(
  db: Db,
  caller: Caller,
  args: Args,
  now: number,
) {
  return logPatterns({
    ...scopeOf(db, caller, args),
    ...windowOf(args),
    limit: limitArg(args.limit),
    now,
  });
}

// Saved views

interface Reach {
  apps: App[];
  ids: Set<string>;
  /** Whether some of the team's apps are out of the caller's reach. */
  limited: boolean;
}

function reachOf(db: Db, caller: Caller): Reach {
  const apps = callerApps(db, caller);
  return {
    apps,
    ids: new Set(apps.map((a) => a.id)),
    limited: apps.length < teamApps(db, caller.userId).length,
  };
}

/** Apps past what a key held to a page reaches: every app, starred ones, or others. */
function pastReach(apps: unknown, reach: Reach): boolean {
  return (
    reach.limited &&
    (!Array.isArray(apps) ||
      apps.some((id) => typeof id !== "string" || !reach.ids.has(id)))
  );
}

/** A view as the API sends it, its apps cut to those the key reaches. */
function shownView(v: ViewOut, reach: Reach) {
  const apps = v.filters.apps;
  return viewResource({
    ...v,
    filters: Array.isArray(apps)
      ? { ...v.filters, apps: apps.filter((id) => reach.ids.has(id)) }
      : v.filters,
  });
}

/**
 * Filters with their apps (ids or slugs) resolved to ids among those the
 * key reaches: one it does not reach is a 404, as everywhere. The rest is
 * checked by saved-views.ts.
 */
function filtersIn(raw: unknown, reach: Reach): unknown {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return raw;
    }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return value;
  const filters = value as Record<string, unknown>;
  const apps = filters.apps;
  if (apps === undefined || apps === null || apps === "all" || apps === "my")
    return filters;
  const refs =
    typeof apps === "string"
      ? apps.split(",")
      : Array.isArray(apps) && apps.every((x) => typeof x === "string")
        ? (apps as string[])
        : null;
  if (refs === null) return filters;
  const ids = refs
    .map((r) => r.trim())
    .filter((r) => r !== "")
    .map((r) => {
      const a =
        reach.apps.find((x) => x.id === r) ??
        reach.apps.find((x) => x.slug === r);
      if (!a) throw notFound("No such app for this key.");
      return a.id;
    });
  return { ...filters, apps: ids.length === 0 ? "all" : ids };
}

/** The team's views, in one area or all, by name. */
export function listViewsFor(db: Db, caller: Caller, args: Args) {
  viewsOn(caller);
  const area = text(args, "area", 20);
  if (area !== "" && !isViewArea(area))
    throw bad(`area is one of ${VIEW_AREAS.join(", ")}.`);
  const reach = reachOf(db, caller);
  return {
    views: (area === "" ? VIEW_AREAS : [area as (typeof VIEW_AREAS)[number]])
      .flatMap((a) => listViews(db, caller.userId, a))
      .map((v) => shownView(v, reach)),
  };
}

function limitedRefusal(): ApiError {
  return bad(
    "This key reaches some of the team's apps only: name them in filters.apps.",
  );
}

/** Saves a view for the team: area, name, query and filters. */
export function createViewFor(db: Db, caller: Caller, body: Args, now: number) {
  requireViewsWrite(caller);
  const reach = reachOf(db, caller);
  const filters = filtersIn(body.filters, reach);
  if (
    reach.limited &&
    pastReach((filters as { apps?: unknown } | null)?.apps, reach)
  )
    throw limitedRefusal();
  const made = createView(
    db,
    caller.userId,
    personOf(caller),
    { area: body.area, name: body.name, query: body.query, filters },
    now,
  );
  if ("error" in made) throw bad(made.error);
  return shownView(made.view, reach);
}

/** A view the key may change: the team's, and within its reach. */
function reachedView(db: Db, caller: Caller, id: string, reach: Reach) {
  const v = getView(db, caller.userId, id);
  if (!v || pastReach(v.filters.apps, reach)) throw noSuchView();
  return v;
}

/** Changes a view's name, search or filters (filters are replaced whole). */
export function updateViewFor(
  db: Db,
  caller: Caller,
  id: string,
  body: Args,
  now: number,
) {
  requireViewsWrite(caller);
  const reach = reachOf(db, caller);
  reachedView(db, caller, id, reach);
  const patch: { name?: unknown; query?: unknown; filters?: unknown } = {};
  if (body.name !== undefined) patch.name = body.name;
  if (body.query !== undefined) patch.query = body.query;
  if (body.filters !== undefined) {
    patch.filters = filtersIn(body.filters, reach);
    if (
      reach.limited &&
      pastReach((patch.filters as { apps?: unknown } | null)?.apps, reach)
    )
      throw limitedRefusal();
  }
  const changed = updateView(db, caller.userId, id, patch, now);
  if (changed === null) throw noSuchView();
  if ("error" in changed) throw bad(changed.error);
  return shownView(changed.view, reach);
}

/**
 * Removes a view for the whole team. Without confirm, changes nothing
 * and answers what it would do.
 */
export function removeViewFor(
  db: Db,
  caller: Caller,
  id: string,
  confirm: unknown,
) {
  requireViewsWrite(caller);
  const reach = reachOf(db, caller);
  const v = reachedView(db, caller, id, reach);
  const shown = shownView(v, reach);
  if (!confirmed(confirm))
    return {
      done: false,
      confirm: true,
      summary: `Removing the view ${v.name} takes it from everyone on the team, and its link stops working. Send "confirm": true to go ahead.`,
      view: shown,
    };
  removeView(db, caller.userId, id);
  return { done: true, removed: shown };
}

// Log alert rules: on-call alerts, so only for teams with logs and on-call,
// changed by those who manage the team (an OAuth token writes only then),
// on pages the credential reaches, as issue alert rules are.

const noSuchLogRule = () => notFound("No such log alert rule on this app.");

/** The app for a rule call: logs and on-call first, then write, then the app. */
function logRulesApp(db: Db, caller: Caller, ref: string, write: boolean): App {
  if (!onCallOn()) throw notFound("On-call is not on for this account.");
  return write ? writableApp(db, caller, ref) : keyApp(db, caller, ref);
}

const iso = (ms: number | null) =>
  ms === null ? null : new Date(ms).toISOString();

/** A log alert rule as the API sends it, and as PATCH takes it back. */
export function logRuleResource(db: Db, view: LogRuleView) {
  const { rule, source, page } = view;
  const ticks = sourceTicks(db, source.id);
  return {
    id: rule.id,
    appId: rule.appId,
    name: source.name,
    pageId: page.id,
    /** True when pageId is the project's on-call page, not a status page. */
    internal: page.internal,
    enabled: rule.enabled,
    query: rule.query,
    kind: rule.kind,
    threshold: rule.threshold,
    windowMinutes: rule.windowMinutes,
    confirmMinutes: rule.confirmMinutes,
    recoverMinutes: rule.recoverMinutes,
    environments: logRuleEnvironments(rule),
    ownRouting: source.ownRouting,
    repeatMinutes: source.repeatMinutes,
    groupMinutes: source.groupMinutes,
    destinationIds: ticks.destinationIds,
    memberIds: ticks.memberIds,
    paging:
      source.paging === "own"
        ? (source.escalationPolicyId ?? "none")
        : source.paging,
    summary: logRuleSummary(rule),
    firing: rule.firing,
    waitingForLines: waitingForLines(rule),
    lastCheckedAt: iso(rule.lastCheckedAt),
    lastCount: rule.lastCount,
    lastFiredAt: iso(rule.lastFiredAt),
    lastError: rule.lastError,
    searchUrl: logSearchUrl(rule.appId, rule),
    createdAt: new Date(rule.createdAt).toISOString(),
    updatedAt: new Date(rule.updatedAt).toISOString(),
  };
}

/** A rule as it stands, as input: what PATCH starts from. */
function logInputOf(db: Db, view: LogRuleView): LogRuleInput {
  const r = logRuleResource(db, view);
  return {
    name: r.name,
    pageId: r.pageId,
    query: r.query,
    kind: r.kind,
    threshold: r.threshold,
    windowMinutes: r.windowMinutes,
    confirmMinutes: r.confirmMinutes,
    recoverMinutes: r.recoverMinutes,
    environments: r.environments,
    enabled: r.enabled,
    routing: {
      ownRouting: r.ownRouting,
      repeatMinutes: r.repeatMinutes,
      groupMinutes: r.groupMinutes,
      destinationIds: r.destinationIds,
      memberIds: r.memberIds,
    },
    paging: r.paging,
  };
}

/** A body's rule fields over `base`; the types checked here, the rest by cleanLogRule. */
function readLogRule(body: Args, base: LogRuleInput): LogRuleInput {
  const r = base.routing;
  return {
    name: given(body, "name", bodyText, base.name),
    pageId: given(body, "pageId", bodyText, base.pageId),
    enabled: given(body, "enabled", flag, base.enabled),
    query: given(body, "query", bodyText, base.query),
    kind: given(body, "kind", bodyText, base.kind) as LogAlertKind,
    threshold: given(body, "threshold", whole, base.threshold),
    windowMinutes: given(body, "windowMinutes", whole, base.windowMinutes),
    confirmMinutes: given(body, "confirmMinutes", whole, base.confirmMinutes),
    recoverMinutes: given(body, "recoverMinutes", whole, base.recoverMinutes),
    environments: given(body, "environments", texts, base.environments),
    routing: {
      ownRouting: given(body, "ownRouting", flag, r.ownRouting),
      repeatMinutes: given(body, "repeatMinutes", whole, r.repeatMinutes),
      groupMinutes: given(body, "groupMinutes", whole, r.groupMinutes ?? 0),
      destinationIds: given(body, "destinationIds", texts, r.destinationIds),
      memberIds: given(body, "memberIds", texts, r.memberIds),
    },
    paging: given(body, "paging", bodyText, base.paging),
  };
}

/** A rule of the app the key reaches, on a page it reaches. */
function reachedLogRule(
  db: Db,
  caller: Caller,
  a: App,
  ruleId: string,
): LogRuleView {
  const view = appLogRule(db, a.id, ruleId);
  if (!view || !ruleReaches(caller, a, view.page.id)) throw noSuchLogRule();
  return view;
}

const logRuleTarget = (view: LogRuleView) => ({
  type: "log-alert-rule",
  id: view.rule.id,
  label: view.source.name,
});

/** The app's log alert rules on pages the key reaches, newest first. */
export function listLogAlerts(
  db: Db,
  caller: Caller,
  ref: string,
  query: { limit?: unknown; cursor?: unknown },
) {
  const a = logRulesApp(db, caller, ref, false);
  const { items, cursor } = listPage(
    appLogRules(db, a.id).filter((v) => ruleReaches(caller, a, v.page.id)),
    (v) => ({ at: v.rule.createdAt, id: v.rule.id }),
    query,
  );
  return { logAlerts: items.map((v) => logRuleResource(db, v)), cursor };
}

export function getLogAlert(
  db: Db,
  caller: Caller,
  ref: string,
  ruleId: string,
) {
  const a = logRulesApp(db, caller, ref, false);
  return {
    logAlert: logRuleResource(db, reachedLogRule(db, caller, a, ruleId)),
  };
}

/**
 * Makes a log alert rule: at least 10 matching lines in 5 minutes, to the
 * page's destinations, unless the body says otherwise. The page is the
 * body's, else the app's, else the key's, else the app's project's
 * on-call (defaultRulePage).
 */
export async function createLogAlert(
  db: Db,
  caller: Caller,
  request: Request | null,
  ref: string,
  body: Args,
  now: number,
) {
  const a = logRulesApp(db, caller, ref, true);
  const pageId =
    body.pageId === undefined
      ? defaultRulePage(caller, a)
      : bodyText(body.pageId, "pageId");
  if (!pageId) throw bad("pageId: the page whose on-call takes the alerts.");
  const input = readLogRule(body, defaultLogRuleInput(pageId));
  checkRuleRefs(db, caller, a, input);
  const refused = await searchRefusal(clickhouse(), input.query);
  if (refused) throw bad(refused);
  const made = createLogRule(db, a, input, now);
  if ("error" in made) throw bad(made.error);
  auditKey(
    caller,
    request,
    "log-rule.created",
    logRuleTarget(made.view),
    a.name,
  );
  return { logAlert: logRuleResource(db, made.view) };
}

/** Changes a log alert rule; what the body leaves out stays as it is. */
export async function updateLogAlert(
  db: Db,
  caller: Caller,
  request: Request | null,
  ref: string,
  ruleId: string,
  body: Args,
  now: number,
) {
  const a = logRulesApp(db, caller, ref, true);
  const view = reachedLogRule(db, caller, a, ruleId);
  const input = readLogRule(body, logInputOf(db, view));
  checkRuleRefs(db, caller, a, input);
  const refused = await searchRefusal(clickhouse(), input.query);
  if (refused) throw bad(refused);
  const problem = updateLogRule(db, a, view, input, now);
  if (problem) throw bad(problem);
  const after = appLogRule(db, a.id, view.rule.id);
  if (!after) throw noSuchLogRule();
  auditKey(caller, request, "log-rule.changed", logRuleTarget(after), a.name);
  return { logAlert: logRuleResource(db, after) };
}

/**
 * Removes a log alert rule and resolves its open alert. Without confirm,
 * says so and changes nothing.
 */
export function removeLogAlert(
  db: Db,
  caller: Caller,
  request: Request | null,
  ref: string,
  ruleId: string,
  confirm: boolean,
  now: number,
) {
  const a = logRulesApp(db, caller, ref, true);
  const view = reachedLogRule(db, caller, a, ruleId);
  if (!confirm) {
    const open =
      db
        .select({ n: count() })
        .from(alertTable)
        .where(
          and(
            eq(alertTable.scope, view.source.id),
            isNull(alertTable.resolvedAt),
          ),
        )
        .get()?.n ?? 0;
    const alerts = open === 1 ? "its open alert" : `its ${open} open alerts`;
    return {
      done: false,
      confirm: true,
      summary: `Removing the rule ${view.source.name} resolves ${alerts}. Send "confirm": true to go ahead.`,
      logAlert: logRuleResource(db, view),
      openAlerts: open,
    };
  }
  const shown = logRuleResource(db, view);
  const resolved = removeLogRule(db, view, now);
  auditKey(caller, request, "log-rule.removed", logRuleTarget(view), a.name);
  return { done: true, removed: shown, resolvedAlerts: resolved };
}
