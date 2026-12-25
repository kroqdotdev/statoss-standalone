import { serverLimits } from "./server-limits";
import { and, count, desc, eq, isNotNull, isNull, lt, or } from "drizzle-orm";
import type { Db } from "@/db";
import {
  apiKey,
  monitor,
  organization,
  statusPage,
  subscriber,
  user,
  type AlertDestinationRow,
  type ApiKey,
  type StatusPage,
  type Subscriber,
  type TeamRole,
} from "@/db/schema";
import {
  accountDestinations,
  destinationName,
  MEMBER_PREFIX,
  ownedDestination,
  pagesByDestination,
  pageTicked,
  removeDestination,
  tickedMembers,
  withToken,
} from "./alert-destinations";
import {
  saveAlertSettings,
  sendPageTestAlert,
  type AlertSettingsInput,
} from "./alert-settings";
import {
  ApiError,
  callerPage,
  rateLimited,
  requireWrite,
  retryAfterSeconds,
  stringList,
  type Caller,
} from "./api";
import {
  given,
  listLimit,
  readCursor,
  text,
  textOrNull,
  whole,
  writeCursor,
} from "./api-apps";
import { createTeamKey, deleteApiKey, listApiKeys } from "./api-keys";
import { auditKey } from "./audit";
import type { Get } from "./destination-form";
import {
  addTeamDestination,
  resendTeamLink,
  sendDestinationLink,
  testTeamDestination,
  updateTeamDestination,
} from "./destination-ops";
import { EMAIL_SHAPE } from "./email-shape";
import { env } from "./env";
import { onCallOn } from "./on-call";
import { isRefused, type Refused, type RefusalKind } from "./op-result";
import { personTeam } from "./oauth";
import { mayView } from "./page-viewers";
import {
  addOwnerSubscriber,
  ownedSubscriber,
  removeOwnedSubscriber,
  startSubscription,
  subscriberLabel,
} from "./subscriber-ops";
import {
  confirmedSubscriberCount,
  subscriberMonitorIds,
  subscriberTarget,
} from "./subscribers";
import {
  cancelInvitation,
  checkInvite,
  createInvitation,
  removeTeamMember,
  setMemberRole,
} from "./team-ops";
import {
  cancelInvitesBy,
  canManage,
  pendingInvites,
  seatsUsed,
  teamMembers,
  type TeamMember,
} from "./teams";
import { liveMonitor } from "./monitor-live";

/**
 * The account in the REST API and the keyed MCP endpoint: alert
 * destinations, a page's alert settings and test alert, a page's
 * subscribers, the team and API keys. Both answer from here. The checks
 * are the dashboard's (src/lib/destination-ops.ts, alert-settings.ts,
 * subscriber-ops.ts, team-ops.ts, api-keys.ts), and every change is in the
 * audit log under the dashboard's action names.
 *
 * Who may: every change needs a key that writes. A key acts as the person
 * who made it (an access token as its person), and what the dashboard
 * leaves to the team's owner and admins is left to them here: the team and
 * its keys, and, on a page's alert settings, who is paged. Destinations,
 * the team and keys belong to the account, so a key held to one page, or a
 * token held to one app, does not reach them (keys: a one-page key manages
 * the keys held to its page). Billing, passwords, two-factor, single sign-on
 * and deleting the account are the dashboard's alone.
 */

const bad = (message: string) => new ApiError(400, message, "bad_request");

/** The answer to a removal: nothing to say. */
export function noContent(): Response {
  return new Response(null, {
    status: 204,
    headers: { "cache-control": "no-store" },
  });
}

/** The query of a subscribers list: limit, cursor, kind and status. */
export function subscriberQuery(request: Request) {
  const q = new URL(request.url).searchParams;
  return {
    limit: q.get("limit"),
    cursor: q.get("cursor"),
    kind: q.get("kind"),
    status: q.get("status"),
  };
}

// ---------------------------------------------------------------------------
// Refusals from the shared operations, as the API says them.

const STATUS: Record<RefusalKind, [number, string]> = {
  bad_request: [400, "bad_request"],
  not_found: [404, "not_found"],
  conflict: [409, "conflict"],
  limit_reached: [422, "limit_reached"],
  rate_limited: [429, "rate_limited"],
  // The same answer a person who cannot manage the team gets (requireWrite).
  forbidden: [403, "read_only"],
};

/** Throws a shared operation's refusal as an ApiError. */
export function refuse(
  refusal: Refused,
  headers: Record<string, string> = {},
): never {
  const [status, code] = STATUS[refusal.kind];
  throw new ApiError(status, refusal.error, code, headers);
}

/** The result of a shared operation, or its refusal thrown. */
function settle<T extends object>(result: T | Refused): T {
  if (isRefused(result)) refuse(result);
  return result;
}

// ---------------------------------------------------------------------------
// Who is asking.

/**
 * The caller's role in the team, as the dashboard would give it to the
 * person behind it: a token's person, or a key's maker (a key made before
 * teams, or by the owner, is the owner's). Null when the person is off the
 * team, or when the team requires two-factor sign-in and the person has
 * none.
 */
