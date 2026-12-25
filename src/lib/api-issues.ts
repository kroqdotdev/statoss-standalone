import { and, desc, eq, inArray, lt, or } from "drizzle-orm";
import type { Db } from "@/db";
import {
  artifactBundle,
  appRelease,
  issue as issueTable,
  issueHash,
  ISSUE_PRIORITIES,
  ISSUE_STATUSES,
  user,
  type App,
  type AppRelease,
  type ArtifactBundle,
  type Issue,
  type IssuePriority,
} from "@/db/schema";
import type {
  StoredBreadcrumb,
  StoredEvent,
  StoredFrame,
} from "../../intake/event";
import {
  ApiError,
  deployResource,
  requireWrite,
  stringList,
  type Caller,
} from "./api";
import { confirmed } from "./api-apps";
import { appResource } from "./api-schema";
import {
  SchemaLookup,
  appSchema,
  type CategoryView,
  type LevelView,
} from "./app-schema";
import { alertActor, auditKey } from "./audit";
import { clickhouse, type ChClient } from "./clickhouse";
import { env } from "./env";
import {
  EXPLORE_SEARCH_MAX,
  fieldCount,
  fieldFilter,
  perApp,
  readExploreSearch,
} from "./explore-search";
import { encodeEventCursor, readEventCursor } from "./explore-view";
import { DEFAULT_RANGE, RANGES, rangeMs, type Range } from "./filters";
import { resolveIssueAlerts } from "./issue-alerts";
import {
  dashedId,
  eventIdOf,
  exploreEvents,
  findEvent,
  tagSummaries,
  type EventRef,
} from "./issue-events";
import {
  addComment,
  changeIssues,
  hashStats,
  issueActivityLines,
  issueHashes,
  ISSUE_SORTS,
  LIST_TABS,
  listIssues,
  mergeIssues,
  shortId,
  teamIssue,
  teamLookups,
  type IssueChange,
  type IssueSort,
  type IssueTab,
} from "./issues";
import {
  listReleases,
  newestRelease,
  releaseDeploy,
  releaseIssues,
  teamRelease,
  type ReleaseListRow,
} from "./releases";
import { FIELDS_MAX, schemaSql, type FieldFilter } from "./schema-sql";
import { rulesByNum } from "./schema-sync";
import { callerApps } from "./sentry-api";
import { teamMembers } from "./teams";

/**
 * Issues, events, releases and source map bundles in the REST API and the
 * keyed MCP endpoint, so both answer the same. Every
 * call takes its arguments as one object: the MCP's as given, the REST
 * query's as queryArgs reads it.
 */

const iso = (ms: number | null | undefined) =>
  ms === null || ms === undefined ? null : new Date(ms).toISOString();

export type Args = Record<string, unknown>;

/** A REST query as arguments: a name given twice is a list. */
export function queryArgs(url: URL): Args {
  const out: Args = {};
  for (const key of new Set(url.searchParams.keys())) {
    const all = url.searchParams.getAll(key);
    out[key] = all.length > 1 ? all : all[0];
  }
  return out;
}

const bad = (message: string) => new ApiError(400, message, "bad_request");
const notFound = (message: string) => new ApiError(404, message, "not_found");
const noSuchApp = () => notFound("No such app for this key.");
const noSuchIssue = () => notFound("No such issue for this key.");

/** The person an API key acts for: its maker, or the owner for a key from before teams. */
export function personOf(caller: Caller): string {
  return caller.key.createdBy ?? caller.userId;
}

/** Before a change's body is read: a 403 for a read key. */
export function requireErrorsWrite(caller: Caller): void {
  requireWrite(caller);
}

// Arguments

export const LIMIT_DEFAULT = 25;
export const LIMIT_MAX = 100;

/** A list's length: 1 to 100, 25 when left out. */
export function limitOf(value: unknown): number {
  if (value === undefined || value === null || value === "")
    return LIMIT_DEFAULT;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(n) || n < 1 || n > LIMIT_MAX)
    throw bad(`limit is a whole number from 1 to ${LIMIT_MAX}.`);
  return n;
}

function text(args: Args, name: string, max: number): string {
  const v = args[name];
  if (v === undefined || v === null) return "";
  if (typeof v !== "string") throw bad(`${name} is text.`);
  if (v.length > max) throw bad(`${name} is at most ${max} characters.`);
  return v;
}

/** An environment's name, or null for every one. */
function environmentOf(args: Args): string | null {
  const v = text(args, "environment", 64).trim();
  return v === "" ? null : v;
}

function rangeOf(args: Args): Range {
  const v = args.range;
  if (v === undefined || v === null || v === "") return DEFAULT_RANGE;
  if (!(RANGES as readonly string[]).includes(String(v)))
    throw bad(`range is one of ${RANGES.join(", ")}.`);
  return v as Range;
}

function oneOf<T extends string>(
  args: Args,
  name: string,
  values: readonly T[],
  fallback: T,
): T {
  const v = args[name];
  if (v === undefined || v === null || v === "") return fallback;
  if (!(values as readonly string[]).includes(String(v)))
    throw bad(`${name} is one of ${values.join(", ")}.`);
  return v as T;
}

