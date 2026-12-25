import { and, desc, eq, gte, isNull, ne, sql } from "drizzle-orm";
import type { Db } from "@/db";
import {
  alert as alertTable,
  alertRequest,
  monitor,
  statusPage,
  type Alert,
  type AlertSeverity,
  type AlertSource,
  type AlertVia,
} from "@/db/schema";
import {
  acknowledgeAlert,
  addAlertNote,
  alertById,
  cut,
  followAcknowledgement,
  groupMembers,
  logAlert,
  openSourceAlerts,
  latestAlert,
  openAlert,
  resolveAlert,
  snoozeAlert,
  triggerAlert,
  unacknowledgeAlert,
  type Actor,
} from "./alert-records";
import { holdIfFlooding } from "./alert-flood";
import {
  alertChanged,
  type AlertChange,
  type PagingDeps,
} from "./alert-paging";
import { env } from "./env";
import { formatDuration } from "./format";
import { wholePageMaintenance } from "./incidents";
import { resolveIssueFromAlert } from "./issues";
import {
  deleteSource,
  onCallOn,
  touchSource,
  type SourceOwner,
} from "./on-call";
import { liveMonitor } from "./monitor-live";

/**
 * What every way in shares once the sender's format is read: the switch,
 * the rate limit, and the trigger, acknowledge and resolve themselves,
 * with the paging that follows. Paging is not awaited, so the sender gets
 * its answer at once.
 */

/** PagerDuty's limit per integration key; past it, a 429 and a retry. */
export const EVENTS_PER_MINUTE = 120;
const WINDOW_MS = 60_000;

const globals = globalThis as { __statossIntake?: Map<string, number[]> };

/**
 * Takes one event from a source's minute. Null when it fits, else the
 * seconds until it would.
 */
export function takeIntake(sourceId: string, now: number): number | null {
  const seen = (globals.__statossIntake ??= new Map<string, number[]>());
  const times = (seen.get(sourceId) ?? []).filter((t) => t > now - WINDOW_MS);
  if (times.length >= EVENTS_PER_MINUTE) {
    seen.set(sourceId, times);
    return Math.max(1, Math.ceil((times[0] + WINDOW_MS - now) / 1000));
  }
  times.push(now);
  seen.set(sourceId, times);
  return null;
}

/** For tests: forget every source's minute. */
export function resetIntake(): void {
  globals.__statossIntake = new Map();
}

/**
 * Whether events from a source are taken: this box writes, and the team
 * has on-call. "off" refuses new alerts only; what
 * acknowledges or resolves one already open is still taken, so a team
 * that lost on-call can close what it has.
 */
export function intakeOpen(): "ok" | "off" | "read-only" {
  if (env.readOnly) return "read-only";
  return onCallOn() ? "ok" : "off";
}

/** Answers the standby gives while it cannot write: the sender tries again. */
export function readOnlyAnswer(): Response {
  return new Response("Back in a moment", {
    status: 503,
    headers: { "cache-control": "no-store", "retry-after": "60" },
  });
}

export interface Trigger {
  dedupKey: string | null;
  summary: string;
  severity: AlertSeverity;
  affected: string | null;
  details: Record<string, unknown>;
  via: AlertVia;
  note?: string | null;
}

function report(promise: Promise<unknown>): void {
  promise.catch((err: unknown) => console.error("[intake] paging failed", err));
}

/** The sender as the timeline names it: the source, and the API it used. */
export function senderName(
  owner: SourceOwner,
  via: AlertVia,
  user?: string | null,
): string {
  const api =
    via === "opsgenie"
      ? "Opsgenie API"
      : via === "sentry"
        ? "Sentry"
        : via === "issue"
          ? "issue alert rule"
          : via === "log"
            ? "log alert rule"
            : "PagerDuty API";
  return `${owner.source.name} (${api}${user ? `, ${user}` : ""})`;
}

export function applyTrigger(
  db: Db,
  owner: SourceOwner,
  t: Trigger,
  now: number,
  by = senderName(owner, t.via),
): { alert: Alert; created: boolean } {
  touchSource(db, owner.source.id, now);
  const result = triggerAlert(db, {
    pageId: owner.page.id,
    sourceId: owner.source.id,
    scope: owner.source.id,
    dedupKey: t.dedupKey,
    summary: t.summary,
    severity: t.severity,
    affected: t.affected,
    details: t.details,
    via: t.via,
    by,
    now,
  });
  if (t.note) addAlertNote(db, result.alert.id, t.note, { by }, now);
  if (!result.created) return result;
  // Close behind another of the source's alerts it joins that one; while
  // the whole page is in maintenance it waits for the window to end; in a
  // flood it waits for the next summary. Otherwise it pages.
  const grouped = joinGroup(db, owner.source, result.alert, by, now);
  if (grouped) return { alert: grouped, created: true };
  const held = holdForMaintenance(db, result.alert, now);
  if (held) return { alert: held, created: true };
  if (!holdIfFlooding(db, result.alert, now))
    report(alertChanged(db, result.alert, "created", now));
  return result;
}

