import { createHash } from "node:crypto";
import { and, count, eq, inArray, isNull } from "drizzle-orm";
import { getDrizzle, type Db } from "@/db";
import {
  alert as alertTable,
  alertDestination,
  app as appTable,
  issue,
  statusPage,
  type App,
  type AppKey,
} from "@/db/schema";
import { onCallPageFound, projectOnCallPage } from "./on-call-page";
import { visiblePage } from "./page-visibility";
import { PROJECT_ON_CALL } from "./rule-page";
import { ApiError, readJson, requireWrite, type Caller } from "./api";
import { keyReachesPage } from "./api-keys";
import { appResource, keyApp, writableApp } from "./api-schema";
import {
  addKey,
  appKeys,
  createApp,
  deleteApp,
  dsnFor,
  liveKey,
  revokeKey,
  setKeyProtection,
  updateApp,
  type KeyProtection,
} from "./apps";
import { auditKey } from "./audit";
import { keyProtectionDetail } from "./dsn-protection";
import { wantKeyPush } from "./errors-sync";
import {
  appRule,
  appRules,
  createRule,
  defaultRuleInput,
  defaultRuleWithApp,
  removeAppRules,
  removeRule,
  ruleCategories,
  ruleEnvironments,
  ruleSummary,
  ruleTags,
  updateRule,
  type RuleInput,
  type RuleView,
} from "./issue-alerts";
import { removeAppLogRules } from "./log-alerts";
import { onCallOn, sourceTicks } from "./on-call";
import { moveApp, teamProject } from "./projects";
import { inTeam } from "./schedules";

/**
 * Apps, their DSN keys and their issue alert rules in the REST API and the
 * keyed MCP endpoint, so both answer the same. The
 * checks are the dashboard's: alert rules need on-call, and every change needs a key that
 * writes, which only the team's owner and admins can make. Removals answer
 * with what they would do unless the call says "confirm": true.
 */

export const iso = (ms: number | null) =>
  ms === null ? null : new Date(ms).toISOString();

const bad = (message: string) => new ApiError(400, message, "bad_request");

// ---------------------------------------------------------------------------
// Lists: newest first, a page at a time.

export const LIST_LIMIT = 25;
export const LIST_MAX = 100;

/** A list's `limit` from a query string or a tool's argument: 1 to 100, 25 when left out. */
export function listLimit(value: unknown): number {
  if (value === undefined || value === null || value === "") return LIST_LIMIT;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(n) || n < 1 || n > LIST_MAX)
    throw bad(`limit is a whole number from 1 to ${LIST_MAX}.`);
  return n;
}

export interface Mark {
  at: number;
  id: string;
}

export function readCursor(value: unknown): Mark | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw bad("cursor is the one a list gave.");
  try {
    const parsed = JSON.parse(
      Buffer.from(value, "base64url").toString("utf8"),
    ) as unknown;
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "number" &&
      typeof parsed[1] === "string"
    )
      return { at: parsed[0], id: parsed[1] };
  } catch {
    // Falls through to the refusal.
  }
  throw bad("cursor is the one a list gave.");
}

export const writeCursor = (m: Mark) =>
  Buffer.from(JSON.stringify([m.at, m.id])).toString("base64url");

/**
 * One page of a list, newest first: `markOf` gives each item's time and
 * id, which order it. The cursor names the last item sent; null when
 * nothing is left.
 */
export function listPage<T>(
  items: T[],
  markOf: (item: T) => Mark,
  query: { limit?: unknown; cursor?: unknown },
): { items: T[]; cursor: string | null } {
  const limit = listLimit(query.limit);
  const after = readCursor(query.cursor);
  const sorted = items
    .map((item) => ({ item, mark: markOf(item) }))
    .sort((a, b) =>
      b.mark.at !== a.mark.at
        ? b.mark.at - a.mark.at
        : b.mark.id < a.mark.id
          ? -1
          : b.mark.id > a.mark.id
            ? 1
            : 0,
    );
  const rest = after
    ? sorted.filter(
        ({ mark }) =>
          mark.at < after.at || (mark.at === after.at && mark.id < after.id),
      )
    : sorted;
  const page = rest.slice(0, limit);
  return {
    items: page.map((p) => p.item),
    cursor:
      rest.length > limit ? writeCursor(page[page.length - 1].mark) : null,
  };
}