/** Text or a list of texts, as a list: "a,b" from a query string too. */
function names(value: unknown, field: string, commas = false): string[] {
  if (value === undefined || value === null || value === "") return [];
  const list = typeof value === "string" ? [value] : value;
  if (!Array.isArray(list) || !list.every((v) => typeof v === "string"))
    throw bad(`${field} is a name or a list of names.`);
  const out = (commas ? list.flatMap((v) => v.split(",")) : list)
    .map((v) => v.trim())
    .filter((v) => v !== "");
  if (out.length > 50) throw bad(`${field} names at most 50.`);
  return out;
}

// Cursors: opaque to callers, base64url JSON here.

function encodeCursor(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function decodeCursor(value: unknown): Record<string, unknown> | null {
  if (value === undefined || value === null || value === "") return null;
  const refused = () =>
    bad("That cursor does not read: pass the one a list gave, as it was.");
  if (typeof value !== "string" || value.length > 300) throw refused();
  try {
    const parsed = JSON.parse(
      Buffer.from(value, "base64url").toString("utf8"),
    ) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
      return parsed as Record<string, unknown>;
  } catch {
    // Read as refused below.
  }
  throw refused();
}

/** Where an offset list goes on from. */
function offsetCursor(value: unknown): number {
  const c = decodeCursor(value);
  if (c === null) return 0;
  if (!Number.isInteger(c.o) || (c.o as number) < 0)
    throw bad(
      "That cursor does not read: pass the one a list gave, as it was.",
    );
  return c.o as number;
}

/** Where a newest-first list goes on from: before this time and id. */
function keysetCursor(value: unknown): { at: number; id: string } | null {
  const c = decodeCursor(value);
  if (c === null) return null;
  if (!Number.isFinite(c.t) || typeof c.i !== "string")
    throw bad(
      "That cursor does not read: pass the one a list gave, as it was.",
    );
  return { at: c.t as number, id: c.i };
}

/** Where Explore's events go on from, as Explore's own pages read it. */
function eventCursor(value: unknown): EventRef | null {
  if (value === undefined || value === null || value === "") return null;
  const c = typeof value === "string" ? readEventCursor(value) : null;
  if (!c)
    throw bad(
      "That cursor does not read: pass the one a list gave, as it was.",
    );
  return c;
}

// Apps, issues and releases the key reaches

/** The app an id or slug names among some apps. */
function among(apps: App[], ref: string): App | undefined {
  return apps.find((a) => a.id === ref) ?? apps.find((a) => a.slug === ref);
}

/**
 * The apps a call works over: `appId` (or `app`) alone when given, else
 * those `apps` names (ids or slugs), else every app the key reaches. A
 * name the key does not reach is a 404.
 */
export function argApps(db: Db, caller: Caller, args: Args): App[] {
  const reach = callerApps(db, caller);
  const one = args.appId ?? args.app;
  if (one !== undefined && one !== null && one !== "") {
    if (typeof one !== "string") throw bad("appId is an app's id or slug.");
    const a = among(reach, one);
    if (!a) throw noSuchApp();
    return [a];
  }
  const refs = names(args.apps, "apps", true);
  if (refs.length === 0) return reach;
  const out: App[] = [];
  for (const ref of refs) {
    const a = among(reach, ref);
    if (!a) throw noSuchApp();
    if (!out.includes(a)) out.push(a);
  }
  return out;
}

/** The one app `appId` (or `app`) holds a call to, or null when it names none. */
function heldTo(db: Db, caller: Caller, args: Args): App | null {
  const v = args.appId ?? args.app;
  if (v === undefined || v === null || v === "") return null;
  return argApps(db, caller, { appId: v })[0];
}

/**
 * An issue the key reaches, by its id or its short id (WEB-12), within
 * the app `appId` names when given; a 404 for anything else.
 */
export function keyIssue(
  db: Db,
  caller: Caller,
  ref: string,
  args: Args = {},
): { issue: Issue; app: App } {
  const held = heldTo(db, caller, args);
  const reach = callerApps(db, caller);
  let found = ref === "" ? undefined : teamIssue(db, caller.userId, ref);
  const short = /^(.+)-(\d{1,9})$/.exec(ref);
  if (!found && short) {
    const a = reach.find((x) => x.slug === short[1].toLowerCase());
    const it = a
      ? db
          .select()
          .from(issueTable)
          .where(
            and(
              eq(issueTable.appId, a.id),
              eq(issueTable.num, Number(short[2])),
            ),
          )
          .get()
      : undefined;
    if (a && it) found = { issue: it, app: a };
  }
  if (
    !found ||
    !reach.some((a) => a.id === found.app.id) ||
    (held !== null && held.id !== found.app.id)
  )
    throw noSuchIssue();
  return found;
}

// Resources

/** Who people are, by id. */
export function people(
  db: Db,
  ids: (string | null)[],
): Map<string, { id: string; name: string; email: string }> {
  const wanted = [...new Set(ids.filter((x): x is string => x !== null))];
  if (wanted.length === 0) return new Map();
  return new Map(
    db
      .select({ id: user.id, name: user.name, email: user.email })
      .from(user)
      .where(inArray(user.id, wanted))
      .all()
      .map((u) => [u.id, u]),
  );
}

function levelResource(l: LevelView) {
  return { key: l.key, label: l.label, color: l.color };
}

function categoryResource(c: CategoryView | null) {
  return c ? { key: c.key, label: c.label, color: c.color } : null;
}

/** A schema with nothing set: built-in levels, and values as they are. */
const NO_SCHEMA = new SchemaLookup({
  appId: "",
  version: 0,
  levels: [],
  categories: [],
  fields: [],
  rules: [],
});

interface IssueParts {
  issue: Issue;
  app: Pick<App, "id" | "name" | "slug">;
  level: LevelView;
  category: CategoryView | null;
  who: Map<string, { id: string; name: string; email: string }>;
  counts: { events: number; users: number } | null;
}

/** An issue as the API sends it; its level and category as its app's schema shows them. */
export function issueResource(p: IssueParts) {
  const it = p.issue;
  const waiting =
    it.status === "unresolved" &&
    it.resolveAfter !== null &&
    it.resolvedInRelease === null;
  const assignee = it.assigneeId
    ? (p.who.get(it.assigneeId) ?? { id: it.assigneeId, name: "", email: "" })
    : null;
  return {
    id: it.id,
    shortId: shortId(p.app.slug, it.num),
    app: { id: p.app.id, name: p.app.name, slug: p.app.slug },
    title: it.title,
    culprit: it.culprit,
    type: it.type,
    platform: it.platform,
    level: levelResource(p.level),
    category: categoryResource(p.category),
    status: it.status,
    substatus: it.status === "unresolved" ? it.substatus : null,
    priority: it.priority,
    assignee,
    firstSeen: iso(it.firstSeen),
    lastSeen: iso(it.lastSeen),
    firstRelease: it.firstRelease || null,
    lastRelease: it.lastRelease || null,
    timesSeen: it.timesSeen,
    counts: p.counts,
    resolvedAt: iso(it.resolvedAt),
    resolvedInRelease: it.resolvedInRelease,
    archivedUntil: iso(it.archivedUntil),
    resolveInNextRelease: waiting
      ? { after: it.resolveAfter || null, since: iso(it.resolveAfterAt) }
      : null,
    reviewed: it.reviewedAt !== null,
    url: `${env.appUrl}/app/issues/${it.id}`,
  };
}

export type IssueResource = ReturnType<typeof issueResource>;

/** Issues of one app as resources, without counts. */
function appIssues(db: Db, a: App, issues: Issue[]): IssueResource[] {
  const lookup = new SchemaLookup(appSchema(db, a));
  const who = people(
    db,
    issues.map((i) => i.assigneeId),
  );
  return issues.map((issue) =>
    issueResource({
      issue,
      app: a,
      level: lookup.level(issue.level),
      category: lookup.category(issue.category),
      who,
      counts: null,
    }),
  );
}

function frameResource(f: StoredFrame) {
  return {
    file: f.file,
    path: f.path || null,
    function: f.function || null,
    module: f.module || null,
    line: f.line,
    column: f.column,
    inApp: f.inApp,
    preContext: f.preContext ?? [],
    contextLine: f.contextLine ?? null,
    postContext: f.postContext ?? [],
  };
}

function breadcrumbResource(b: StoredBreadcrumb) {
  return {
    timestamp: b.timestamp || null,
    type: b.type,
    category: b.category,
    level: b.level,
    message: b.message,
    data: b.data ?? null,
  };
}

/** Breadcrumbs an issue's latest event shows: the last ones. */
export const BREADCRUMBS_SHOWN = 20;

/**
 * An event in short, for an issue: the thrown exception with its frames
 * (oldest first, the last where it was thrown) and their source lines,
 * the exceptions it was chained to, the last breadcrumbs and its tags.
 */
export function eventSummary(e: StoredEvent) {
  const exceptions = e.exceptions ?? [];
  const thrown = exceptions.at(-1) ?? null;
  return {
    id: e.eventId,
    timestamp: e.timestamp,
    received: e.received,
    level: e.level,
    platform: e.platform,
    environment: e.environment || null,
    release: e.release || null,
    transaction: e.transaction || null,
    message: e.message || null,
    handled: e.handled ?? null,
    exception: thrown
      ? {
          type: thrown.type,
          value: thrown.value,
          module: thrown.module || null,
          mechanism: thrown.mechanism?.type || null,
        }
      : null,
    chained: exceptions
      .slice(0, -1)
      .map((x) => ({ type: x.type, value: x.value })),
    frames: (thrown ? thrown.frames : (e.stacktrace ?? [])).map(frameResource),
    breadcrumbs: (e.breadcrumbs ?? [])
      .slice(-BREADCRUMBS_SHOWN)
      .map(breadcrumbResource),
    tags: e.tags ?? {},
  };
}

/** An event's row in a list. */
function eventRowResource(
  r: {
    id: string;
    at: number;
    level: string;
    category: string;
    title: string;
    culprit: string;
    environment: string;
    release: string;
  },
  a: Pick<App, "id" | "name" | "slug">,
  lookup: SchemaLookup,
  issue: { id: string; shortId: string } | null,
) {
  return {
    id: r.id,
    timestamp: iso(r.at),
    app: { id: a.id, name: a.name, slug: a.slug },
    issue,
    level: levelResource(lookup.level(r.level)),
    category: categoryResource(lookup.category(r.category)),
    title: r.title,
    culprit: r.culprit,
    environment: r.environment || null,
    release: r.release || null,
  };
}

function releaseResource(
  r: AppRelease,
  a: Pick<App, "id" | "name" | "slug">,
  counts: { newIssues: number; regressions: number; resolved: number },
) {
  return {
    id: r.id,
    app: { id: a.id, name: a.name, slug: a.slug },
    version: r.version,
    firstSeen: iso(r.firstSeen),
    lastSeen: iso(r.lastSeen),
    events: r.events,
    releasedAt: iso(r.releasedAt),
    createdAt: iso(r.createdAt),
    ...counts,
  };
}

function bundleResource(b: ArtifactBundle) {
  let debugIds: string[] = [];
  try {
    const parsed = JSON.parse(b.debugIds) as unknown;
    if (Array.isArray(parsed)) debugIds = parsed.map(String);
  } catch {
    debugIds = [];
  }
  return {
    id: b.id,
    checksum: b.checksum,
    release: b.release,
    dist: b.dist,
    maps: b.maps,
    debugIds,
    size: b.size,
    createdAt: iso(b.createdAt),
  };
}

// ClickHouse

const UNAVAILABLE = "Events are not available right now. Try again shortly.";

function needClickHouse(): ChClient {
  const ch = clickhouse();
  if (!ch) throw new ApiError(503, UNAVAILABLE, "unavailable");
  return ch;
}

/** A ClickHouse read, its failure a 503 that says nothing of the store. */
async function fromEvents<T>(what: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ApiError) throw err;
    console.error(`[api] ${what} not read`, err);
    throw new ApiError(503, UNAVAILABLE, "unavailable");
  }
}