export function callerRole(db: Db, caller: Caller): TeamRole | null {
  if (caller.oauth)
    return personTeam(db, caller.oauth.personId, caller.userId)?.role ?? null;
  const by = caller.key.createdBy;
  if (by === null || by === caller.userId) return "owner";
  return personTeam(db, by, caller.userId)?.role ?? null;
}

/**
 * The caller's role when it manages the team: the owner and admins look
 * after the team and its keys. A write is needed for a change.
 */
function requireManager(db: Db, caller: Caller, change: boolean): TeamRole {
  if (change) requireWrite(caller);
  const role = callerRole(db, caller);
  if (!role || !canManage({ role }))
    throw new ApiError(
      403,
      "Only the team's owner and admins do this.",
      "forbidden",
    );
  return role;
}

/** Throws unless the caller reaches the whole account: no one-page key, no token held to an app. */
function accountReach(caller: Caller): void {
  if (caller.oauth?.appId)
    throw new ApiError(
      403,
      "This token is held to one app; it does not reach the account's settings.",
      "out_of_reach",
    );
  if (caller.key.pageId !== null)
    throw new ApiError(
      403,
      "This key reaches one page; this belongs to the whole account.",
      "out_of_reach",
    );
}

const ownerEmailOf = (db: Db, teamId: string): string =>
  db.select({ email: user.email }).from(user).where(eq(user.id, teamId)).get()
    ?.email ?? "";

/** The team as the destination operations take it. */
function teamOf(db: Db, caller: Caller) {
  return { id: caller.userId, ownerEmail: ownerEmailOf(db, caller.userId) };
}

// ---------------------------------------------------------------------------
// Reading a body.

/** A body as the fields of a form: true is "on", a number its digits. */
function formGet(body: Record<string, unknown>): Get {
  return (name) => {
    const v = body[name];
    if (v === true) return "on";
    if (typeof v === "string") return v;
    if (typeof v === "number") return String(v);
    return null;
  };
}

function flag(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw bad(`${field} is true or false.`);
  return value;
}

function texts(value: unknown, field: string): string[] {
  const list = stringList(value, field);
  if (list === undefined) throw bad(`${field} has to be a list of ids.`);
  return list;
}

/** A list of the team's page ids from a body, or undefined when it is absent. */
function teamPageIds(
  db: Db,
  teamId: string,
  value: unknown,
  field: string,
): string[] | undefined {
  if (value === undefined) return undefined;
  const ids = texts(value, field);
  const owned = new Set(
    db
      .select({ id: statusPage.id })
      .from(statusPage)
      .where(eq(statusPage.userId, teamId))
      .all()
      .map((p) => p.id),
  );
  const unknown = ids.find((id) => !owned.has(id));
  if (unknown !== undefined)
    throw bad(
      `${field} names pages of this account; no such page: ${unknown}.`,
    );
  return [...new Set(ids)];
}

// ---------------------------------------------------------------------------
// Alert destinations.

export function destinationResource(
  caller: Pick<Caller, "write">,
  row: AlertDestinationRow,
  pageIds: string[],
) {
  const connected = row.kind === "slack" && row.externalId !== null;
  return {
    id: row.id,
    kind: row.kind,
    name: destinationName(row),
    // A chat webhook or a pager key is a secret: a key that writes sees
    // where it points, as the dashboard shows the team. An email address
    // is shown to all.
    target:
      row.kind === "email"
        ? row.target
        : caller.write && !connected
          ? row.target
          : null,
    secret:
      caller.write && (row.kind === "webhook" || row.kind === "ntfy")
        ? row.secret
        : null,
    eu: row.eu,
    emergency: row.emergency,
    confirmed: row.confirmedAt !== null,
    available: true,
    pageIds,
    createdAt: row.createdAt.toISOString(),
  };
}

function oneDestination(db: Db, caller: Caller, id: string) {
  const row = ownedDestination(db, caller.userId, id);
  if (!row)
    throw new ApiError(404, "No such destination for this key.", "not_found");
  return row;
}

function fullDestination(db: Db, caller: Caller, row: AlertDestinationRow) {
  return destinationResource(
    caller,
    row,
    pagesByDestination(db, caller.userId).get(row.id) ?? [],
  );
}

export function listDestinations(db: Db, caller: Caller) {
  accountReach(caller);
  const used = pagesByDestination(db, caller.userId);
  return {
    destinations: accountDestinations(db, caller.userId).map((d) =>
      destinationResource(caller, d, used.get(d.id) ?? []),
    ),
  };
}

/**
 * Adds a destination, ticked on `pageIds`; the same one again is found, not
 * doubled. An email address is not used until the link mailed to it is
 * opened.
 */
export async function addDestinationFor(
  db: Db,
  caller: Caller,
  request: Request | null,
  body: Record<string, unknown>,
  now: number,
) {
  requireWrite(caller);
  accountReach(caller);
  const pageIds = teamPageIds(db, caller.userId, body.pageIds, "pageIds") ?? [];
  const team = teamOf(db, caller);
  const { row, created } = settle(
    addTeamDestination(db, team, formGet(body), pageIds, now),
  );
  if (created)
    auditKey(caller, request, "destination.added", {
      type: "destination",
      id: row.id,
      label: destinationName(row),
    });
  const confirmationSent =
    created && row.token
      ? await sendDestinationLink(db, team, row.id, row.target, row.token)
      : null;
  return {
    destination: fullDestination(db, caller, row),
    created,
    confirmationSent,
  };
}