/** A list's limit and cursor from a request's query string. */
export function listQuery(request: Request): {
  limit: string | null;
  cursor: string | null;
} {
  const q = new URL(request.url).searchParams;
  return { limit: q.get("limit"), cursor: q.get("cursor") };
}

// ---------------------------------------------------------------------------
// Confirm, and the fields of a body.

/** `confirm` from a body or a tool: true goes ahead; left out, it does not. */
export function confirmed(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (value === true || value === "true" || value === "1") return true;
  if (value === false || value === "false" || value === "0") return false;
  throw bad("confirm is true or false.");
}

/** A removal's confirm: ?confirm=true, or "confirm": true in the body. */
export async function confirmOf(request: Request): Promise<boolean> {
  const asked = new URL(request.url).searchParams.get("confirm");
  if (asked !== null) return confirmed(asked);
  return confirmed((await readJson(request)).confirm);
}

export function text(value: unknown, field: string): string {
  if (typeof value !== "string") throw bad(`${field} is a string.`);
  return value;
}

export function textOrNull(value: unknown, field: string): string | null {
  if (value === null) return null;
  if (typeof value !== "string") throw bad(`${field} is a string or null.`);
  return value.trim() === "" ? null : value;
}

export function flag(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw bad(`${field} is true or false.`);
  return value;
}

export function whole(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value))
    throw bad(`${field} is a whole number.`);
  return value;
}

export function texts(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string"))
    throw bad(`${field} is a list of strings.`);
  return value as string[];
}

/** A field when the body has it, else what it was. */
export function given<T>(
  body: Record<string, unknown>,
  field: string,
  read: (value: unknown, field: string) => T,
  fallback: T,
): T {
  return body[field] === undefined ? fallback : read(body[field], field);
}

/**
 * Whether a rule of app `a` on a page is within reach: a key held to a
 * page reaches only it, and a token held to one app only that app's page
 * and its project's on-call (src/lib/rule-page.ts).
 */
export function ruleReaches(caller: Caller, a: App, pageId: string): boolean {
  const db = getDrizzle();
  const ownOnCall =
    pageId === PROJECT_ON_CALL ||
    (a.projectId !== null && projectOnCallPage(db, a.projectId)?.id === pageId);
  if (caller.oauth?.appId) {
    if (a.pageId === pageId) return true;
    if (!ownOnCall || a.projectId === null) return false;
    // The project's on-call may be one of its status pages: a token held
    // to one app reaches that only when it is the app's own page.
    const found = onCallPageFound(db, a.teamId, a.projectId);
    return !found || found.internal || found.id === a.pageId;
  }
  if (pageId === PROJECT_ON_CALL) return caller.key.pageId === null;
  return keyReachesPage(caller.key, pageId);
}

/**
 * The page a new rule of the app opens alerts on when the body names none:
 * the app's page, else the key's, else the app's project's on-call, made
 * with the rule when the project has no status page. Null for an app in no
 * project and on no page.
 */
export function defaultRulePage(caller: Caller, a: App): string | null {
  return (
    a.pageId ?? caller.key.pageId ?? (a.projectId ? PROJECT_ON_CALL : null)
  );
}

/** Pages are named by the key's reach: a key held to a page names only it. */
function reachablePage(caller: Caller, a: App, pageId: string): void {
  if (!ruleReaches(caller, a, pageId))
    throw bad("Pick a page this key reaches.");
}

// ---------------------------------------------------------------------------
// Apps.

/**
 * An app as one call sends it: what the list says, its DSN and when it last
 * heard. The DSN lets its holder send events, so only a caller that writes
 * is given it; anyone else gets null, as a monitor's pingUrl does.
 */
export function appDetail(db: Db, caller: Caller, a: App) {
  const live = caller.write ? liveKey(db, a.id) : undefined;
  return {
    ...appResource(a),
    dsn: live ? dsnFor(a, live.key) : null,
    firstEventAt: iso(a.firstEventAt),
    lastEventAt: iso(a.lastEventAt),
  };
}