/** The issues of an app that some of its hashes belong to, by hash. */
function issuesOfHashes(
  db: Db,
  appId: string,
  hashes: string[],
): Map<string, { id: string; num: number }> {
  const out = new Map<string, { id: string; num: number }>();
  const wanted = [...new Set(hashes)];
  for (let i = 0; i < wanted.length; i += 500)
    for (const r of db
      .select({
        hash: issueHash.groupHash,
        id: issueTable.id,
        num: issueTable.num,
      })
      .from(issueHash)
      .innerJoin(issueTable, eq(issueTable.id, issueHash.issueId))
      .where(
        and(
          eq(issueHash.appId, appId),
          inArray(issueHash.groupHash, wanted.slice(i, i + 500)),
        ),
      )
      .all())
      out.set(r.hash, { id: r.id, num: r.num });
  return out;
}

// Issues

/** The issues list, as the dashboard's: tab, sort, search, apps, environment, range. */
export async function listIssuesFor(
  db: Db,
  caller: Caller,
  args: Args,
  now: number,
) {
  const apps = argApps(db, caller, args);
  const tab = oneOf<IssueTab | "all">(args, "tab", LIST_TABS, "unresolved");
  const sort = oneOf<IssueSort>(args, "sort", ISSUE_SORTS, "last");
  const range = rangeOf(args);
  const environment = environmentOf(args);
  const q = text(args, "q", 500);
  const limit = limitOf(args.limit);
  const offset = offsetCursor(args.cursor);
  const list = await listIssues(db, clickhouse(), {
    teamId: caller.userId,
    userId: personOf(caller),
    appIds: apps.map((a) => a.id),
    env: environment,
    rangeMs: rangeMs(range),
    tab,
    sort,
    search: q,
    page: 0,
    offset,
    limit,
    now,
  });
  if (list.searchError) throw bad(list.searchError);
  if (list.statsError) console.error("[api] issue counts", list.statsError);
  const who = people(
    db,
    list.rows.map((r) => r.issue.assigneeId),
  );
  const next = offset + list.rows.length;
  return {
    issues: list.rows.map((r) =>
      issueResource({
        issue: r.issue,
        app: r.app,
        level: r.level,
        category: r.category,
        who,
        counts: r.stats
          ? { events: r.stats.events, users: r.stats.users }
          : null,
      }),
    ),
    total: list.total,
    cursor:
      list.rows.length > 0 && next < list.total
        ? encodeCursor({ o: next })
        : null,
    countsError: list.statsError ? UNAVAILABLE : null,
  };
}

