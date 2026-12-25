import { and, eq, gt, isNotNull, isNull, lte, sql } from "drizzle-orm";
import type { Db } from "@/db";
import {
  alert as alertTable,
  alertDestination,
  alertSource,
  alertSourceDestination,
  alertSourceMember,
  member,
  statusPage,
  user,
  type Alert,
  type AlertDestinationRow,
  type AlertSource,
} from "@/db/schema";
import {
  alertPushoverTag,
  cancelPushoverEmergency,
  describeAlert,
  destinationTarget,
  sendAlerts,
  type AlertDestination,
  type AlertEvent,
  type AlertKind,
  type AlertResult,
} from "./alerts";
import {
  MEMBER_PREFIX,
  pageDestinations,
  pageTicked,
  destinationOf,
} from "./alert-destinations";
import {
  dueWork,
  finishPage,
  pagedBefore,
  type DuePage,
  restartEscalation,
  sentPages,
  startEscalation,
  stopEscalation,
} from "./escalation";
import { ACCOUNT_METHOD, personDestination } from "./people";
import { inTeam } from "./schedules";
import { onCallOn } from "./on-call";
import { recordDelivery } from "./deliveries";
import { env } from "./env";
import { signState } from "./oauth-state";
import { alertPageLink } from "./on-call-place";

/**
 * Telling people about alerts from sources: where an alert goes, the
 * message, the repeats while nobody has acknowledged it, and stopping
 * Pushover's emergency repeats once someone has. A monitor's outage is
 * told by the scheduler as before; its alert only adds the acknowledge
 * links and stops the "still down" repeats.
 */

export type SendFn = (
  destinations: AlertDestination[],
  event: AlertEvent,
) => Promise<AlertResult[]>;

export interface PagingDeps {
  send: SendFn;
  fetch: typeof fetch;
}

const liveDeps: PagingDeps = { send: sendAlerts, fetch };

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60_000;

/** How long the links in an alert email work. */
export const ACTION_TTL_MS = 7 * DAY_MS;
/** How long Pushover may report an acknowledgement; its repeats stop after 3 hours. */
export const PUSHOVER_ACK_TTL_MS = DAY_MS;

export const ACT_PURPOSE = "alert-act";
export const PUSHOVER_PURPOSE = "alert-pushover";

/** Email repeats at most this often, and this many times an alert, like monitors' "still down". */
export const EMAIL_REPEAT_MS = 30 * MINUTE_MS;
export const EMAIL_REPEATS = 24;

function appBase(): string {
  return env.appUrl.replace(/\/$/, "");
}

/** The signed links in an alert email: each opens a page that asks before it acts. */
export function actionLinks(
  alertId: string,
  now: number,
): { acknowledge: string; resolve: string } {
  const link = (act: "acknowledge" | "resolve") =>
    `${appBase()}/alerts/act/${signState(ACT_PURPOSE, { a: alertId, act }, now, ACTION_TTL_MS)}`;
  return { acknowledge: link("acknowledge"), resolve: link("resolve") };
}

/** Where Pushover reports that someone acknowledged an emergency notice. */
export function pushoverCallback(alertId: string, now: number): string {
  return `${appBase()}/api/alerts/pushover/${signState(PUSHOVER_PURPOSE, { a: alertId }, now, PUSHOVER_ACK_TTL_MS)}`;
}

export function alertDashboardUrl(alert: Pick<Alert, "id" | "pageId">): string {
  return `${appBase()}/app/${alert.pageId}/alerts/${alert.id}`;
}

/**
 * The destinations and team members a source ticked, as rows the page's
 * list would have. A member counts while they are in the team and the
 * team is open.
 */