/** A DSN key as one call sends it; the key and its DSN only to a caller that writes. */
export function keyResource(caller: Caller, a: App, k: AppKey) {
  return {
    key: caller.write ? k.key : null,
    label: k.label,
    dsn: caller.write ? dsnFor(a, k.key) : null,
    allowedWebsites: k.allowedOrigins,
    ratePerMinute: k.ratePerMinute,
    createdAt: new Date(k.createdAt).toISOString(),
    revokedAt: iso(k.revokedAt),
  };
}

const appTarget = (a: Pick<App, "id" | "name">) => ({
  type: "app",
  id: a.id,
  label: a.name,
});

function freshApp(db: Db, id: string): App {
  const row = db.select().from(appTable).where(eq(appTable.id, id)).get();
  if (!row) throw new ApiError(404, "No such app for this key.", "not_found");
  return row;
}

export function getApp(db: Db, caller: Caller, ref: string) {
  return { app: appDetail(db, caller, keyApp(db, caller, ref)) };
}

/**
 * Makes an app with its first key. A key held to a page puts the app on
 * that page; any other key may name one of the team's pages, or none. The
 * app goes in the project asked for, else its page's, else a new one.
 */
export function createAppFor(
  db: Db,
  caller: Caller,
  request: Request | null,
  body: Record<string, unknown>,
  now: number,
) {
  requireWrite(caller);
  if (caller.oauth?.appId)
    throw bad("This token is held to one app; it makes no others.");
  const name = text(body.name ?? "", "name");
  const platform = given(body, "platform", textOrNull, null);
  const pageId = given(body, "pageId", textOrNull, caller.key.pageId);
  if (caller.key.pageId !== null && pageId !== caller.key.pageId)
    throw bad("This key reaches one page; the app goes on it.");
  const projectId = given(body, "projectId", textOrNull, null);
  const repository = given(body, "repository", textOrNull, null);
  const made = createApp(
    db,
    caller.userId,
    { name, platform, pageId, projectId, repository },
    now,
  );
  if ("error" in made) throw bad(made.error);
  defaultRuleWithApp(db, made.app, now);
  auditKey(caller, request, "app.created", appTarget(made.app));
  wantKeyPush();
  const key = appKeys(db, made.app.id)[0];
  return {
    app: appDetail(db, caller, made.app),
    key: keyResource(caller, made.app, key),
  };
}

/**
 * Changes an app's name, slug, platform, page, project, share of the team's
 * monthly errors or repository; what is left out stays.
 */
export function updateAppFor(
  db: Db,
  caller: Caller,
  request: Request | null,
  ref: string,
  body: Record<string, unknown>,
) {
  const a = writableApp(db, caller, ref);
  const pageId = given(body, "pageId", textOrNull, a.pageId);
  if (pageId !== a.pageId && caller.key.pageId !== null)
    throw bad("This key reaches one page; the app stays on it.");
  if (pageId !== a.pageId && caller.oauth?.appId)
    throw bad("This token reaches no page; the app stays where it is.");
  const projectId = given(body, "projectId", text, a.projectId ?? "");
  if (projectId !== (a.projectId ?? "")) {
    if (caller.key.pageId !== null)
      throw bad("This key reaches one page; the app stays in its project.");
    if (caller.oauth?.appId)
      throw bad("This token reaches one app; it stays in its project.");
    if (!teamProject(db, caller.userId, projectId))
      throw bad("Pick one of the team's projects.");
  }
  // A page in another project takes the app along, as putting an app on a
  // page did before projects: the call names where the app shows, and an
  // app shows in its page's project.
  let target = projectId !== (a.projectId ?? "") ? projectId : null;
  if (
    target === null &&
    body.projectId === undefined &&
    pageId !== null &&
    pageId !== a.pageId
  ) {
    const page = db
      .select({ projectId: statusPage.projectId })
      .from(statusPage)
      .where(
        and(
          eq(statusPage.id, pageId),
          eq(statusPage.userId, caller.userId),
          visiblePage,
        ),
      )
      .get();
    if (page?.projectId && page.projectId !== a.projectId)
      target = page.projectId;
  }
  // The move first, then the rest against the app as it then is; both or
  // neither. A move keeps the app's page only if it is in the project too,
  // so a call that names no page leaves that as the move left it.
  db.transaction((tx) => {
    let row = a;
    if (target !== null) {
      const moved = moveApp(tx, caller.userId, a.id, target);
      if ("error" in moved) throw bad(moved.error);
      row = freshApp(tx, a.id);
    }
    const problem = updateApp(tx, row, {
      name: given(body, "name", text, a.name),
      slug: given(body, "slug", text, a.slug),
      platform: given(body, "platform", textOrNull, a.platform),
      pageId: body.pageId === undefined ? row.pageId : pageId,
      errorsShare: given(body, "errorsShare", whole, a.errorsShare),
      repository: given(body, "repository", textOrNull, a.repository),
    });
    if (problem) throw bad(problem);
  });
  const after = freshApp(db, a.id);
  auditKey(caller, request, "app.changed", appTarget(after));
  wantKeyPush();
  return { app: appDetail(db, caller, after) };
}