function tagLabel(lookup: SchemaLookup, key: string): string {
  if (key === "statoss.category") return "Category";
  if (key === "statoss.level") return "App level";
  return lookup.field(key).label;
}

/**
 * One issue: its counts and tags over the range and environment asked,
 * its latest event in short, and its activity, newest first.
 */
export async function getIssue(
  db: Db,
  caller: Caller,
  ref: string,
  args: Args,
  now: number,
) {
  const { issue: it, app: a } = keyIssue(db, caller, ref, args);
  const range = rangeOf(args);
  const environment = environmentOf(args);
  const from = now - rangeMs(range);
  const lookup = new SchemaLookup(appSchema(db, a));
  const hashes = issueHashes(db, it.id);
  const ch = clickhouse();
  let latest: ReturnType<typeof eventSummary> | null = null;
  let counts: { events: number; users: number } | null = null;
  let tags: Array<{
    key: string;
    label: string;
    total: number;
    values: Array<{ value: string; count: number }>;
  }> = [];
  let eventsError: string | null = ch ? null : UNAVAILABLE;
  if (ch)
    try {
      const [e, t, s] = await Promise.all([
        findEvent(ch, a.num, hashes, "latest"),
        tagSummaries(ch, a.num, hashes, from),
        hashStats(ch, [a.num], hashes, environment, from, now, 1),
      ]);
      latest = e ? eventSummary(JSON.parse(e.body) as StoredEvent) : null;
      tags = t.map((x) => ({ ...x, label: tagLabel(lookup, x.key) }));
      counts = { events: 0, users: 0 };
      for (const c of s.counts.values()) {
        counts.events += c.events;
        counts.users += c.users;
      }
    } catch (err) {
      console.error("[api] issue events not read", err);
      eventsError = UNAVAILABLE;
    }
  const activity = issueActivityLines(db, it.id)
    .slice(0, 50)
    .map((l) => ({
      id: l.id,
      at: iso(l.createdAt),
      kind: l.kind,
      by: l.who,
      body:
        l.kind === "merged"
          ? l.body
              .split(",")
              .filter((n) => n !== "")
              .map((n) => shortId(a.slug, Number(n)))
              .join(", ")
          : l.body,
    }));
  return {
    ...issueResource({
      issue: it,
      app: a,
      level: lookup.level(it.level),
      category: lookup.category(it.category),
      who: people(db, [it.assigneeId]),
      counts,
    }),
    latestEvent: latest,
    tags,
    activity,
    eventsError,
  };
}