const MINUTE_MS = 60_000;

/**
 * Puts a new alert into the group of the source's latest open alert, when
 * the source groups alerts and that one opened within its minutes. The
 * new one takes the group's state and pages nobody. Undefined when it
 * stays on its own.
 */
function joinGroup(
  db: Db,
  source: AlertSource,
  a: Alert,
  by: string,
  now: number,
): Alert | undefined {
  if (source.groupMinutes <= 0) return undefined;
  const leader = db
    .select()
    .from(alertTable)
    .where(
      and(
        eq(alertTable.scope, a.scope),
        ne(alertTable.id, a.id),
        isNull(alertTable.resolvedAt),
        isNull(alertTable.groupedInto),
        gte(alertTable.createdAt, now - source.groupMinutes * MINUTE_MS),
      ),
    )
    .orderBy(desc(alertTable.createdAt), desc(alertTable.number))
    .get();
  if (!leader) return undefined;
  db.update(alertTable)
    .set({
      groupedInto: leader.id,
      ...(leader.status === "acknowledged"
        ? {
            status: "acknowledged" as const,
            acknowledgedAt: now,
            acknowledgedBy: leader.acknowledgedBy,
            ackUntil: leader.ackUntil,
            snoozed: leader.snoozed,
          }
        : {}),
    })
    .where(eq(alertTable.id, a.id))
    .run();
  logAlert(
    db,
    a.id,
    "grouped",
    { by },
    now,
    `Joined #${leader.number}, which opened ${formatDuration(now - leader.createdAt)} before.`,
  );
  logAlert(
    db,
    leader.id,
    "grouped",
    { by },
    now,
    `#${a.number} joined: ${cut(a.summary, 200)}`,
  );
  return alertById(db, a.id);
}

/**
 * Holds a new alert while a maintenance window covers the whole page: it
 * pages when the window ends, if it is still open then. Undefined when
 * no window covers the page.
 */
function holdForMaintenance(db: Db, a: Alert, now: number): Alert | undefined {
  const window = wholePageMaintenance(db, a.pageId, now);
  if (!window) return undefined;
  db.update(alertTable)
    .set({ heldByMaintenance: window.id })
    .where(eq(alertTable.id, a.id))
    .run();
  logAlert(
    db,
    a.id,
    "note",
    null,
    now,
    `Held during maintenance: ${cut(window.title, 200)}. It pages when the window ends, if still open.`,
  );
  return alertById(db, a.id);
}

/**
 * Acknowledges or resolves the open alert a key names in the source's
 * scope. As PagerDuty does, nothing happens when no alert is open under
 * that key: no alert is made by an acknowledge or a resolve.
 */
export function applyByKey(
  db: Db,
  owner: SourceOwner,
  action: "acknowledge" | "resolve",
  dedupKey: string,
  actor: Actor,
  now: number,
  note: string | null = null,
): Alert | undefined {
  touchSource(db, owner.source.id, now);
  const open = openAlert(db, owner.source.id, dedupKey);
  if (!open) return undefined;
  return applyTo(db, open, action, actor, now, note);
}

/** What a change passes on to the paging that follows it. */
export interface ApplyExtra {
  /**
   * A Slack channel ("TEAM:CHANNEL") whose message was rewritten for the
   * change already, so the resolved message skips it.
   */
  skipSlack?: string | null;
  deps?: PagingDeps;
  /**
   * An issue alert's issue stays as it is: the issue was dealt with
   * already, or the rule is going.
   */
  keepIssue?: boolean;
}

/**
 * When an acknowledgement given now runs out, by the page's setting; null
 * when it lasts until the alert is resolved.
 */
export function ackUntilFor(
  db: Db,
  pageId: string,
  now: number,
): number | null {
  const minutes =
    db
      .select({ m: statusPage.ackTimeoutMinutes })
      .from(statusPage)
      .where(eq(statusPage.id, pageId))
      .get()?.m ?? 0;
  return minutes > 0 ? now + minutes * MINUTE_MS : null;
}