/** Where a destination points and which pages tick it; what is left out stays. */
export function updateDestinationFor(
  db: Db,
  caller: Caller,
  request: Request | null,
  id: string,
  body: Record<string, unknown>,
) {
  requireWrite(caller);
  accountReach(caller);
  const row = oneDestination(db, caller, id);
  const fields = ["target", "secret", "eu", "emergency"] as const;
  const retargets = fields.some((f) => body[f] !== undefined);
  const fixed =
    row.kind === "email" || (row.kind === "slack" && row.externalId !== null);
  if (retargets && fixed)
    throw bad(
      "An email address, and a Slack channel that was connected, are not changed. Add a new destination.",
    );
  if (!retargets && body.pageIds === undefined)
    throw bad(
      "Nothing to change. Send target, secret, eu, emergency or pageIds.",
    );
  const pageIds =
    teamPageIds(db, caller.userId, body.pageIds, "pageIds") ??
    pagesByDestination(db, caller.userId).get(row.id) ??
    [];
  const sent = formGet(body);
  const get: Get = (name) => {
    if (body[name] !== undefined) return sent(name);
    switch (name) {
      case "target":
        return row.target;
      case "secret":
        // Left out, a Telegram or Pushover token reads as a blank field, as
        // in the dashboard: the saved one stays and is not checked again.
        // ntfy's token is shown in its field, so it is sent back as it is.
        return withToken(row.kind) ? null : row.secret;
      case "eu":
        return row.eu ? "on" : null;
      case "emergency":
        return row.emergency ? "on" : null;
      default:
        return null;
    }
  };
  const { row: fresh } = settle(
    updateTeamDestination(db, teamOf(db, caller), row.id, get, pageIds),
  );
  auditKey(caller, request, "destination.changed", {
    type: "destination",
    id: fresh.id,
    label: destinationName(fresh),
  });
  return { destination: fullDestination(db, caller, fresh) };
}

export function removeDestinationFor(
  db: Db,
  caller: Caller,
  request: Request | null,
  id: string,
): void {
  requireWrite(caller);
  accountReach(caller);
  const row = oneDestination(db, caller, id);
  if (removeDestination(db, caller.userId, row.id))
    auditKey(caller, request, "destination.removed", {
      type: "destination",
      id: row.id,
      label: destinationName(row),
    });
}

/** Mails an email destination its confirmation link again. */
export async function resendDestinationFor(db: Db, caller: Caller, id: string) {
  requireWrite(caller);
  accountReach(caller);
  const row = oneDestination(db, caller, id);
  if (row.kind !== "email")
    throw bad("Only an email address waits for a link.");
  const resent = settle(await resendTeamLink(db, teamOf(db, caller), row.id));
  if (resent.confirmed)
    return {
      sent: false,
      confirmed: true,
      destination: fullDestination(db, caller, row),
    };
  if (!resent.sent)
    throw new ApiError(
      429,
      "No link went out just now. Try again later.",
      "rate_limited",
    );
  return {
    sent: true,
    confirmed: false,
    destination: fullDestination(db, caller, row),
  };
}

/** One test alert to one destination. A destination that refuses it answers `sent: false` with why. */
export async function testDestinationFor(
  db: Db,
  caller: Caller,
  id: string,
  now: number,
) {
  requireWrite(caller);
  accountReach(caller);
  const row = oneDestination(db, caller, id);
  const test = await testTeamDestination(db, teamOf(db, caller), row.id, now);
  if (test.ok) return { sent: true, error: null };
  const wait = (key: string) => ({
    "retry-after": String(retryAfterSeconds(key, now)),
  });
  switch (test.reason) {
    case "limit":
      throw new ApiError(
        429,
        test.error,
        "rate_limited",
        wait(`manual:${caller.userId}`),
      );
    case "mail-limit":
      throw new ApiError(
        429,
        test.error,
        "rate_limited",
        wait(`test-email:${row.id}`),
      );
    case "missing":
      throw new ApiError(404, test.error, "not_found");
    case "plan":
      throw new ApiError(422, test.error, "limit_reached");
    case "unconfirmed":
      throw new ApiError(409, test.error, "conflict");
    case "refused":
      return { sent: false, error: test.error };
  }
}

// ---------------------------------------------------------------------------
// A page's alert settings.