/**
 * An issue's events, newest first: in an environment, and within a range
 * when one is asked (every event kept otherwise).
 */
export async function listIssueEvents(
  db: Db,
  caller: Caller,
  ref: string,
  args: Args,
  now: number,
) {
  const { issue: it, app: a } = keyIssue(db, caller, ref, args);
  const environment = environmentOf(args);
  const from =
    args.range === undefined || args.range === null || args.range === ""
      ? 0
      : now - rangeMs(rangeOf(args));
  const limit = limitOf(args.limit);
  const before = keysetCursor(args.cursor);
  const ch = needClickHouse();
  const hashes = issueHashes(db, it.id);
  if (hashes.length === 0) return { events: [], cursor: null };
  const s = schemaSql(rulesByNum(db, [a.num]));
  const rows = await fromEvents("issue events", () =>
    ch.query<{
      id: string;
      at: string;
      lvl: string;
      cat: string;
      title: string;
      culprit: string;
      environment: string;
      release: string;
    }>(
      `SELECT toString(event_id) AS id, toUnixTimestamp64Milli(ts) AS at,
         ${s.level} AS lvl, ${s.category} AS cat,
         title, culprit, environment, release
       FROM errors.events
       WHERE app_num = {app:UInt32}
         AND group_hash IN {hashes:Array(UInt64)}
         AND ts >= fromUnixTimestamp64Milli({from:Int64})
         AND ({env:String} = '' OR environment = {env:String})
         ${before ? "AND (ts, toString(event_id)) < (fromUnixTimestamp64Milli({bts:Int64}), {bid:String})" : ""}
       ORDER BY ts DESC, toString(event_id) DESC
       LIMIT {limit:UInt32}`,
      {
        ...s.params,
        app: a.num,
        hashes: hashes.map((h) => BigInt(h)),
        from,
        env: environment ?? "",
        limit: limit + 1,
        ...(before ? { bts: before.at, bid: dashedId(before.id) } : {}),
      },
    ),
  );
  const lookup = new SchemaLookup(appSchema(db, a));
  const own = { id: it.id, shortId: shortId(a.slug, it.num) };
  const page = rows.slice(0, limit).map((r) => ({
    id: r.id.replace(/-/g, ""),
    at: Number(r.at),
    level: r.lvl,
    category: r.cat,
    title: r.title,
    culprit: r.culprit,
    environment: r.environment,
    release: r.release,
  }));
  const last = page.at(-1);
  return {
    events: page.map((r) => eventRowResource(r, a, lookup, own)),
    cursor:
      rows.length > limit && last
        ? encodeCursor({ t: last.at, i: last.id })
        : null,
  };
}

/** Who an issue may be assigned to: a team member by email or id, or null for nobody. */
function assigneeOf(
  db: Db,
  teamId: string,
  value: unknown,
): { userId: string | null; name: string } {
  if (value === null || value === "") return { userId: null, name: "" };
  if (typeof value !== "string")
    throw bad("assignee is a team member's email or id, or null.");
  const wanted = value.trim().toLowerCase();
  const person = teamMembers(db, teamId).find(
    (m) => m.userId === value.trim() || m.email.toLowerCase() === wanted,
  );
  if (!person)
    throw bad("assignee is not in the team: give a member's email or id.");
  return { userId: person.userId, name: person.name || person.email };
}

const YEAR_MS = 365 * 24 * 60 * 60_000;

/**
 * The changes a body asks for, in the order they are made. Resolving in
 * the next release is filled in per app, after its own newest release.
 */
function changesOf(
  db: Db,
  teamId: string,
  body: Args,
  now: number,
): Array<IssueChange | { kind: "resolve-next-per-app" }> {
  const changes: Array<IssueChange | { kind: "resolve-next-per-app" }> = [];
  const status = body.status;
  if (status !== undefined && status !== null) {
    if (
      typeof status !== "string" ||
      !(ISSUE_STATUSES as readonly string[]).includes(status)
    )
      throw bad(`status is one of ${ISSUE_STATUSES.join(", ")}.`);
    if (body.resolveInNextRelease === true)
      throw bad("Send status or resolveInNextRelease, not both.");
  }
  let until: number | null = null;
  if (body.until !== undefined && body.until !== null) {
    if (status !== "archived") throw bad('until goes with status "archived".');
    const ms =
      typeof body.until === "string" ? Date.parse(body.until) : Number.NaN;
    if (!Number.isFinite(ms) || ms <= now || ms > now + YEAR_MS)
      throw bad("until is an ISO 8601 time within the next year.");
    until = ms;
  }
  if (status === "resolved") changes.push({ kind: "resolve" });
  else if (status === "unresolved") changes.push({ kind: "unresolve" });
  else if (status === "archived") changes.push({ kind: "archive", until });
  if (
    body.resolveInNextRelease !== undefined &&
    body.resolveInNextRelease !== null
  ) {
    if (body.resolveInNextRelease !== true)
      throw bad(
        "resolveInNextRelease takes true; a status ends the wait for a release.",
      );
    changes.push({ kind: "resolve-next-per-app" });
  }
  if (body.priority !== undefined && body.priority !== null) {
    if (
      !(ISSUE_PRIORITIES as readonly string[]).includes(String(body.priority))
    )
      throw bad(`priority is one of ${ISSUE_PRIORITIES.join(", ")}.`);
    changes.push({
      kind: "priority",
      priority: body.priority as IssuePriority,
    });
  }
  if (body.assignee !== undefined)
    changes.push({
      kind: "assign",
      ...assigneeOf(db, teamId, body.assignee),
    });
  if (body.reviewed !== undefined && body.reviewed !== null) {
    if (body.reviewed !== true) throw bad("reviewed takes true.");
    changes.push({ kind: "review" });
  }
  if (changes.length === 0)
    throw bad(
      "Nothing to change: send status, resolveInNextRelease, priority, assignee or reviewed.",
    );
  return changes;
}

