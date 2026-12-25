import { and, asc, eq } from "drizzle-orm";
import { getDrizzle, getSqlite } from "@/db";
import {
  statusPage,
  type ApiKey,
  type Deploy,
  type Monitor,
  type OAuthScope,
  type StatusPage,
} from "@/db/schema";
import { visiblePage } from "./page-visibility";
import { findApiKey, keyReachesPage, touchApiKey } from "./api-keys";
import {
  ACCESS_PREFIX,
  challenge,
  findAccess,
  grantCovers,
  personTeam,
} from "./oauth";
import { canManage } from "./teams";
import { onCallOn } from "./on-call";
import { env } from "./env";
import { getState, latestCheck } from "./checks";
import { deployMonitorIds } from "./deploys";
import type { IncidentView } from "./incidents";
import { uptimePercent } from "./format";
import { describeTarget, LATENCY_TYPES } from "./monitor-types";
import { assetStamps } from "./page-assets";
import { pageUrl } from "./pages";
import { windowSummary } from "./queries";
import { dayFigures } from "./status-data";
import { regionalScope } from "./public-feeds";
import { storedThresholds } from "./slow-thresholds";

/**
 * The REST API under /api/v1. Every handler starts with `authenticate`,
 * which turns the bearer key into a caller with an access level and a
 * reach; `apiError` and `apiJson` keep every answer the same shape.
 *
 * Monitors were called checkpoints until 14 Sep 2026. Answers still carry
 * the old keys (checkpoint, checkpoints, checkpointIds) next to the new
 * ones, bodies may still send checkpointIds, and the old /checkpoints paths
 * are rewritten in next.config.ts, so scripts from before keep working.
 */

export interface Caller {
  /**
   * The API key. For an OAuth access token, a stand-in shaped like one: the
   * grant's id, the client's name, every page, made by the person.
   */
  key: ApiKey;
  /** The team, which is its owner's user id. */
  userId: string;
  /** Whether the key may change things. */
  write: boolean;
  /** Set when an OAuth access token signed the request in. */
  oauth?: OAuthCaller;
}

/** A person acting through an OAuth client, in one team. */
export interface OAuthCaller {
  grantId: string;
  clientId: string;
  clientName: string;
  personId: string;
  personEmail: string;
  /** The access token's scope; `write` above also needs the person to manage the team. */
  scope: OAuthScope;
  /** The one app the grant is held to, or null for every app. */
  appId: string | null;
  /** The request's path, for a challenge on refusal. */
  path: string;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public code: string,
    /** Headers the answer carries besides the usual, such as Retry-After. */
    public headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

const HEADERS = { "cache-control": "no-store" };

export function apiJson(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: HEADERS });
}

export function apiError(
  status: number,
  message: string,
  code: string,
  headers: Record<string, string> = {},
): Response {
  return Response.json(
    { error: { code, message } },
    { status, headers: { ...HEADERS, ...headers } },
  );
}

/** Turns a thrown ApiError into its response; anything else is a 500. */
export function handle(
  fn: () => Promise<Response> | Response,
): Promise<Response> {
  return Promise.resolve()
    .then(fn)
    .catch((err: unknown) => {
      if (err instanceof ApiError)
        return apiError(err.status, err.message, err.code, err.headers);
      console.error("[api] unhandled", err);
      return apiError(500, "Something went wrong on our side.", "internal");
    });
}

// A small per-key limit: enough for a dashboard polling every few seconds,
// not enough to make the database the bottleneck.
const RATE_LIMIT = 120;
const RATE_WINDOW_MS = 60_000;
const buckets = new Map<string, { count: number; resetAt: number }>();
/** When expired buckets were last swept; a sweep walks the whole map. */
let sweptAt = 0;

/**
 * Charges `cost` requests to a bucket and says whether it is now over the
 * minute's limit. Keys are "key:<id>" for the API and "page:<id>" for the
 * public MCP endpoint, which has no key to count against. A bucket with a
 * limit and window of its own (a few sign-ups in ten minutes, say) passes
 * them in `own`; its key must not be shared with a bucket that does not.
 */
export function rateLimited(
  bucketKey: string,
  now: number,
  cost = 1,
  own: { limit: number; windowMs: number } = {
    limit: RATE_LIMIT,
    windowMs: RATE_WINDOW_MS,
  },
): boolean {
  const bucket = buckets.get(bucketKey);
  if (!bucket || bucket.resetAt <= now) {
    buckets.set(bucketKey, { count: cost, resetAt: now + own.windowMs });
    // Past 10,000 buckets, expired ones are swept, at most once a second:
    // a flood of new keys must not walk the map once per request.
    if (buckets.size > 10_000 && now - sweptAt >= 1_000) {
      sweptAt = now;
      for (const [k, b] of buckets) if (b.resetAt <= now) buckets.delete(k);
    }
    return cost > own.limit;
  }
  bucket.count += cost;
  return bucket.count > own.limit;
}