export function alertSettingsResource(db: Db, page: StatusPage) {
  const ticked = pageTicked(db, page.id).filter(
    (d) => !d.id.startsWith(MEMBER_PREFIX),
  );
  return {
    pageId: page.id,
    alertsEnabled: page.alertsEnabled,
    alertOwnerEmail: page.alertOwnerEmail,
    repeatAlertMinutes: page.repeatAlertMinutes,
    regionHoldMinutes: page.regionHoldMinutes,
    monthlyReport: page.monthlyReport,
    destinationIds: ticked.map((d) => d.id),
    destinations: ticked.map((d) => ({
      id: d.id,
      kind: d.kind,
      name: destinationName(d),
      confirmed: d.confirmedAt !== null,
      available: true,
    })),
    memberIds: tickedMembers(db, page.id),
    escalationPolicyId: page.escalationPolicyId,
    ackTimeoutMinutes: page.ackTimeoutMinutes,
    subscriberOutageMinutes: page.subscriberOutageMinutes,
  };
}

export function getAlertSettings(db: Db, caller: Caller, pageId: string) {
  const page = callerPage(caller, pageId, true);
  return { settings: alertSettingsResource(db, page) };
}

/** What `updateAlertSettings` saves, from a JSON body; what is left out stays. */
export function patchAlertSettings(
  db: Db,
  caller: Caller,
  request: Request | null,
  pageId: string,
  body: Record<string, unknown>,
  now: number,
) {
  requireWrite(caller);
  const page = callerPage(caller, pageId, true);
  const fields = [
    "alertsEnabled",
    "alertOwnerEmail",
    "repeatAlertMinutes",
    "regionHoldMinutes",
    "monthlyReport",
    "destinationIds",
    "memberIds",
    "escalationPolicyId",
    "ackTimeoutMinutes",
    "subscriberOutageMinutes",
  ];
  if (!fields.some((f) => body[f] !== undefined))
    throw bad(`Nothing to change. Send ${fields.join(", ")}.`);
  const repeat = given(
    body,
    "repeatAlertMinutes",
    whole,
    page.repeatAlertMinutes,
  );
  if (repeat < 0 || repeat > 24 * 60)
    throw bad("repeatAlertMinutes is a whole number from 0 to 1440.");
  const hold =
    body.regionHoldMinutes === undefined
      ? undefined
      : whole(body.regionHoldMinutes, "regionHoldMinutes");
  if (hold !== undefined && (hold < 0 || hold > 60))
    throw bad("regionHoldMinutes is a whole number from 0 to 60.");
  const monthlyReport =
    body.monthlyReport === undefined
      ? undefined
      : flag(body.monthlyReport, "monthlyReport");
  const current = pageTicked(db, page.id)
    .filter((d) => !d.id.startsWith(MEMBER_PREFIX))
    .map((d) => d.id);
  let destinationIds = current;
  if (body.destinationIds !== undefined) {
    destinationIds = texts(body.destinationIds, "destinationIds");
    const owned = new Set(
      accountDestinations(db, caller.userId).map((d) => d.id),
    );
    const unknown = destinationIds.find((id) => !owned.has(id));
    if (unknown !== undefined)
      throw bad(
        `destinationIds names the account's destinations; no such destination: ${unknown}.`,
      );
  }
  let memberIds = tickedMembers(db, page.id);
  if (body.memberIds !== undefined) {
    memberIds = texts(body.memberIds, "memberIds");
    const people = new Set(
      teamMembers(db, caller.userId)
        .filter((m) => m.userId !== caller.userId)
        .map((m) => m.userId),
    );
    const unknown = memberIds.find((id) => !people.has(id));
    if (unknown !== undefined)
      throw bad(
        `memberIds names people on the team besides the owner; no such person: ${unknown}.`,
      );
  }
  const policyId =
    body.escalationPolicyId === undefined
      ? undefined
      : textOrNull(body.escalationPolicyId, "escalationPolicyId");
  if (policyId !== undefined && !onCallOn())
    throw new ApiError(
      422,
      "On-call is turned off on this server.",
      "limit_reached",
    );
  const ack =
    body.ackTimeoutMinutes === undefined
      ? undefined
      : whole(body.ackTimeoutMinutes, "ackTimeoutMinutes");
  if (ack !== undefined && !onCallOn())
    throw new ApiError(
      422,
      "Acknowledgements come with on-call.",
      "limit_reached",
    );
  let outage: AlertSettingsInput["subscriberOutage"];
  if (body.subscriberOutageMinutes !== undefined) {
    const minutes = whole(
      body.subscriberOutageMinutes,
      "subscriberOutageMinutes",
    );
    if (minutes < -1 || minutes > 24 * 60)
      throw bad(
        "subscriberOutageMinutes is a whole number from 0 to 1440, or -1 to never tell subscribers.",
      );
    outage = minutes === -1 ? "never" : String(minutes);
  }
  const team = {
    id: caller.userId,
    ownerEmail: ownerEmailOf(db, caller.userId),
    role: callerRole(db, caller) ?? ("member" as const),
  };
  const saved = settle(
    saveAlertSettings(
      db,
      team,
      page,
      {
        alertsEnabled: given(body, "alertsEnabled", flag, page.alertsEnabled),
        alertOwnerEmail: given(
          body,
          "alertOwnerEmail",
          flag,
          page.alertOwnerEmail,
        ),
        repeatAlertMinutes: String(repeat),
        regionHold: hold === undefined ? undefined : String(hold),
        monthlyReport,
        destinationIds,
        memberIds,
        policyId,
        ackTimeoutMinutes: ack,
        subscriberOutage: outage,
      },
      now,
    ),
  );
  for (const event of saved.events)
    auditKey(caller, request, event.action, event.target, event.detail);
  return {
    settings: alertSettingsResource(db, callerPage(caller, pageId, true)),
  };
}