/**
 * Makes the changes a body asks for to some issues the key reaches, in one
 * go, as the dashboard's selection does, and answers them as they are after.
 */
function changeFound(
  db: Db,
  caller: Caller,
  found: Array<{ issue: Issue; app: App }>,
  body: Args,
  now: number,
): IssueResource[] {
  const changes = changesOf(db, caller.userId, body, now);
  const by = personOf(caller);
  const ids = found.map((f) => f.issue.id);
  const current = () =>
    db.select().from(issueTable).where(inArray(issueTable.id, ids)).all();
  for (const change of changes)
    if (change.kind === "resolve-next-per-app") {
      const rows = current();
      for (const appId of new Set(rows.map((i) => i.appId)))
        changeIssues(
          db,
          rows.filter((i) => i.appId === appId),
          { kind: "resolve-next", after: newestRelease(db, appId) ?? "" },
          by,
          now,
        );
    } else changeIssues(db, current(), change, by, now);
  // An issue dealt with needs no alert: resolved or archived, its alerts go.
  if (body.status === "resolved" || body.status === "archived")
    resolveIssueAlerts(db, ids, alertActor(caller), now);
  const after = new Map(current().map((i) => [i.id, i]));
  const out: IssueResource[] = [];
  for (const a of new Map(found.map((f) => [f.app.id, f.app])).values())
    out.push(
      ...appIssues(
        db,
        a,
        found
          .filter((f) => f.app.id === a.id)
          .map((f) => after.get(f.issue.id) ?? f.issue),
      ),
    );
  // In the order asked.
  const at = new Map(ids.map((id, i) => [id, i]));
  return out.sort((x, y) => (at.get(x.id) ?? 0) - (at.get(y.id) ?? 0));
}

/**
 * Changes an issue as the dashboard does: status (with an end to an
 * archive), resolve in the next release, priority, assignee, reviewed.
 * Resolving or archiving resolves its alerts.
 */
export function updateIssue(
  db: Db,
  caller: Caller,
  ref: string,
  body: Args,
  now: number,
) {
  requireErrorsWrite(caller);
  const found = keyIssue(db, caller, ref, body);
  return changeFound(db, caller, [found], body, now)[0];
}

/** Issues one change takes at most. */
export const UPDATE_MAX = 100;

/**
 * Makes one change to up to 100 issues, by id or short id, in any of the
 * key's apps (or the one appId holds it to). Every issue must be found, or
 * nothing changes.
 */
export function updateIssuesFor(
  db: Db,
  caller: Caller,
  body: Args,
  now: number,
) {
  requireErrorsWrite(caller);
  const refs = [...new Set(stringList(body.issueIds, "issueIds") ?? [])];
  if (refs.length < 1 || refs.length > UPDATE_MAX)
    throw bad(`issueIds names 1 to ${UPDATE_MAX} issues.`);
  const found = [
    ...new Map(
      refs.map((ref) => {
        const f = keyIssue(db, caller, ref, body);
        return [f.issue.id, f] as const;
      }),
    ).values(),
  ];
  const issues = changeFound(db, caller, found, body, now);
  return { issues };
}

/** Adds a comment to an issue's activity, in the name of the key's maker. */
export function commentOnIssue(
  db: Db,
  caller: Caller,
  ref: string,
  body: Args,
  now: number,
) {
  requireErrorsWrite(caller);
  const { issue: it } = keyIssue(db, caller, ref, body);
  if (typeof body.body !== "string") throw bad("body is the comment's text.");
  const problem = addComment(db, it.id, personOf(caller), body.body, now);
  if (problem) throw bad(problem);
  const line = issueActivityLines(db, it.id).find((l) => l.kind === "comment");
  return {
    id: line?.id ?? null,
    at: iso(now),
    by: line?.who ?? null,
    body: body.body.trim(),
  };
}

/** Issues one merge takes at most. */
export const MERGE_MAX = 50;

/**
 * Merges issues of one app into the oldest. Without `confirm: true` it
 * answers what it would do and changes nothing, so an agent can ask its
 * person first; a merge cannot be undone.
 */