/**
 * Removes an app with its keys, alert rules and issues; without confirm,
 * says what would go and changes nothing.
 */
export function removeAppFor(
  db: Db,
  caller: Caller,
  request: Request | null,
  ref: string,
  confirm: boolean,
  now: number,
) {
  const a = writableApp(db, caller, ref);
  if (!confirm) {
    const keys = appKeys(db, a.id).filter((k) => k.revokedAt === null).length;
    const rules = appRules(db, a.id).length;
    const issues =
      db.select({ n: count() }).from(issue).where(eq(issue.appId, a.id)).get()
        ?.n ?? 0;
    return {
      done: false,
      confirm: true,
      summary: `Removing ${a.name} removes its ${plural(keys, "key")}, ${plural(rules, "alert rule")} and ${plural(issues, "issue")}. Its rules' open alerts are resolved. Send "confirm": true to go ahead.`,
      app: appResource(a),
      keys,
      alertRules: rules,
      issues,
    };
  }
  // Its rules' open alerts are resolved while the rules can still be read.
  removeAppRules(db, a.id, now);
  removeAppLogRules(db, a.id, now);
  deleteApp(db, a);
  auditKey(caller, request, "app.removed", appTarget(a));
  wantKeyPush();
  return { done: true, removed: appResource(a) };
}

export function plural(n: number, word: string): string {
  return `${n.toLocaleString("en")} ${word}${n === 1 ? "" : "s"}`;
}

// Keys

export function listAppKeys(
  db: Db,
  caller: Caller,
  ref: string,
  query: { limit?: unknown; cursor?: unknown },
) {
  const a = keyApp(db, caller, ref);
  const { items, cursor } = listPage(
    appKeys(db, a.id),
    // A cursor can be read, so it names a key by its hash, not the key.
    (k) => ({
      at: k.createdAt,
      id: createHash("sha256").update(k.key).digest("hex").slice(0, 16),
    }),
    query,
  );
  return { keys: items.map((k) => keyResource(caller, a, k)), cursor };
}

export function addAppKey(
  db: Db,
  caller: Caller,
  request: Request | null,
  ref: string,
  body: Record<string, unknown>,
  now: number,
) {
  const a = writableApp(db, caller, ref);
  const made = addKey(
    db,
    a,
    given(body, "label", text, ""),
    now,
    protectionOf(body),
  );
  if ("error" in made) throw bad(made.error);
  auditKey(caller, request, "app.key", appTarget(a), keyProtectionDetail(made));
  wantKeyPush();
  return { key: keyResource(caller, a, made) };
}

/** A body's allowedWebsites (a list of host names) and ratePerMinute; what it leaves out stays out. */
function protectionOf(body: Record<string, unknown>): KeyProtection {
  return {
    allowedWebsites:
      body.allowedWebsites === undefined
        ? undefined
        : texts(body.allowedWebsites, "allowedWebsites"),
    ratePerMinute:
      body.ratePerMinute === undefined
        ? undefined
        : whole(body.ratePerMinute, "ratePerMinute"),
  };
}