export function sourceTicked(
  db: Db,
  sourceId: string,
  teamId: string,
): AlertDestinationRow[] {
  const rows = db
    .select({ d: alertDestination })
    .from(alertSourceDestination)
    .innerJoin(
      alertDestination,
      eq(alertDestination.id, alertSourceDestination.destinationId),
    )
    .where(eq(alertSourceDestination.sourceId, sourceId))
    .all()
    .map((r) => r.d)
    .sort(
      (a, b) =>
        a.createdAt.getTime() - b.createdAt.getTime() ||
        a.id.localeCompare(b.id),
    );
  const people = db
    .select({
      userId: user.id,
      email: user.email,
      name: user.name,
      joinedAt: member.createdAt,
    })
    .from(alertSourceMember)
    .innerJoin(
      member,
      and(
        eq(member.organizationId, teamId),
        eq(member.userId, alertSourceMember.userId),
      ),
    )
    .innerJoin(user, eq(user.id, alertSourceMember.userId))
    .where(eq(alertSourceMember.sourceId, sourceId))
    .all();
  for (const p of people) {
    rows.push({
      id: `${MEMBER_PREFIX}${p.userId}`,
      userId: teamId,
      kind: "email",
      target: p.email,
      secret: null,
      eu: false,
      emergency: false,
      label: p.name || null,
      externalId: null,
      token: null,
      confirmedAt: p.joinedAt,
      createdAt: p.joinedAt,
    });
  }
  return rows;
}

/** A source's own list, as destinations: confirmed and deduped. */
function sourceDestinations(rows: AlertDestinationRow[]): AlertDestination[] {
  const out: AlertDestination[] = [];
  const emails = new Set<string>();
  for (const row of rows) {
    const d = destinationOf(row);
    if (!d) continue;
    if (d.kind === "email") {
      if (emails.has(d.to.toLowerCase())) continue;
      emails.add(d.to.toLowerCase());
    }
    out.push(d);
  }
  return out;
}

export interface AlertContext {
  page: typeof statusPage.$inferSelect;
  ownerEmail: string;
  source: AlertSource | null;
}

export function alertContext(db: Db, a: Alert): AlertContext | null {
  const row = db
    .select({ page: statusPage, ownerEmail: user.email })
    .from(statusPage)
    .innerJoin(user, eq(user.id, statusPage.userId))
    .where(eq(statusPage.id, a.pageId))
    .get();
  if (!row) return null;
  const source = a.sourceId
    ? (db
        .select()
        .from(alertSource)
        .where(eq(alertSource.id, a.sourceId))
        .get() ?? null)
    : null;
  return { page: row.page, ownerEmail: row.ownerEmail, source };
}

/**
 * Where an alert goes: its source's own list when it has one, else the
 * page's, which is null while the page has alerts off.
 */
export function alertDestinations(
  db: Db,
  a: Alert,
  ctx = alertContext(db, a),
): AlertDestination[] | null {
  if (!ctx) return null;
  if (ctx.source?.ownRouting)
    return sourceDestinations(sourceTicked(db, ctx.source.id, ctx.page.userId));
  return pageDestinations(
    ctx.page,
    ctx.ownerEmail,
    pageTicked(db, ctx.page.id),
  );
}

/** A few lines of the sender's details for the message. */
export function detailLines(details: string | null): string[] {
  if (!details) return [];
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(details) as Record<string, unknown>;
  } catch {
    return [];
  }
  const lines: string[] = [];
  const description = parsed.description;
  if (typeof description === "string" && description.trim() !== "")
    lines.push(description.trim().slice(0, 500));
  const fields = parsed.details;
  if (fields && typeof fields === "object" && !Array.isArray(fields))
    for (const [k, v] of Object.entries(fields as Record<string, unknown>)) {
      if (lines.length >= 8) break;
      const value = typeof v === "string" ? v : JSON.stringify(v);
      lines.push(`${k}: ${value}`.slice(0, 200));
    }
  return lines;
}