export function mergeIssuesFor(
  db: Db,
  caller: Caller,
  request: Request | null,
  body: Args,
  now: number,
) {
  requireErrorsWrite(caller);
  const confirm = confirmed(body.confirm);
  const refs = [...new Set(stringList(body.issueIds, "issueIds") ?? [])];
  if (refs.length < 2 || refs.length > MERGE_MAX)
    throw bad(`issueIds names 2 to ${MERGE_MAX} issues.`);
  const found = refs.map((ref) => keyIssue(db, caller, ref, body));
  const a = found[0].app;
  if (found.some((f) => f.app.id !== a.id))
    throw bad("Only issues of the same app can be merged.");
  const issues = [...new Map(found.map((f) => [f.issue.id, f.issue])).values()];
  if (issues.length < 2) throw bad(`issueIds names 2 to ${MERGE_MAX} issues.`);
  const [into, ...rest] = [...issues].sort((x, y) => x.num - y.num);
  const intoId = shortId(a.slug, into.num);
  const restIds = rest.map((i) => shortId(a.slug, i.num)).join(", ");
  const before = appIssues(db, a, [into, ...rest]);
  if (!confirm)
    return {
      merged: false,
      summary: `Would merge ${restIds} into ${intoId}: their events, hashes and activity move to ${intoId} and they are removed. A merge cannot be undone; send the same with "confirm": true to make it.`,
      into: before[0],
      from: before.slice(1),
    };
  // The alerts of the issues merged away go first, while they can be read.
  resolveIssueAlerts(
    db,
    rest.map((i) => i.id),
    alertActor(caller),
    now,
  );
  const problem = mergeIssues(db, issues, personOf(caller), now);
  if (problem) throw bad(problem);
  auditKey(caller, request, "issues.merged", {
    type: "issue",
    id: into.id,
    label: `${into.title} (${issues.length} issues)`,
  });
  const after =
    db.select().from(issueTable).where(eq(issueTable.id, into.id)).get() ??
    into;
  return {
    merged: true,
    summary: `Merged ${restIds} into ${intoId}.`,
    into: appIssues(db, a, [after])[0],
    from: before.slice(1),
  };
}

// Events

/** A field filter from "key:value" or a key and a value. */
function fieldsOf(args: Args, byNum: Map<number, SchemaLookup>): FieldFilter[] {
  const pairs: Array<[string, string]> = [];
  const fields = args.fields;
  if (fields !== undefined && fields !== null) {
    if (typeof fields !== "object" || Array.isArray(fields))
      throw bad('fields is an object of field and value: {"route": "/pay"}.');
    for (const [k, v] of Object.entries(fields)) {
      if (typeof v !== "string") throw bad(`fields.${k} is text.`);
      pairs.push([k, v]);
    }
  }
  for (const f of names(args.field, "field")) {
    const at = f.indexOf(":");
    if (at <= 0) throw bad("field is key:value, such as route:/pay.");
    pairs.push([f.slice(0, at), f.slice(at + 1)]);
  }
  if (pairs.length > FIELDS_MAX)
    throw bad(`At most ${FIELDS_MAX} fields at once.`);
  return pairs.map(
    ([key, value]) =>
      fieldFilter(key, value.slice(0, 200), byNum) ?? {
        value: value.slice(0, 200),
        keysByApp: new Map(),
        rawKey: key.slice(0, 200),
      },
  );
}

/**
 * Events as Explore finds them, newest first: in some apps, an
 * environment and a range, at levels and in categories (by key or
 * label), with fields holding values, and with words in the title,
 * culprit or message. q reads as Explore's search box.
 */
export async function searchEvents(
  db: Db,
  caller: Caller,
  args: Args,
  now: number,
) {
  const apps = argApps(db, caller, args);
  const environment = environmentOf(args);
  const range = rangeOf(args);
  const limit = limitOf(args.limit);
  const before = eventCursor(args.cursor);
  const q = text(args, "q", EXPLORE_SEARCH_MAX);
  const ch = needClickHouse();
  const lookups = teamLookups(
    db,
    caller.userId,
    apps.map((a) => a.id),
  );
  const byNum = new Map(
    apps.flatMap((a) => {
      const l = lookups.get(a.id);
      return l ? [[a.num, l] as const] : [];
    }),
  );
  const asked = readExploreSearch(q, byNum);
  if (!asked.ok) throw bad(asked.error);
  asked.levels.push(...names(args.level, "level"));
  asked.categories.push(...names(args.category, "category"));
  asked.fields.push(...fieldsOf(args, byNum));
  const named = asked.clauses.flat().reduce((n, t) => n + fieldCount(t), 0);
  if (asked.fields.length + named > FIELDS_MAX)
    throw bad(`At most ${FIELDS_MAX} fields at once.`);
  const rows = await fromEvents("events", () =>
    exploreEvents(ch, {
      appNums: apps.map((a) => a.num),
      env: environment,
      levels: perApp(asked.levels, byNum, (l, n) => l.levelKeys(n)),
      categories: perApp(asked.categories, byNum, (l, n) => l.categoryKeys(n)),
      fields: asked.fields,
      rules: rulesByNum(
        db,
        apps.map((a) => a.num),
      ),
      text: "",
      search: asked.clauses,
      from: now - rangeMs(range),
      to: now + 1,
      before: before ?? undefined,
      limit: limit + 1,
    }),
  );
  const page = rows.slice(0, limit);
  const appOf = new Map(apps.map((a) => [a.num, a]));
  const issuesByApp = new Map<
    string,
    Map<string, { id: string; num: number }>
  >();
  for (const a of apps) {
    const hashes = page.filter((r) => r.appNum === a.num).map((r) => r.hash);
    if (hashes.length > 0)
      issuesByApp.set(a.id, issuesOfHashes(db, a.id, hashes));
  }
  const last = page.at(-1);
  return {
    events: page.flatMap((r) => {
      const a = appOf.get(r.appNum);
      if (!a) return [];
      const found = issuesByApp.get(a.id)?.get(r.hash);
      return [
        eventRowResource(
          r,
          a,
          lookups.get(a.id) ?? NO_SCHEMA,
          found ? { id: found.id, shortId: shortId(a.slug, found.num) } : null,
        ),
      ];
    }),
    cursor: rows.length > limit && last ? encodeEventCursor(last) : null,
  };
}