/** Whole seconds until a bucket's window ends, for a Retry-After. */
export function retryAfterSeconds(bucketKey: string, now: number): number {
  const bucket = buckets.get(bucketKey);
  return bucket ? Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)) : 1;
}

/**
 * Gives back what was charged at `chargedAt` for something that then did
 * not happen. Only to the window it was charged in: once that has run out
 * and a new one begun, there is nothing of it left to give back.
 */
export function rateRefund(
  bucketKey: string,
  chargedAt: number,
  own: { windowMs: number },
  cost = 1,
): void {
  const bucket = buckets.get(bucketKey);
  if (!bucket || bucket.resetAt <= chargedAt) return;
  if (bucket.resetAt - own.windowMs > chargedAt) return;
  bucket.count = Math.max(0, bucket.count - cost);
}

/** The path of a request, for the resource its credential must be for. */
function pathOf(request: Request): string {
  try {
    return new URL(request.url).pathname;
  } catch {
    return "/api/v1";
  }
}

/**
 * The caller behind a request, or a thrown ApiError: an API key (sk_...)
 * or an OAuth access token (sat_...). A 401 says where the OAuth metadata
 * is (RFC 9728), so an MCP client can sign its person in.
 */
export function authenticate(request: Request, now = Date.now()): Caller {
  const path = pathOf(request);
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match)
    throw new ApiError(
      401,
      "Send an API key or an access token as Authorization: Bearer ...",
      "unauthenticated",
      { "www-authenticate": challenge(path) },
    );
  const invalid = (message: string) =>
    new ApiError(401, message, "unauthenticated", {
      "www-authenticate": challenge(path, {
        error: "invalid_token",
        description: message,
      }),
    });
  if (match[1].startsWith(ACCESS_PREFIX))
    return oauthCaller(match[1], path, now, invalid);
  const key = findApiKey(match[1]);
  if (!key) throw invalid("That key is not valid.");
  if (rateLimited(`key:${key.id}`, now))
    throw new ApiError(
      429,
      "The limit is 120 requests a minute per key.",
      "rate_limited",
      { "retry-after": String(retryAfterSeconds(`key:${key.id}`, now)) },
    );
  requireMakerOpens(key);
  touchApiKey(key, now);
  return { key, userId: key.userId, write: key.access === "write" };
}

/**
 * A key works while the person who made it can open the team in the
 * dashboard: a demoted admin's key goes on with a member's reach, but one
 * whose maker is off the team or who lacks
 * the two-factor sign-in the team requires is refused. The owner's keys, and
 * keys from before keys named their maker (the owner's), always work. Costs
 * one membership lookup (see `teamOf`).
 */
function requireMakerOpens(key: ApiKey): void {
  const maker = key.createdBy;
  if (maker === null || maker === key.userId) return;
  if (!personTeam(getDrizzle(), maker, key.userId))
    throw new ApiError(
      403,
      "The person who made this key cannot open the team now.",
      "forbidden",
    );
}

/**
 * A person through an OAuth client: the token must be good, issued for
 * this address (RFC 8707), and the person still on the team. They write
 * only when the token's scope says so and they can still manage the team.
 */
function oauthCaller(
  token: string,
  path: string,
  now: number,
  invalid: (message: string) => ApiError,
): Caller {
  const db = getDrizzle();
  const found = findAccess(db, token, now);
  if (!found) throw invalid("That access token is not valid or has expired.");
  const { grant } = found;
  if (!grantCovers(db, grant, path))
    throw invalid("That access token is for another address.");
  const team = personTeam(db, grant.userId, grant.teamId);
  if (!team) throw invalid("The person is no longer on that team.");
  const id = `oauth_${grant.id}`;
  if (rateLimited(`key:${id}`, now))
    throw new ApiError(
      429,
      "The limit is 120 requests a minute per token.",
      "rate_limited",
      { "retry-after": String(retryAfterSeconds(`key:${id}`, now)) },
    );
  const write = found.scope === "read write" && canManage(team);
  return {
    key: {
      id,
      userId: grant.teamId,
      name: found.clientName,
      keyHash: "",
      prefix: "oauth",
      access: write ? "write" : "read",
      pageId: null,
      lastUsedAt: grant.lastUsedAt,
      createdAt: new Date(grant.createdAt),
      createdBy: grant.userId,
      oauthGrantId: null,
      oauthApp: null,
    },
    userId: grant.teamId,
    write,
    oauth: {
      grantId: grant.id,
      clientId: grant.clientId,
      clientName: found.clientName,
      personId: grant.userId,
      personEmail: found.personEmail,
      scope: found.scope,
      appId: grant.appId,
      path,
    },
  };
}