/** Acts on one alert and starts what follows. Undefined when nothing changed. */
export function applyTo(
  db: Db,
  target: Alert,
  action: "acknowledge" | "unacknowledge" | "resolve",
  actor: Actor,
  now: number,
  note: string | null = null,
  extra: ApplyExtra = {},
): Alert | undefined {
  const changed =
    action === "acknowledge"
      ? acknowledgeAlert(
          db,
          target.id,
          actor,
          now,
          ackUntilFor(db, target.pageId, now),
        )
      : action === "unacknowledge"
        ? unacknowledgeAlert(db, target.id, actor, now)
        : resolveAlert(db, target.id, actor, now, note);
  if (!changed) return undefined;
  if (note && action !== "resolve")
    addAlertNote(db, target.id, note, actor, now);
  // Resolving an issue's alert resolves the issue, and with it the
  // issue's alerts from its app's other rules.
  if (
    action === "resolve" &&
    changed.via === "issue" &&
    !extra.keepIssue &&
    resolveIssueFromAlert(db, changed, actor, now)
  )
    for (const other of db
      .select()
      .from(alertTable)
      .where(
        and(
          eq(alertTable.via, "issue"),
          eq(alertTable.dedupKey, changed.dedupKey),
          ne(alertTable.id, changed.id),
          isNull(alertTable.resolvedAt),
        ),
      )
      .all())
      applyTo(db, other, "resolve", actor, now, null, { keepIssue: true });
  // A resolved alert's group is handed on at once, before anyone is told,
  // so a restart in between cannot leave the group pointing at it.
  const next =
    action === "resolve" && !changed.groupedInto
      ? handOnGroup(db, changed, now)
      : undefined;
  report(
    settle(
      db,
      changed,
      action === "acknowledge"
        ? "acknowledged"
        : action === "unacknowledge"
          ? "unacknowledged"
          : "resolved",
      actor,
      now,
      extra,
      next,
    ),
  );
  return changed;
}

/**
 * Snoozes an open alert for some minutes, with its group, and stops its
 * paging meanwhile. Undefined when it was resolved, or the minutes are out
 * of range.
 */
export function snoozeTo(
  db: Db,
  target: Alert,
  minutes: number,
  actor: Actor,
  now: number,
  extra: ApplyExtra = {},
): Alert | undefined {
  const changed = snoozeAlert(db, target.id, minutes, actor, now);
  if (!changed) return undefined;
  report(settle(db, changed, "acknowledged", actor, now, extra));
  return changed;
}

/**
 * What follows a change done to an alert: its group follows it, people
 * hear of it, and a resolved alert with a group hands the group on.
 */
export async function settle(
  db: Db,
  a: Alert,
  change: Exclude<AlertChange, "created">,
  actor: Actor,
  now: number,
  extra: ApplyExtra = {},
  next?: Alert,
): Promise<void> {
  followGroup(db, a, actor, now);
  await alertChanged(db, a, change, now, extra.deps, {
    skipSlack: extra.skipSlack ?? null,
  });
  if (next) await pageNewLeader(db, next, now, extra.deps);
}

/**
 * The alerts that joined one take its state: acknowledged or snoozed with
 * it, until the same time, or put back with it. Each says so in its own
 * timeline.
 */
export function followGroup(
  db: Db,
  leader: Alert,
  actor: Actor,
  now: number,
): void {
  if (leader.groupedInto || leader.status === "resolved") return;
  for (const m of groupMembers(db, leader.id)) {
    if (leader.status === "acknowledged")
      followAcknowledgement(db, m, leader, actor, now);
    else if (m.status === "acknowledged")
      unacknowledgeAlert(db, m.id, actor, now);
  }
}

/**
 * A resolved alert's group goes on without it: the oldest alert still
 * open leads the rest. An acknowledged one keeps the group's time limit,
 * or gets the page's when it had none. Returns the new first alert when
 * it should page: triggered, and not held by maintenance.
 */
export function handOnGroup(
  db: Db,
  old: Alert,
  now: number,
): Alert | undefined {
  return db.transaction((tx) => {
    const [next, ...rest] = groupMembers(tx, old.id);
    if (!next) return undefined;
    tx.update(alertTable)
      .set({ groupedInto: null })
      .where(eq(alertTable.id, next.id))
      .run();
    if (rest.length > 0)
      tx.update(alertTable)
        .set({ groupedInto: next.id })
        .where(
          and(
            eq(alertTable.groupedInto, old.id),
            isNull(alertTable.resolvedAt),
          ),
        )
        .run();
    logAlert(
      tx,
      next.id,
      "grouped",
      null,
      now,
      rest.length > 0
        ? `Leads the group now that #${old.number} was resolved, with ${rest.length} more.`
        : `Stands alone now that #${old.number} was resolved.`,
    );
    const lead = alertById(tx, next.id);
    if (!lead) return undefined;
    if (lead.status === "acknowledged") {
      if (lead.ackUntil === null && !lead.snoozed)
        tx.update(alertTable)
          .set({ ackUntil: ackUntilFor(tx, lead.pageId, now) })
          .where(eq(alertTable.id, lead.id))
          .run();
      return undefined;
    }
    return holdForMaintenance(tx, lead, now) ? undefined : lead;
  });
}