/**
 * One event by its id, in the app `appId` names or any the key reaches:
 * its whole stored body, scrubbed as it was stored, with its issue.
 */
export async function getEvent(
  db: Db,
  caller: Caller,
  eventId: string,
  args: Args,
) {
  const apps = argApps(db, caller, { appId: args.appId ?? args.app });

  const id = eventIdOf(eventId);
  const noSuchEvent = () => notFound("No such event for this key.");
  if (!id || apps.length === 0) throw noSuchEvent();
  const ch = needClickHouse();
  const [row] = await fromEvents("event", () =>
    ch.query<{ app_num: number; hash: string; body: string }>(
      `SELECT app_num, toString(group_hash) AS hash, body
       FROM errors.events
       WHERE app_num IN {apps:Array(UInt32)} AND event_id = toUUID({id:String})
       LIMIT 1`,
      { apps: apps.map((a) => a.num), id },
    ),
  );
  const a = row ? apps.find((x) => x.num === Number(row.app_num)) : undefined;
  if (!row || !a) throw noSuchEvent();
  const found = issuesOfHashes(db, a.id, [row.hash]).get(row.hash);
  return {
    id,
    app: { id: a.id, name: a.name, slug: a.slug },
    issue: found ? { id: found.id, shortId: shortId(a.slug, found.num) } : null,
    event: JSON.parse(row.body) as StoredEvent,
  };
}

// Releases

/** The key's apps' releases, newest first, with what each brought. */
export function listReleasesFor(db: Db, caller: Caller, args: Args) {
  const apps = argApps(db, caller, args);
  const limit = limitOf(args.limit);
  const before = keysetCursor(args.cursor);
  const rows = listReleases(
    db,
    apps.map((a) => a.id),
    limit + 1,
    before ?? undefined,
  );
  const page = rows.slice(0, limit);
  const last = page.at(-1)?.release;
  return {
    releases: page.map((r: ReleaseListRow) =>
      releaseResource(r.release, r.app, {
        newIssues: r.newIssues,
        regressions: r.regressions,
        resolved: r.resolved,
      }),
    ),
    cursor:
      rows.length > limit && last
        ? encodeCursor({ t: last.firstSeen ?? last.createdAt, i: last.id })
        : null,
  };
}

/**
 * A release by its id, or by its version within the app `appId` names:
 * the issues it brought, brought back and resolved, and its deploy marker.
 */
export function getRelease(db: Db, caller: Caller, ref: string, args: Args) {
  const held = heldTo(db, caller, args);
  const reach = callerApps(db, caller);
  let found = ref === "" ? undefined : teamRelease(db, caller.userId, ref);
  if (!found && held) {
    const r = db
      .select()
      .from(appRelease)
      .where(and(eq(appRelease.appId, held.id), eq(appRelease.version, ref)))
      .get();
    if (r) found = { release: r, app: held };
  }
  if (
    !found ||
    !reach.some((a) => a.id === found.app.id) ||
    (held !== null && held.id !== found.app.id)
  )
    throw notFound("No such release for this key.");
  const { release: r, app: a } = found;
  const { made, regressed, resolved } = releaseIssues(db, r);
  const d = releaseDeploy(db, a, r.version);
  return {
    ...releaseResource(r, a, {
      newIssues: made.length,
      regressions: regressed.length,
      resolved: resolved.length,
    }),
    issues: {
      new: appIssues(db, a, made),
      regressed: appIssues(db, a, regressed),
      resolved: appIssues(db, a, resolved),
    },
    deploy: d ? deployResource(d) : null,
  };
}

// Source maps

/** An app's uploaded bundles, newest first; `release` keeps those of one release. */
export function listSourceMaps(
  db: Db,
  caller: Caller,
  appRef: string,
  args: Args,
) {
  if (appRef === "") throw noSuchApp();
  const [a] = argApps(db, caller, { appId: appRef });
  const limit = limitOf(args.limit);
  const before = keysetCursor(args.cursor);
  const release = text(args, "release", 200);
  const rows = db
    .select()
    .from(artifactBundle)
    .where(
      and(
        eq(artifactBundle.appId, a.id),
        release ? eq(artifactBundle.release, release) : undefined,
        before
          ? or(
              lt(artifactBundle.createdAt, before.at),
              and(
                eq(artifactBundle.createdAt, before.at),
                lt(artifactBundle.id, before.id),
              ),
            )
          : undefined,
      ),
    )
    .orderBy(desc(artifactBundle.createdAt), desc(artifactBundle.id))
    .limit(limit + 1)
    .all();
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    app: appResource(a),
    bundles: page.map(bundleResource),
    cursor:
      rows.length > limit && last
        ? encodeCursor({ t: last.createdAt, i: last.id })
        : null,
  };
}