export function requireWrite(caller: Caller): void {
  if (caller.write) return;
  if (!caller.oauth)
    throw new ApiError(403, "This key can only read.", "read_only");
  // A token granted for reading can ask again (RFC 6750, 3.1); a person
  // who cannot manage the team gets nothing more by asking. Whoever holds
  // a token has connected, so this names the metadata whether or not
  // connecting apps is open.
  if (caller.oauth.scope === "read")
    throw new ApiError(403, "This token can only read.", "read_only", {
      "www-authenticate": challenge(caller.oauth.path, {
        error: "insufficient_scope",
        description: "This token can only read.",
      }),
    });
  throw new ApiError(
    403,
    "Only the team's owner and admins change things.",
    "read_only",
  );
}

/** Whether a caller reaches a page: a key held to one page reaches that one; a token held to an app, none. */
function reaches(caller: Caller, pageId: string): boolean {
  return !caller.oauth?.appId && keyReachesPage(caller.key, pageId);
}

/**
 * The page a caller may see, or a thrown 404. A project's on-call page is
 * found only by on-call's own calls (onCall): its alerts and alert
 * settings. To the status page API and the MCP page tools it does not exist.
 */
export function callerPage(
  caller: Caller,
  pageId: string,
  onCall = false,
): StatusPage {
  const page = getDrizzle()
    .select()
    .from(statusPage)
    .where(
      onCall
        ? eq(statusPage.id, pageId)
        : and(eq(statusPage.id, pageId), visiblePage),
    )
    .get();
  if (!page || page.userId !== caller.userId || !reaches(caller, pageId))
    throw new ApiError(404, "No such page for this key.", "not_found");
  return page;
}

/** Every status page the caller may see, in creation order. */
export function callerPages(caller: Caller): StatusPage[] {
  return getDrizzle()
    .select()
    .from(statusPage)
    .where(and(eq(statusPage.userId, caller.userId), visiblePage))
    .orderBy(asc(statusPage.createdAt))
    .all()
    .filter((p) => reaches(caller, p.id));
}

/** The request body as an object, or a thrown 400. */
export async function readJson(
  request: Request,
): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ApiError(400, "The body is not JSON.", "bad_request");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new ApiError(400, "The body has to be a JSON object.", "bad_request");
  return parsed as Record<string, unknown>;
}

/** A string list out of a JSON field, or undefined when it is absent. */
export function stringList(
  value: unknown,
  field: string,
): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string"))
    throw new ApiError(400, `${field} has to be a list of ids.`, "bad_request");
  return value;
}

/**
 * The monitor ids in a body. Before 14 Sep 2026 the field was checkpointIds;
 * a body that still sends only that is read the same way.
 */
export function monitorIdList(
  body: Record<string, unknown>,
): string[] | undefined {
  return body.monitorIds === undefined && body.checkpointIds !== undefined
    ? stringList(body.checkpointIds, "checkpointIds")
    : stringList(body.monitorIds, "monitorIds");
}

/**
 * The monitors an incident names, from `monitors: [{ id, impact }]` (each
 * row's own state) or `monitorIds` (every row in the incident's impact).
 */
export function incidentMonitors(body: Record<string, unknown>): {
  monitorIds?: string[];
  monitorImpacts?: Record<string, string>;
} {
  if (body.monitors === undefined || body.monitors === null)
    return { monitorIds: monitorIdList(body) };
  const bad = () =>
    new ApiError(
      400,
      "monitors has to be a list of { id, impact }, impact one of none, degraded, partial or major.",
      "bad_request",
    );
  if (!Array.isArray(body.monitors)) throw bad();
  const monitorIds: string[] = [];
  const monitorImpacts: Record<string, string> = {};
  for (const m of body.monitors as unknown[]) {
    if (typeof m === "string") {
      monitorIds.push(m);
      continue;
    }
    if (!m || typeof m !== "object") throw bad();
    const { id, impact } = m as { id?: unknown; impact?: unknown };
    if (typeof id !== "string") throw bad();
    monitorIds.push(id);
    if (impact !== undefined) monitorImpacts[id] = String(impact);
  }
  return { monitorIds, monitorImpacts };
}