/** The message for a source's alert. */
export function sourceAlertEvent(
  a: Alert,
  ctx: AlertContext,
  kind: Extract<
    AlertKind,
    "alert-triggered" | "alert-page" | "alert-repeat" | "alert-resolved"
  >,
  now: number,
): AlertEvent {
  const open = kind !== "alert-resolved";
  return {
    kind,
    page: ctx.page.name,
    monitor: a.summary,
    url: "",
    ...alertPageLink(ctx.page),
    dashboardUrl: alertDashboardUrl(a),
    alertId: a.id,
    alert: {
      number: a.number,
      severity: a.severity,
      summary: a.summary,
      source:
        ctx.source?.name ??
        (a.via === "monitor" ? "the page's checks" : "a removed source"),
      affected: a.affected,
      detail: detailLines(a.details),
      openedAt: a.createdAt,
      resolvedBy: a.resolvedBy,
    },
    ...(open
      ? {
          actions: actionLinks(a.id, now),
          pushoverCallback: pushoverCallback(a.id, now),
        }
      : {}),
    now,
  };
}

/** One delivery row per destination an alert went to. */
export function recordAlertResults(
  db: Db,
  pageId: string,
  destinations: AlertDestination[],
  event: AlertEvent,
  results: AlertResult[],
  now: number,
): void {
  const { subject } = describeAlert(event);
  const byId = new Map(destinations.map((d) => [d.id, d]));
  for (const r of results) {
    const d = byId.get(r.destinationId);
    recordDelivery(
      db,
      {
        pageId,
        kind: "alert",
        channel: r.channel,
        target: d ? destinationTarget(d) : r.channel,
        destinationId: r.destinationId,
        event: event.kind,
        subject,
        payload: { event },
      },
      r.ok
        ? { ok: true, messageId: r.messageId }
        : {
            ok: false,
            error: new Error(r.error ?? "failed"),
            refused: r.refused,
          },
      now,
    );
  }
}

/** Sends an event and records each destination's outcome. */
export async function sendAndRecord(
  db: Db,
  pageId: string,
  destinations: AlertDestination[],
  event: AlertEvent,
  deps: PagingDeps = liveDeps,
  now = event.now,
): Promise<void> {
  if (destinations.length === 0) return;
  const results = await deps.send(destinations, event);
  recordAlertResults(db, pageId, destinations, event, results, now);
}

/**
 * Pages for a source's alert that just opened, or tells that it was
 * resolved. Marks when it went, which the repeats count from.
 */
export async function announce(
  db: Db,
  a: Alert,
  kind: "alert-triggered" | "alert-resolved",
  now: number,
  deps: PagingDeps = liveDeps,
  skipSlack: string | null = null,
): Promise<void> {
  if (!a.sourceId) return;
  const ctx = alertContext(db, a);
  if (!ctx) return;
  // The channel where Resolve was pressed shows it on the message already.
  const destinations = alertDestinations(db, a, ctx)?.filter(
    (d) => !(skipSlack && d.kind === "slack" && d.channelKey === skipSlack),
  );
  if (kind === "alert-triggered") {
    const emails = destinations?.some((d) => d.kind === "email") ?? false;
    db.update(alertTable)
      .set({ notifiedAt: now, ...(emails ? { emailedAt: now } : {}) })
      .where(eq(alertTable.id, a.id))
      .run();
  }
  if (!destinations || destinations.length === 0) return;
  await sendAndRecord(
    db,
    a.pageId,
    destinations,
    sourceAlertEvent(a, ctx, kind, now),
    deps,
    now,
  );
}

/**
 * Stops Pushover's emergency repeats for an alert, once someone has
 * acknowledged or resolved it: a source's alerts by their own tag, a
 * monitor's by the monitor's.
 */