/** One test alert to every destination the page sends to, as saved. */
export async function testPageAlertsFor(
  db: Db,
  caller: Caller,
  pageId: string,
  now: number,
) {
  requireWrite(caller);
  const page = callerPage(caller, pageId, true);
  const test = await sendPageTestAlert(db, teamOf(db, caller), page, now);
  if (!test.ok) {
    const wait = (key: string) => ({
      "retry-after": String(retryAfterSeconds(key, now)),
    });
    switch (test.reason) {
      case "limit":
        throw new ApiError(
          429,
          test.error,
          "rate_limited",
          wait(`manual:${caller.userId}`),
        );
      case "mail-limit":
        throw new ApiError(
          429,
          test.error,
          "rate_limited",
          wait(`test-email:${page.id}`),
        );
      default:
        throw new ApiError(409, test.error, "conflict");
    }
  }
  return {
    sent: test.sends.every((s) => s.ok),
    emailSkipped: test.emailSkipped,
    results: test.sends.map((s) => ({
      destinationId: s.destinationId,
      kind: s.channel,
      name: s.name,
      sent: s.ok,
      error: s.error,
    })),
  };
}

// ---------------------------------------------------------------------------
// A page's subscribers.

export const SUBSCRIBER_KINDS = [
  "email",
  "webhook",
  "slack",
  "discord",
  "teams",
] as const;

export function subscriberResource(
  caller: Pick<Caller, "write">,
  row: Subscriber,
) {
  return {
    id: row.id,
    pageId: row.pageId,
    kind: row.kind,
    // An address; a webhook's host, as its URL is a secret; a channel's name.
    target: subscriberTarget(row),
    confirmed: row.confirmedAt !== null,
    confirmedAt:
      row.confirmedAt === null ? null : new Date(row.confirmedAt).toISOString(),
    monitorIds: subscriberMonitorIds(row),
    // The signing secret of a webhook, for the receiver; to a key that writes.
    secret: caller.write && row.kind === "webhook" ? row.secret : null,
    createdAt: row.createdAt.toISOString(),
  };
}

/** A page's subscribers, newest first, with the counts and the allowance. */
export function listSubscribers(
  db: Db,
  caller: Caller,
  pageId: string,
  query: {
    limit?: unknown;
    cursor?: unknown;
    kind?: unknown;
    status?: unknown;
  },
) {
  const page = callerPage(caller, pageId);
  const limit = listLimit(query.limit);
  const after = readCursor(query.cursor);
  const kind =
    query.kind === undefined || query.kind === null || query.kind === ""
      ? null
      : String(query.kind);
  if (kind !== null && !(SUBSCRIBER_KINDS as readonly string[]).includes(kind))
    throw bad(`kind is one of ${SUBSCRIBER_KINDS.join(", ")}.`);
  const status =
    query.status === undefined || query.status === null || query.status === ""
      ? null
      : String(query.status);
  if (status !== null && status !== "confirmed" && status !== "unconfirmed")
    throw bad("status is confirmed or unconfirmed.");
  const where = and(
    eq(subscriber.pageId, page.id),
    kind === null
      ? undefined
      : eq(subscriber.kind, kind as (typeof SUBSCRIBER_KINDS)[number]),
    status === "confirmed" ? isNotNull(subscriber.confirmedAt) : undefined,
    status === "unconfirmed" ? isNull(subscriber.confirmedAt) : undefined,
    after
      ? or(
          lt(subscriber.createdAt, new Date(after.at)),
          and(
            eq(subscriber.createdAt, new Date(after.at)),
            lt(subscriber.id, after.id),
          ),
        )
      : undefined,
  );
  const rows = db
    .select()
    .from(subscriber)
    .where(where)
    .orderBy(desc(subscriber.createdAt), desc(subscriber.id))
    .limit(limit + 1)
    .all();
  const shown = rows.slice(0, limit);
  const last = shown[shown.length - 1];
  const tally = db
    .select({
      kind: subscriber.kind,
      total: count(),
      confirmed: count(subscriber.confirmedAt),
    })
    .from(subscriber)
    .where(eq(subscriber.pageId, page.id))
    .groupBy(subscriber.kind)
    .all();
  const byKind: Record<string, number> = {};
  for (const k of SUBSCRIBER_KINDS) byKind[k] = 0;
  for (const t of tally) byKind[t.kind] = t.total;
  const total = tally.reduce((n, t) => n + t.total, 0);
  const confirmed = tally.reduce((n, t) => n + t.confirmed, 0);
  return {
    subscribers: shown.map((r) => subscriberResource(caller, r)),
    cursor:
      rows.length > limit && last
        ? writeCursor({ at: last.createdAt.getTime(), id: last.id })
        : null,
    counts: { total, confirmed, unconfirmed: total - confirmed, byKind },
    allowance: {
      cap: serverLimits().subscribersPerPage,
      confirmed: confirmedSubscriberCount(db, page.id),
    },
  };
}