/**
 * A maintenance window's reminders from `remind: ["day", "hour"]`, or
 * undefined when the field is left out. An empty list is no reminder.
 */
export function reminders(
  body: Record<string, unknown>,
): { day: boolean; hour: boolean } | undefined {
  if (body.remind === undefined || body.remind === null) return undefined;
  const list = body.remind;
  if (!Array.isArray(list) || list.some((v) => v !== "day" && v !== "hour"))
    throw new ApiError(
      400,
      'remind has to be a list of "day" and "hour", or empty.',
      "bad_request",
    );
  return { day: list.includes("day"), hour: list.includes("hour") };
}

/**
 * A maintenance window's repeat: `repeat` weekly, monthly or
 * monthly-weekday, in `timezone` (an IANA name, UTC when left out).
 */
export function repeatOf(
  body: Record<string, unknown>,
): { cadence: string; zone: string } | undefined {
  if (body.repeat === undefined || body.repeat === null) return undefined;
  if (typeof body.repeat !== "string")
    throw new ApiError(
      400,
      'repeat has to be "weekly", "monthly" or "monthly-weekday".',
      "bad_request",
    );
  if (body.timezone !== undefined && typeof body.timezone !== "string")
    throw new ApiError(
      400,
      "timezone has to be a name like Europe/Copenhagen.",
      "bad_request",
    );
  return { cadence: body.repeat, zone: body.timezone ?? "UTC" };
}

/** A moment out of a JSON field: ISO 8601 or epoch milliseconds. */
export function timestamp(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  const ms = typeof value === "number" ? value : Date.parse(String(value));
  if (!Number.isFinite(ms))
    throw new ApiError(
      400,
      `${field} has to be an ISO 8601 time.`,
      "bad_request",
    );
  return ms;
}

// ---------------------------------------------------------------------------
// Resources: what the API sends back. Stable names, ISO times.

const DAY_MS = 24 * 60 * 60 * 1000;

export function pageResource(page: StatusPage) {
  const url = pageUrl(page);
  const stamps = assetStamps(page.id);
  const asset = (kind: "logo" | "favicon") =>
    stamps[kind] === undefined
      ? null
      : `${url.replace(/\/$/, "")}/${kind}?v=${stamps[kind]}`;
  return {
    id: page.id,
    name: page.name,
    slug: page.slug,
    projectId: page.projectId,
    url,
    customDomain: page.customDomain,
    description: page.description,
    supportUrl: page.supportUrl,
    timezone: page.timezone,
    uptimeTarget: page.uptimeTarget,
    passwordProtected: page.passwordHash !== null,
    private: page.isPrivate,
    showDeploys: page.showDeploys,
    showLocations: page.showLocations,
    latencyLocations: page.latencyLocations,
    homePlaces: page.homePlaces,
    uptimeRegions: page.uptimeRegions,
    accent: page.accent,
    theme: page.theme,
    noindex: page.noindex,
    range: page.defaultRange,
    poweredBy: page.poweredBy,
    customCss: page.customCss,
    footerLinks: page.footerLinks ?? [],
    foldGroups: page.foldGroups,
    overview: page.overview,
    overviewHidden: page.overviewHidden ?? [],
    vendorsCount: page.vendorsCount,
    logoUrl: asset("logo"),
    faviconUrl: asset("favicon"),
    createdAt: page.createdAt.toISOString(),
  };
}

/**
 * The address a heartbeat's job pings. Whoever has it can report the job
 * alive, so only a key that can write is shown it.
 */
export function heartbeatUrl(token: string): string {
  return `${env.appUrl}/api/heartbeat/${token}`;
}