export async function stopEmergencies(
  db: Db,
  a: Alert,
  deps: PagingDeps = liveDeps,
): Promise<void> {
  const destinations = alertDestinations(db, a) ?? [];
  // A source's alert keeps its own tag after its source is removed.
  const tag =
    a.via !== "monitor"
      ? alertPushoverTag(a.id)
      : a.monitorId
        ? `statoss-${a.monitorId.replace(/[^\w-]/g, "")}`
        : null;
  if (!tag) return;
  // People paged by an escalation got the alert's own tag, whatever it is.
  const people = sentPages(db, a.id).flatMap((p) => {
    const d = personDestination(db, p.userId, p.method);
    return d ? [d] : [];
  });
  const sent = new Set<string>();
  await Promise.all([
    ...destinations.flatMap((d) =>
      d.kind === "pushover" && d.emergency
        ? [cancelPushoverEmergency(deps.fetch, d.token, tag)]
        : [],
    ),
    ...people.flatMap((d) => {
      if (d.kind !== "pushover" || !d.emergency) return [];
      const key = `${d.token}:${d.user}`;
      if (sent.has(key)) return [];
      sent.add(key);
      return [
        cancelPushoverEmergency(deps.fetch, d.token, alertPushoverTag(a.id)),
      ];
    }),
  ]);
}

/**
 * The repeats: each source's triggered alert goes out again every
 * `repeatMinutes` until someone acknowledges or resolves it. Email rides
 * along at most every 30 minutes, 24 times an alert. Everything it needs
 * is on the alert's row, so a restart neither skips nor doubles one.
 */
export async function repeatAlerts(
  db: Db,
  now: number,
  deps: PagingDeps = liveDeps,
): Promise<number> {
  // One run at a time: a run of slow sends can outlast a tick, and a
  // second run would pick the same alerts up again.
  const globals = globalThis as { __statossRepeating?: boolean };
  if (globals.__statossRepeating) return 0;
  globals.__statossRepeating = true;
  try {
    return await repeatDue(db, now, deps);
  } finally {
    globals.__statossRepeating = false;
  }
}

async function repeatDue(
  db: Db,
  now: number,
  deps: PagingDeps,
): Promise<number> {
  const due = db
    .select({ a: alertTable, repeatMinutes: alertSource.repeatMinutes })
    .from(alertTable)
    .innerJoin(alertSource, eq(alertSource.id, alertTable.sourceId))
    .where(
      and(
        eq(alertTable.status, "triggered"),
        isNull(alertTable.resolvedAt),
        isNotNull(alertTable.notifiedAt),
        // A grouped alert repeats through the one it joined; a held one
        // waits for its window to end.
        isNull(alertTable.groupedInto),
        isNull(alertTable.heldByMaintenance),
        gt(alertSource.repeatMinutes, 0),
        lte(
          alertTable.notifiedAt,
          sql`${now} - ${alertSource.repeatMinutes} * ${MINUTE_MS}`,
        ),
      ),
    )
    .all();
  // With on-call turned off the alerts stay but are not repeated.
  const allowed = new Map<string, boolean>();
  let sent = 0;
  for (const { a } of due) {
    const ctx = alertContext(db, a);
    if (!ctx) continue;
    const team = ctx.page.userId;
    if (!allowed.has(team)) allowed.set(team, onCallOn() && true);
    if (!allowed.get(team)) continue;
    if (await repeatOne(db, a, ctx, now, deps)) sent++;
  }
  return sent;
}

/**
 * Sends a triggered alert again, with email when it is due one. Claimed
 * first, so a second run, or an acknowledgement meanwhile, keeps it from
 * going twice. Says whether it was claimed.
 */