/**
 * Pages a group's new first alert, unless it was dealt with or joined
 * another group since, or a flood holds it.
 */
export async function pageNewLeader(
  db: Db,
  lead: Alert,
  now: number,
  deps?: PagingDeps,
): Promise<void> {
  const fresh = alertById(db, lead.id);
  if (
    !fresh ||
    fresh.status !== "triggered" ||
    fresh.groupedInto ||
    fresh.heldByMaintenance
  )
    return;
  if (holdIfFlooding(db, fresh, now)) return;
  await alertChanged(db, fresh, "created", now, deps);
}

/**
 * The alert an Opsgenie identifier names on the source's page: by our
 * id, by its number (Opsgenie's tiny id), or by alias among the source's
 * open alerts. As in Opsgenie, an alias never finds a closed alert.
 */
export function findByIdentifier(
  db: Db,
  owner: SourceOwner,
  identifier: string,
  type: "id" | "tiny" | "alias",
): Alert | undefined {
  if (type === "alias") return openAlert(db, owner.source.id, identifier);
  // A key reaches its own source's alerts only, not the page's others.
  const own = and(
    eq(alertTable.pageId, owner.page.id),
    eq(alertTable.scope, owner.source.id),
  );
  if (type === "tiny") {
    const n = Number(identifier);
    return Number.isInteger(n) && n > 0
      ? db
          .select()
          .from(alertTable)
          .where(and(own, eq(alertTable.number, n)))
          .get()
      : undefined;
  }
  return db
    .select()
    .from(alertTable)
    .where(and(own, eq(alertTable.id, identifier)))
    .get();
}

/** The newest alert an alias named, open or closed, for request records. */
export function aliasAlert(
  db: Db,
  owner: SourceOwner,
  alias: string,
): Alert | undefined {
  return latestAlert(db, owner.source.id, alias);
}

/** Notes what an Opsgenie request came to, for its lookup later. */
export function recordRequest(
  db: Db,
  owner: SourceOwner,
  id: string,
  outcome: {
    action: string;
    ok: boolean;
    status: string;
    alert?: Pick<Alert, "id" | "dedupKey"> | null;
  },
  now: number,
): void {
  db.insert(alertRequest)
    .values({
      id,
      sourceId: owner.source.id,
      action: outcome.action,
      ok: outcome.ok,
      status: outcome.status,
      alertId: outcome.alert?.id ?? null,
      alias: outcome.alert?.dedupKey ?? null,
      at: now,
    })
    .run();
}

export function requestOf(db: Db, owner: SourceOwner, id: string) {
  return db
    .select()
    .from(alertRequest)
    .where(
      and(eq(alertRequest.id, id), eq(alertRequest.sourceId, owner.source.id)),
    )
    .get();
}

/**
 * The heartbeat monitor an Opsgenie heartbeat ping names: one on the
 * source's page with that name, any case. Undefined when there is none.
 */
export function heartbeatByName(
  db: Db,
  owner: SourceOwner,
  name: string,
): { id: string } | undefined {
  return db
    .select({ id: monitor.id })
    .from(monitor)
    .where(
      and(
        eq(monitor.pageId, owner.page.id),
        eq(monitor.type, "heartbeat"),
        liveMonitor,
        sql`lower(${monitor.name}) = lower(${name})`,
      ),
    )
    .get();
}

/** PagerDuty's limit on a request, which covers Opsgenie's and Sentry's. */
export const INTAKE_BODY_MAX = 512 * 1024;

/**
 * A request's JSON body, at most INTAKE_BODY_MAX. An empty body reads as
 * `empty`, which action requests take as {}.
 */
export async function readJsonBody(
  request: Request,
  empty: unknown = undefined,
): Promise<{ ok: true; value: unknown } | { ok: false; tooBig: boolean }> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > INTAKE_BODY_MAX) return { ok: false, tooBig: true };
  const text = await request.text();
  if (Buffer.byteLength(text, "utf8") > INTAKE_BODY_MAX)
    return { ok: false, tooBig: true };
  if (text.trim() === "")
    return empty === undefined
      ? { ok: false, tooBig: false }
      : { ok: true, value: empty };
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, tooBig: false };
  }
}

/**
 * Removes a source. Nothing could end its open alerts once its key is
 * gone, so they are resolved first, and their resolved message goes out
 * while the source can still be read.
 */
export function removeSourceAndAlerts(
  db: Db,
  sourceId: string,
  now: number,
): number {
  const open = openSourceAlerts(db, sourceId);
  for (const a of open)
    applyTo(db, a, "resolve", { by: "The source was removed" }, now);
  deleteSource(db, sourceId);
  return open.length;
}