/**
 * Changes a live key's allowed websites and events a minute; what the
 * body leaves out stays. Intake hears with the next key push.
 */
export function updateAppKey(
  db: Db,
  caller: Caller,
  request: Request | null,
  ref: string,
  keyRef: string,
  body: Record<string, unknown>,
) {
  const a = writableApp(db, caller, ref);
  const k = appKeys(db, a.id).find(
    (x) => x.key === keyRef.trim().toLowerCase(),
  );
  if (!k) throw new ApiError(404, "No such key on this app.", "not_found");
  if (k.revokedAt !== null)
    throw new ApiError(409, "That key is revoked.", "conflict");
  const done = setKeyProtection(db, a, k.key, protectionOf(body));
  if ("error" in done) throw bad(done.error);
  auditKey(
    caller,
    request,
    "app.key-protection",
    appTarget(a),
    keyProtectionDetail(done),
  );
  wantKeyPush();
  return { key: keyResource(caller, a, done) };
}

/**
 * Revokes a key: intake refuses what is sent with it from then on. Without
 * confirm, says so and changes nothing. The last live key stays.
 */
export function revokeAppKey(
  db: Db,
  caller: Caller,
  request: Request | null,
  ref: string,
  keyRef: string,
  confirm: boolean,
  now: number,
) {
  const a = writableApp(db, caller, ref);
  const keys = appKeys(db, a.id);
  const k = keys.find((x) => x.key === keyRef.trim().toLowerCase());
  if (!k) throw new ApiError(404, "No such key on this app.", "not_found");
  if (k.revokedAt !== null)
    throw new ApiError(409, "That key is revoked already.", "conflict");
  if (keys.filter((x) => x.revokedAt === null).length === 1)
    throw new ApiError(
      409,
      "Add another key before revoking the last.",
      "conflict",
    );
  if (!confirm)
    return {
      done: false,
      confirm: true,
      summary: `Revoking the key ${k.label} makes intake refuse events sent with it. Send "confirm": true to go ahead.`,
      key: keyResource(caller, a, k),
    };
  const problem = revokeKey(db, a, k.key, now);
  if (problem) throw new ApiError(409, problem, "conflict");
  auditKey(caller, request, "app.key-revoked", appTarget(a));
  wantKeyPush();
  return { done: true, key: keyResource(caller, a, { ...k, revokedAt: now }) };
}

// ---------------------------------------------------------------------------
// Issue alert rules: on-call alerts, so only for teams with on-call.

const NO_ON_CALL = () =>
  new ApiError(404, "On-call is not on for this account.", "not_found");
const noSuchRule = () =>
  new ApiError(404, "No such alert rule on this app.", "not_found");

/** The app for a rule call: errors and on-call first, then write, then the app. */
function rulesApp(db: Db, caller: Caller, ref: string, write: boolean): App {
  if (!onCallOn()) throw NO_ON_CALL();
  return write ? writableApp(db, caller, ref) : keyApp(db, caller, ref);
}

/** A rule as the API sends it, and as PATCH takes it back. */
export function ruleResource(db: Db, view: RuleView) {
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
    onNew: rule.onNew,
    onRegressed: rule.onRegressed,
    onEscalating: rule.onEscalating,
    eventCount: rule.eventCount,
    eventMinutes: rule.eventMinutes,
    minPriority: rule.minPriority,
    minLevel: rule.minLevel,
    environments: ruleEnvironments(rule),
    release: rule.release,
    tags: ruleTags(rule).map(([key, value]) => ({ key, value })),
    categories: ruleCategories(rule),
    throttle: rule.throttle,
    ownRouting: source.ownRouting,
    repeatMinutes: source.repeatMinutes,
    groupMinutes: source.groupMinutes,
    destinationIds: ticks.destinationIds,
    memberIds: ticks.memberIds,
    paging:
      source.paging === "own"
        ? (source.escalationPolicyId ?? "none")
        : source.paging,
    summary: ruleSummary(rule),
    createdAt: new Date(rule.createdAt).toISOString(),
    lastFiredAt: iso(rule.lastFiredAt),
  };
}