export async function repeatOne(
  db: Db,
  a: Alert,
  ctx: AlertContext,
  now: number,
  deps: PagingDeps = liveDeps,
  reopened: AlertEvent["reopened"] = undefined,
): Promise<boolean> {
  const all = alertDestinations(db, a, ctx);
  const email =
    (a.emailedAt === null || now - a.emailedAt >= EMAIL_REPEAT_MS) &&
    a.emailRepeats < EMAIL_REPEATS;
  const destinations = (all ?? []).filter((d) => email || d.kind !== "email");
  const emailed = email && destinations.some((d) => d.kind === "email");
  // Claimed only while it is still triggered and nobody claimed it since:
  // one acknowledged during an earlier send in this run is left alone.
  const claimed = db
    .update(alertTable)
    .set({
      notifiedAt: now,
      repeats: a.repeats + 1,
      ...(emailed ? { emailedAt: now, emailRepeats: a.emailRepeats + 1 } : {}),
    })
    .where(
      and(
        eq(alertTable.id, a.id),
        eq(alertTable.status, "triggered"),
        a.notifiedAt === null
          ? isNull(alertTable.notifiedAt)
          : eq(alertTable.notifiedAt, a.notifiedAt),
      ),
    )
    .run().changes;
  if (claimed === 0) return false;
  if (destinations.length === 0) return true;
  await sendAndRecord(
    db,
    a.pageId,
    destinations,
    { ...sourceAlertEvent(a, ctx, "alert-repeat", now), reopened },
    deps,
    now,
  ).catch((err: unknown) => console.error("[alerts] repeat failed", err));
  return true;
}

/** Whether a queued alert-kind message still tells the truth. */
export function alertEventStillTrue(db: Db, event: AlertEvent): boolean {
  if (!event.alertId) return true;
  const row = db
    .select({ status: alertTable.status })
    .from(alertTable)
    .where(eq(alertTable.id, event.alertId))
    .get();
  if (!row) return event.kind === "alert-resolved";
  switch (event.kind) {
    case "alert-triggered":
    case "alert-page":
    case "alert-repeat":
      return row.status === "triggered";
    case "alert-resolved":
      return row.status === "resolved";
    // A monitor's repeat stops once someone acknowledged its alert.
    case "still-down":
      return row.status !== "acknowledged";
    default:
      return true;
  }
}

/** Where a queued alert should go now: the alert's current list, else the page's. */
export function currentDestinations(
  db: Db,
  pageId: string,
  event: AlertEvent,
  pageList: () => AlertDestination[] | null,
): AlertDestination[] | null {
  // A person's page goes to that person's way, as they have it now, while
  // they are in the page's team.
  if (event.person) {
    const team = db
      .select({ userId: statusPage.userId })
      .from(statusPage)
      .where(eq(statusPage.id, pageId))
      .get();
    if (!team || !inTeam(db, team.userId, [event.person.userId]).size)
      return [];
    const d = personDestination(db, event.person.userId, event.person.method);
    return d ? [d] : [];
  }
  // A summary goes where its source's alerts go, and to people, each
  // through their first way.
  if (event.kind === "alert-summary") {
    const first = event.digest?.alertId
      ? db
          .select()
          .from(alertTable)
          .where(eq(alertTable.id, event.digest.alertId))
          .get()
      : undefined;
    const list: AlertDestination[] = (
      (first && first.pageId === pageId
        ? alertDestinations(db, first)
        : pageList()) ?? []
    ).filter((d) => d.kind !== "pagerduty" && d.kind !== "opsgenie");
    const team = db
      .select({ userId: statusPage.userId })
      .from(statusPage)
      .where(eq(statusPage.id, pageId))
      .get();
    const people = event.people ?? [];
    const members = team
      ? inTeam(
          db,
          team.userId,
          people.map((p) => p.userId),
        )
      : new Set<string>();
    for (const p of people) {
      const d = members.has(p.userId)
        ? personDestination(db, p.userId, p.method)
        : undefined;
      if (d) list.push(d);
    }
    return list;
  }
  if (event.alertId && event.kind.startsWith("alert-")) {
    const a = db
      .select()
      .from(alertTable)
      .where(eq(alertTable.id, event.alertId))
      .get();
    if (a && a.pageId === pageId) return alertDestinations(db, a);
  }
  return pageList();
}

export type AlertChange =
  "created" | "acknowledged" | "unacknowledged" | "resolved";

/**
 * What follows a change to an alert: a source's new alert pages, a
 * resolved one says so (which also stops Pushover's repeats), and an
 * acknowledged one stops Pushover's repeats. A monitor's alert is paged by
 * the scheduler; here it only has its emergencies stopped.
 */