export function monitorResource(
  m: Monitor,
  caller: Pick<Caller, "write">,
  now = Date.now(),
) {
  const sqlite = getSqlite();
  const state = getState(sqlite, m.id);
  const latest = latestCheck(sqlite, m.id);
  const day =
    m.type === "component"
      ? null
      : windowSummary(sqlite, m.id, now - DAY_MS, now + 1, m.slowThresholdMs);
  // As the page's strip says it: the median, each region levelled to its
  // fastest shared place. A heartbeat, a certificate or a domain has none.
  const latencyMs24h =
    day === null || day.up === 0 || !LATENCY_TYPES.has(m.type)
      ? null
      : dayFigures(
          m,
          getDrizzle()
            .select({ latencyLocations: statusPage.latencyLocations })
            .from(statusPage)
            .where(eq(statusPage.id, m.pageId))
            .get()?.latencyLocations ?? null,
          now,
        ).medianMs;
  return {
    id: m.id,
    pageId: m.pageId,
    name: m.name,
    type: m.type,
    target: describeTarget(m),
    url: m.type === "http" ? m.url : null,
    host:
      m.type === "http" || m.type === "heartbeat" || m.type === "component"
        ? null
        : m.url,
    port: m.port,
    dnsType: m.dnsType,
    dnsExpect: m.dnsExpect,
    warnDays: m.warnDays,
    expiresAt:
      m.expiresAt === null ? null : new Date(m.expiresAt).toISOString(),
    vendorUrl: m.vendorUrl,
    vendorComponent: m.vendorComponent,
    heartbeat:
      m.type === "heartbeat"
        ? {
            periodSeconds: m.heartbeatPeriodSeconds,
            graceSeconds: m.heartbeatGraceSeconds,
            lastPingAt:
              m.heartbeatLastAt === null
                ? null
                : new Date(m.heartbeatLastAt).toISOString(),
            pingUrl:
              caller.write && m.heartbeatToken
                ? heartbeatUrl(m.heartbeatToken)
                : null,
          }
        : null,
    group: m.groupName,
    method: m.type === "http" ? m.method : null,
    expectStatus: m.expectStatus,
    keyword: m.keyword,
    keywordMode: m.type === "http" && m.keyword ? m.keywordMode : null,
    slowThresholdMs: m.slowThresholdMs,
    intervalSeconds: m.intervalSeconds,
    slowThresholds: storedThresholds(m.slowThresholds),
    latencyLocations: m.latencyLocations,
    homePlaces: m.homePlaces,
    pinnedRegion: m.pinnedRegion,
    position: m.position,
    archivedAt:
      m.archivedAt === null ? null : new Date(m.archivedAt).toISOString(),
    status: state?.status ?? "unknown",
    since: state ? new Date(state.since).toISOString() : null,
    downFrom: regionalScope(state),
    lastCheck: latest
      ? {
          at: new Date(latest.ts).toISOString(),
          ok: latest.ok === 1,
          statusCode: latest.statusCode,
          latencyMs: latest.latencyMs,
          error: latest.error,
        }
      : null,
    uptime24h: day === null ? null : uptimePercent(day.up, day.total),
    latencyMs24h,
    createdAt: m.createdAt.toISOString(),
  };
}

/**
 * An incident's `internal` from a body: undefined when left out. Only a
 * team with on-call may open one; for any other it is a 400.
 */
export function internalArg(
  caller: Caller,
  value: unknown,
): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean")
    throw new ApiError(400, "internal is true or false.", "bad_request");
  if (value && !onCallOn())
    throw new ApiError(
      400,
      "Internal incidents come with on-call.",
      "bad_request",
    );
  return value;
}

export function incidentResource(view: IncidentView) {
  return {
    id: view.id,
    kind: view.kind,
    title: view.title,
    status: view.status,
    impact: view.impact,
    startedAt: new Date(view.startedAt).toISOString(),
    endsAt: view.endsAt === null ? null : new Date(view.endsAt).toISOString(),
    resolvedAt:
      view.resolvedAt === null ? null : new Date(view.resolvedAt).toISOString(),
    automatic: view.auto,
    // On-call: only said when it is so, so no other answer changes.
    ...(view.internal ? { internal: true } : {}),
    postmortem: view.postmortem,
    remind: view.remind
      ? [
          ...(view.remind.day ? ["day"] : []),
          ...(view.remind.hour ? ["hour"] : []),
        ]
      : null,
    repeat: view.repeat
      ? {
          every: view.repeat.cadence,
          timezone: view.repeat.zone,
          seriesId: view.repeat.seriesId,
          stoppedAt:
            view.repeat.stoppedAt === null
              ? null
              : new Date(view.repeat.stoppedAt).toISOString(),
        }
      : null,
    monitors: view.monitors,
    checkpoints: view.monitors,
    updates: view.updates.map((u) => ({
      id: u.id,
      status: u.status,
      body: u.body,
      createdAt: new Date(u.createdAt).toISOString(),
    })),
  };
}

export function deployResource(row: Deploy) {
  const monitorIds = deployMonitorIds(row);
  return {
    id: row.id,
    pageId: row.pageId,
    version: row.version,
    url: row.url,
    note: row.note,
    monitorIds,
    checkpointIds: monitorIds,
    at: new Date(row.ts).toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
}