/** A rule as it stands, as input: what PATCH starts from. */
function inputOf(db: Db, view: RuleView): RuleInput {
  const r = ruleResource(db, view);
  return {
    name: r.name,
    pageId: r.pageId,
    onNew: r.onNew,
    onRegressed: r.onRegressed,
    onEscalating: r.onEscalating,
    eventCount: r.eventCount,
    eventMinutes: r.eventMinutes,
    minPriority: r.minPriority,
    minLevel: r.minLevel,
    environments: r.environments,
    release: r.release,
    tags: r.tags.map((t) => [t.key, t.value]),
    categories: r.categories,
    throttle: r.throttle,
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

/** tags as [{key, value}] or {key: value}. */
function tagsOf(value: unknown, field: string): Array<[string, string]> {
  if (Array.isArray(value)) {
    return value.map((t) => {
      const x = (t ?? {}) as Record<string, unknown>;
      if (typeof x.key !== "string" || typeof x.value !== "string")
        throw bad(`${field} is a list of {key, value}.`);
      return [x.key, x.value];
    });
  }
  if (typeof value === "object" && value !== null)
    return Object.entries(value).map(([k, v]) => {
      if (typeof v !== "string") throw bad(`${field}: each value is a string.`);
      return [k, v];
    });
  throw bad(`${field} is a list of {key, value}.`);
}

/** A body's rule fields over `base`; the types checked here, the rest by cleanRule. */
function readRule(body: Record<string, unknown>, base: RuleInput): RuleInput {
  const r = base.routing;
  return {
    name: given(body, "name", text, base.name),
    pageId: given(body, "pageId", text, base.pageId),
    enabled: given(body, "enabled", flag, base.enabled),
    onNew: given(body, "onNew", flag, base.onNew),
    onRegressed: given(body, "onRegressed", flag, base.onRegressed),
    onEscalating: given(body, "onEscalating", flag, base.onEscalating),
    eventCount: given(body, "eventCount", whole, base.eventCount),
    eventMinutes: given(body, "eventMinutes", whole, base.eventMinutes),
    minPriority: given(
      body,
      "minPriority",
      text,
      base.minPriority,
    ) as RuleInput["minPriority"],
    minLevel: given(body, "minLevel", textOrNull, base.minLevel),
    environments: given(body, "environments", texts, base.environments),
    release: given(body, "release", textOrNull, base.release),
    tags: given(body, "tags", tagsOf, base.tags),
    categories: given(body, "categories", texts, base.categories),
    throttle: given(
      body,
      "throttle",
      text,
      base.throttle,
    ) as RuleInput["throttle"],
    routing: {
      ownRouting: given(body, "ownRouting", flag, r.ownRouting),
      repeatMinutes: given(body, "repeatMinutes", whole, r.repeatMinutes),
      groupMinutes: given(body, "groupMinutes", whole, r.groupMinutes ?? 0),
      destinationIds: given(body, "destinationIds", texts, r.destinationIds),
      memberIds: given(body, "memberIds", texts, r.memberIds),
    },
    paging: given(body, "paging", text, base.paging),
  };
}

/**
 * The page, the destinations and the people a rule names, checked against
 * the key's reach and the team: the dashboard drops what is not the
 * team's, the API says so instead.
 */
export function checkRuleRefs(
  db: Db,
  caller: Caller,
  a: App,
  input: Pick<RuleInput, "pageId" | "routing">,
): void {
  reachablePage(caller, a, input.pageId);
  const destinations = [...new Set(input.routing.destinationIds)];
  if (
    destinations.length > 0 &&
    db
      .select({ id: alertDestination.id })
      .from(alertDestination)
      .where(
        and(
          eq(alertDestination.userId, caller.userId),
          inArray(alertDestination.id, destinations),
        ),
      )
      .all().length !== destinations.length
  )
    throw bad("destinationIds: pick the team's alert destinations.");
  const people = [...new Set(input.routing.memberIds)];
  if (inTeam(db, caller.userId, people).size !== people.length)
    throw bad("memberIds: pick people in the team.");
}

/** A rule of the app the key reaches, on a page it reaches. */
function reachedRule(db: Db, caller: Caller, a: App, ruleId: string): RuleView {
  const view = appRule(db, a.id, ruleId);
  if (!view || !ruleReaches(caller, a, view.page.id)) throw noSuchRule();
  return view;
}

const ruleTarget = (view: RuleView) => ({
  type: "issue-alert-rule",
  id: view.rule.id,
  label: view.source.name,
});

export function listAlertRules(
  db: Db,
  caller: Caller,
  ref: string,
  query: { limit?: unknown; cursor?: unknown },
) {
  const a = rulesApp(db, caller, ref, false);
  const { items, cursor } = listPage(
    appRules(db, a.id).filter((v) => ruleReaches(caller, a, v.page.id)),
    (v) => ({ at: v.rule.createdAt, id: v.rule.id }),
    query,
  );
  return { alertRules: items.map((v) => ruleResource(db, v)), cursor };
}

export function getAlertRule(
  db: Db,
  caller: Caller,
  ref: string,
  ruleId: string,
) {
  const a = rulesApp(db, caller, ref, false);
  return { alertRule: ruleResource(db, reachedRule(db, caller, a, ruleId)) };
}

/**
 * Makes a rule: new and regressed high-priority issues, once per release,
 * to the page's destinations, unless the body says otherwise. The page is
 * the body's, else the app's, else the key's, else the app's project's
 * on-call (defaultRulePage).
 */
export function createAlertRule(
  db: Db,
  caller: Caller,
  request: Request | null,
  ref: string,
  body: Record<string, unknown>,
  now: number,
) {
  const a = rulesApp(db, caller, ref, true);
  const pageId =
    body.pageId === undefined
      ? defaultRulePage(caller, a)
      : text(body.pageId, "pageId");
  if (!pageId) throw bad("pageId: the page whose on-call takes the alerts.");
  const input = readRule(body, defaultRuleInput(pageId));
  checkRuleRefs(db, caller, a, input);
  const made = createRule(db, a, input, now);
  if ("error" in made) throw bad(made.error);
  auditKey(caller, request, "rule.created", ruleTarget(made.view), a.name);
  return { alertRule: ruleResource(db, made.view) };
}

/** Changes a rule; what the body leaves out stays as it is. */
export function updateAlertRule(
  db: Db,
  caller: Caller,
  request: Request | null,
  ref: string,
  ruleId: string,
  body: Record<string, unknown>,
) {
  const a = rulesApp(db, caller, ref, true);
  const view = reachedRule(db, caller, a, ruleId);
  const input = readRule(body, inputOf(db, view));
  checkRuleRefs(db, caller, a, input);
  const problem = updateRule(db, a, view, input);
  if (problem) throw bad(problem);
  const after = appRule(db, a.id, view.rule.id);
  if (!after) throw noSuchRule();
  auditKey(caller, request, "rule.changed", ruleTarget(after), a.name);
  return { alertRule: ruleResource(db, after) };
}

/**
 * Removes a rule: its open alerts are resolved and their issues stay as
 * they are. Without confirm, says so and changes nothing.
 */
export function removeAlertRule(
  db: Db,
  caller: Caller,
  request: Request | null,
  ref: string,
  ruleId: string,
  confirm: boolean,
  now: number,
) {
  const a = rulesApp(db, caller, ref, true);
  const view = reachedRule(db, caller, a, ruleId);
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
    return {
      done: false,
      confirm: true,
      summary: `Removing the rule ${view.source.name} resolves its ${plural(open, "open alert")}; their issues stay as they are. Send "confirm": true to go ahead.`,
      alertRule: ruleResource(db, view),
      openAlerts: open,
    };
  }
  const shown = ruleResource(db, view);
  const resolved = removeRule(db, view, now);
  auditKey(caller, request, "rule.removed", ruleTarget(view), a.name);
  return { done: true, removed: shown, resolvedAlerts: resolved };
}