export async function alertChanged(
  db: Db,
  a: Alert,
  change: AlertChange,
  now: number,
  deps: PagingDeps = liveDeps,
  opts: { skipSlack?: string | null } = {},
): Promise<void> {
  // An alert in a group pages nobody: the alert it joined does.
  if (a.groupedInto) return;
  if (change === "created") {
    // The page's destinations hear of it, and its policy pages people.
    if (startEscalation(db, a, now))
      runEscalations(db, now, deps).catch((err: unknown) =>
        console.error("[escalation] run failed", err),
      );
    return announce(db, a, "alert-triggered", now, deps);
  }
  if (change === "unacknowledged") {
    // Put back, it is paged again from the first level.
    if (restartEscalation(db, a, now)) await runEscalations(db, now, deps);
    return;
  }
  stopEscalation(db, a.id, now);
  // One held by maintenance, or by a flood and never paged on its own,
  // was never told one by one, so its end is not either.
  if (
    change === "resolved" &&
    a.sourceId &&
    !a.heldByMaintenance &&
    !(a.held && a.notifiedAt === null)
  )
    await announce(db, a, "alert-resolved", now, deps, opts.skipSlack ?? null);
  // Also cancels the emergencies of people paged directly, who are not
  // among the destinations a resolved message goes to.
  return stopEmergencies(db, a, deps);
}

/**
 * Sends one person's page, unless the alert was dealt with meanwhile (an
 * acknowledgement during the run comes before the pages after it) or the
 * person left the team. A way removed since the
 * page was made falls back to their account address.
 */
async function sendPage(
  db: Db,
  page: DuePage,
  now: number,
  deps: PagingDeps,
): Promise<boolean> {
  const a = db
    .select()
    .from(alertTable)
    .where(eq(alertTable.id, page.alert.id))
    .get();
  if (!a || a.status !== "triggered") return false;
  const ctx = alertContext(db, a);
  if (!ctx) return false;
  const teamId = ctx.page.userId;
  if (!inTeam(db, teamId, [page.userId]).size) return false;
  let method = page.method;
  let to = personDestination(db, page.userId, method);
  if (!to && method !== ACCOUNT_METHOD) {
    method = ACCOUNT_METHOD;
    to = personDestination(db, page.userId, method);
  }
  if (!to) return false;
  // The first level's first email to an address the alert's own email
  // went to would say the same thing again.
  const address = to.kind === "email" ? to.to.toLowerCase() : null;
  if (
    address &&
    page.level === 0 &&
    !pagedBefore(db, page) &&
    (alertDestinations(db, a, ctx) ?? []).some(
      (d) => d.kind === "email" && d.to.toLowerCase() === address,
    )
  )
    return false;
  const event: AlertEvent = {
    ...sourceAlertEvent(a, ctx, "alert-page", now),
    person: { userId: page.userId, method },
    paging: page.policy
      ? {
          policy: page.policy.name,
          level: page.level + 1,
          levels: page.policy.levels,
        }
      : null,
  };
  await sendAndRecord(db, a.pageId, [to], event, deps, now);
  return true;
}

/**
 * Sends what escalations have due: each person's pages through their own
 * ways, after moving escalations on to their next level. One run at a time
 * in this process; each page is finished once it went, or was dropped.
 */
export async function runEscalations(
  db: Db,
  now: number,
  deps: PagingDeps = liveDeps,
): Promise<number> {
  const globals = globalThis as { __statossEscalating?: boolean };
  if (globals.__statossEscalating) return 0;
  globals.__statossEscalating = true;
  try {
    const due = dueWork(db, now);
    for (const page of due) {
      let sent = false;
      try {
        sent = await sendPage(db, page, now, deps);
      } catch (err) {
        console.error("[escalation] page failed", err);
      } finally {
        finishPage(db, page.id, now, sent);
      }
    }
    return due.length;
  } finally {
    globals.__statossEscalating = false;
  }
}