/** Email confirmations the API may start for one team in an hour. */
const API_SUBSCRIBES = { limit: 100, windowMs: 60 * 60_000 };
/** And in a day: the confirmations go to strangers, in the page's name. */
const API_SUBSCRIBES_DAY = { limit: 200, windowMs: 24 * 60 * 60_000 };

/**
 * The monitors a subscriber follows, from a body: the page's own, none or
 * all of them meaning the whole page (an empty list).
 */
function followedMonitors(
  db: Db,
  page: StatusPage,
  value: unknown,
): { ids: string[]; names: string[] } {
  if (value === undefined || value === null) return { ids: [], names: [] };
  const wanted = texts(value, "monitorIds");
  const monitors = db
    .select({ id: monitor.id, name: monitor.name })
    .from(monitor)
    .where(and(eq(monitor.pageId, page.id), liveMonitor))
    .all();
  const known = new Set(monitors.map((m) => m.id));
  const unknown = wanted.find((id) => !known.has(id));
  if (unknown !== undefined)
    throw bad(
      `monitorIds names this page's monitors; no such monitor: ${unknown}.`,
    );
  const chosen = monitors.filter((m) => wanted.includes(m.id));
  if (chosen.length === 0 || chosen.length === monitors.length)
    return { ids: [], names: [] };
  return { ids: chosen.map((m) => m.id), names: chosen.map((m) => m.name) };
}

/**
 * Adds a subscriber: an email address, which gets the confirmation mail
 * the public form sends and is not subscribed until its link is opened, or
 * a webhook (a Discord or Teams channel when the URL is one of theirs),
 * which is confirmed at once.
 */
export async function addSubscriberFor(
  db: Db,
  caller: Caller,
  request: Request | null,
  pageId: string,
  body: Record<string, unknown>,
  now: number,
) {
  requireWrite(caller);
  const page = callerPage(caller, pageId);
  const hasEmail = body.email !== undefined;
  const hasUrl = body.url !== undefined;
  if (hasEmail === hasUrl)
    throw bad("Send email for an address, or url for a webhook.");
  const followed = followedMonitors(db, page, body.monitorIds);
  if (hasUrl) {
    const added = settle(
      await addOwnerSubscriber(
        db,
        { id: caller.userId },
        page,
        body.url,
        followed.ids,
        now,
      ),
    );
    if (added.kind === "channel")
      auditKey(
        caller,
        request,
        "channel.added",
        { type: "subscriber", id: added.id, label: added.label },
        page.name,
      );
    else
      auditKey(
        caller,
        request,
        "webhook.added",
        { type: "subscriber", id: added.id, label: added.host },
        page.name,
      );
    const row = db
      .select()
      .from(subscriber)
      .where(eq(subscriber.id, added.id))
      .get();
    if (!row) throw new ApiError(500, "The subscriber vanished.", "internal");
    return {
      subscriber: subscriberResource(caller, row),
      created: true,
      confirmationSent: null,
    };
  }
  const email = text(body.email, "email").trim();
  if (!env.smtp)
    throw bad(
      "This server sends no email (SMTP_HOST is not set), so it cannot take an email subscriber. Add a webhook, Discord or Teams channel instead.",
    );
  if (!EMAIL_SHAPE.test(email) || email.length > 254)
    throw bad("email has to be a full address, like you@example.com.");
  // A private page's subscribers are people who may see it.
  if (page.isPrivate && !mayView(db, page, email))
    throw bad(
      "That address may not see this private page. Allow it under the page's viewers first.",
    );
  const address = email.toLowerCase();
  const before = db
    .select()
    .from(subscriber)
    .where(and(eq(subscriber.pageId, page.id), eq(subscriber.email, address)))
    .get();
  if (before?.confirmedAt != null)
    throw new ApiError(409, "That address is already subscribed.", "conflict");
  // The hour is charged first: a team held to it does not use up the day.
  const over = [
    {
      key: `subscribe-api:${caller.userId}`,
      w: API_SUBSCRIBES,
      per: "an hour",
    },
    {
      key: `subscribe-api-day:${caller.userId}`,
      w: API_SUBSCRIBES_DAY,
      per: "a day",
    },
  ].find(({ key, w }) => rateLimited(key, now, 1, w));
  if (over)
    throw new ApiError(
      429,
      `A team adds at most ${over.w.limit} subscribers by email ${over.per} through the API. Try again later.`,
      "rate_limited",
      { "retry-after": String(retryAfterSeconds(over.key, now)) },
    );
  const started = startSubscription(
    db,
    page,
    email,
    followed.ids,
    followed.names,
    now,
  );
  if (started.status === "full")
    throw new ApiError(
      422,
      `The list is full at ${serverLimits().subscribersPerPage.toLocaleString("en-US")}.`,
      "limit_reached",
    );
  let confirmationSent = false;
  if (started.status === "confirm" && !started.held)
    confirmationSent = await started.send().then(
      () => true,
      (err: unknown) => {
        console.error("[subscribers] confirmation failed", err);
        return false;
      },
    );
  const row = db
    .select()
    .from(subscriber)
    .where(and(eq(subscriber.pageId, page.id), eq(subscriber.email, address)))
    .get();
  if (!row) throw new ApiError(500, "The subscriber vanished.", "internal");
  if (!before)
    auditKey(
      caller,
      request,
      "subscriber.added",
      { type: "subscriber", id: row.id, label: address },
      page.name,
    );
  return {
    subscriber: subscriberResource(caller, row),
    created: before === undefined,
    confirmationSent,
  };
}

export function removeSubscriberFor(
  db: Db,
  caller: Caller,
  request: Request | null,
  pageId: string,
  id: string,
): void {
  requireWrite(caller);
  const page = callerPage(caller, pageId);
  const found = ownedSubscriber(db, caller.userId, id);
  if (!found || found.pageId !== page.id)
    throw new ApiError(404, "No such subscriber on this page.", "not_found");
  removeOwnedSubscriber(db, caller.userId, found.id);
  auditKey(
    caller,
    request,
    "subscriber.removed",
    { type: "subscriber", id: found.id, label: subscriberLabel(found) },
    found.pageName,
  );
}

// ---------------------------------------------------------------------------
// The team.

function memberResource(m: TeamMember) {
  return {
    id: m.memberId,
    userId: m.userId,
    name: m.name,
    email: m.email,
    role: m.role,
    twoFactor: m.twoFactor,
    joinedAt: m.joinedAt.toISOString(),
  };
}

export function getTeam(db: Db, caller: Caller, now: number) {
  requireManager(db, caller, false);
  accountReach(caller);
  const limits = serverLimits();
  const org = db
    .select({
      name: organization.name,
      requireTwoFactor: organization.requireTwoFactor,
    })
    .from(organization)
    .where(eq(organization.id, caller.userId))
    .get();
  return {
    team: {
      id: caller.userId,
      name: org?.name ?? "",
      ownerEmail: ownerEmailOf(db, caller.userId),
      requireTwoFactor: org?.requireTwoFactor === true,
      seats: {
        used: seatsUsed(db, caller.userId),
        max: limits.maxTeam,
      },
    },
    members: teamMembers(db, caller.userId).map(memberResource),
    invitations: pendingInvites(db, caller.userId, now).map((i) => ({
      id: i.id,
      email: i.email,
      role: i.role,
      expiresAt: i.expiresAt.toISOString(),
    })),
  };
}

/** Invites by email as an admin or a member; a second call with the same role is a reminder. */
export async function inviteMemberFor(
  db: Db,
  caller: Caller,
  request: Request | null,
  body: Record<string, unknown>,
  now: number,
) {
  const role = requireManager(db, caller, true);
  accountReach(caller);
  const checked = settle(
    checkInvite(
      db,
      { id: caller.userId, role },
      { email: body.email, role: body.role },
      now,
    ),
  );
  const personId =
    caller.oauth?.personId ?? caller.key.createdBy ?? caller.userId;
  const person = db
    .select({ id: user.id, name: user.name, email: user.email })
    .from(user)
    .where(eq(user.id, personId))
    .get();
  const inviter =
    person ??
    db
      .select({ id: user.id, name: user.name, email: user.email })
      .from(user)
      .where(eq(user.id, caller.userId))
      .get();
  if (!inviter) throw new ApiError(500, "The inviter vanished.", "internal");
  const team = db
    .select({ name: organization.name })
    .from(organization)
    .where(eq(organization.id, caller.userId))
    .get();
  const invited = settle(
    await createInvitation(
      db,
      { id: caller.userId, name: team?.name ?? "" },
      inviter,
      checked,
      now,
    ),
  );
  auditKey(
    caller,
    request,
    "person.invited",
    { type: "person", label: invited.email },
    invited.role,
  );
  return {
    invitation: {
      id: invited.id,
      email: invited.email,
      role: invited.role,
      expiresAt: invited.expiresAt.toISOString(),
      mailed: invited.mailed,
    },
    renewed: checked.earlier?.role === checked.role,
  };
}

export function cancelInvitationFor(
  db: Db,
  caller: Caller,
  request: Request | null,
  id: string,
  now: number,
): void {
  requireManager(db, caller, true);
  accountReach(caller);
  const cancelled = settle(cancelInvitation(db, caller.userId, id, now));
  auditKey(caller, request, "invitation.cancelled", {
    type: "person",
    label: cancelled.email,
  });
}

/** Makes a member an admin or an admin a member. The owner's role never changes. */
export function changeRoleFor(
  db: Db,
  caller: Caller,
  request: Request | null,
  memberId: string,
  body: Record<string, unknown>,
) {
  requireManager(db, caller, true);
  accountReach(caller);
  if (body.role !== "admin" && body.role !== "member")
    throw bad("role is admin or member.");
  const { target, changed } = settle(
    setMemberRole(db, caller.userId, memberId, body.role),
  );
  if (changed)
    auditKey(
      caller,
      request,
      "role.changed",
      { type: "person", id: target.userId, label: target.email },
      `${target.role} to ${body.role}`,
    );
  // An admin made a member: the invitations they sent go.
  if (body.role === "member")
    for (const email of cancelInvitesBy(db, caller.userId, target.userId))
      auditKey(
        caller,
        request,
        "invitation.cancelled",
        { type: "person", label: email },
        `sent by ${target.email}`,
      );
  const fresh = teamMembers(db, caller.userId).find(
    (m) => m.memberId === memberId,
  );
  return { member: memberResource(fresh ?? { ...target, role: body.role }) };
}

/**
 * Removes a person from the team. The API keys they made stop working and
 * the invitations they sent are cancelled. The owner stays.
 */
export async function removeMemberFor(
  db: Db,
  caller: Caller,
  request: Request | null,
  memberId: string,
): Promise<void> {
  requireManager(db, caller, true);
  accountReach(caller);
  const { target, gone } = settle(
    removeTeamMember(db, caller.userId, memberId),
  );
  auditKey(caller, request, "person.removed", {
    type: "person",
    id: target.userId,
    label: target.email,
  });
  for (const email of gone.invitations)
    auditKey(
      caller,
      request,
      "invitation.cancelled",
      { type: "person", label: email },
      `sent by ${target.email}`,
    );
  for (const key of gone.keys)
    auditKey(
      caller,
      request,
      "api-key.revoked",
      { type: "api-key", id: key.id, label: `${key.name} (${key.prefix}...)` },
      `made by ${target.email}`,
    );
}

// ---------------------------------------------------------------------------
// API keys.

export function apiKeyResource(k: ApiKey) {
  return {
    id: k.id,
    name: k.name,
    prefix: k.prefix,
    access: k.access,
    pageId: k.pageId,
    madeBy: k.oauthApp,
    createdAt: k.createdAt.toISOString(),
    lastUsedAt:
      k.lastUsedAt === null ? null : new Date(k.lastUsedAt).toISOString(),
  };
}

/** Whether a key is within a caller's reach: a one-page key sees the keys held to its page. */
function keyInReach(caller: Caller, k: ApiKey): boolean {
  return caller.key.pageId === null || k.pageId === caller.key.pageId;
}

/** Throws for a token held to one app, which reaches no key. */
function keysReach(caller: Caller): void {
  if (caller.oauth?.appId)
    throw new ApiError(
      403,
      "This token is held to one app; it does not reach the account's keys.",
      "out_of_reach",
    );
}

export function listKeys(db: Db, caller: Caller) {
  requireManager(db, caller, false);
  keysReach(caller);
  const keys = listApiKeys(db, caller.userId).filter((k) =>
    keyInReach(caller, k),
  );
  return { keys: keys.map((k) => apiKeyResource(k)) };
}

/**
 * Makes a key, no broader than the one making it: not more access, and, from
 * a key held to one page, only for that page. A key made by a connected app's
 * token is deleted when the person disconnects the app or revokes its access;
 * it keeps working if the grant only runs out. The secret is in the answer
 * and nowhere else.
 */
export function createKeyFor(
  db: Db,
  caller: Caller,
  request: Request | null,
  body: Record<string, unknown>,
  now: number,
) {
  requireManager(db, caller, true);
  keysReach(caller);
  const access = body.access === undefined ? "read" : body.access;
  if (access !== "read" && access !== "write")
    throw bad("access is read or write.");
  const held = caller.key.pageId;
  const pageId =
    body.pageId === undefined ? held : textOrNull(body.pageId, "pageId");
  if (held !== null && pageId !== held)
    throw new ApiError(
      403,
      "This key reaches one page; it can only make keys for that page.",
      "out_of_reach",
    );
  const made = settle(
    createTeamKey(
      db,
      { id: caller.userId },
      {
        name: text(body.name ?? "", "name"),
        access,
        pageId,
        createdBy: caller.key.createdBy,
        // A key a connected app makes goes when the person ends the connection.
        oauthGrantId: caller.oauth?.grantId ?? null,
        oauthApp: caller.oauth?.clientName ?? null,
      },
      now,
    ),
  );
  auditKey(
    caller,
    request,
    "api-key.created",
    {
      type: "api-key",
      id: made.row.id,
      label: `${made.row.name} (${made.row.prefix}...)`,
    },
    access,
  );
  return {
    key: apiKeyResource(made.row),
    secret: made.secret,
  };
}

export function revokeKeyFor(
  db: Db,
  caller: Caller,
  request: Request | null,
  id: string,
): void {
  requireManager(db, caller, true);
  keysReach(caller);
  const found = db
    .select()
    .from(apiKey)
    .where(and(eq(apiKey.id, id), eq(apiKey.userId, caller.userId)))
    .get();
  if (!found || !keyInReach(caller, found))
    throw new ApiError(404, "No such key for this key.", "not_found");
  if (deleteApiKey(db, caller.userId, found.id))
    auditKey(caller, request, "api-key.revoked", {
      type: "api-key",
      id: found.id,
      label: `${found.name} (${found.prefix}...)`,
    });
}
