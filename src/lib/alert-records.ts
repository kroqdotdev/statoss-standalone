import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  max,
  ne,
  or,
  sql,
} from "drizzle-orm";
import type { Db } from "@/db";
import {
  alert,
  alertLog,
  alertRequest,
  type Alert,
  type AlertLogRow,
  type AlertSeverity,
  type AlertVia,
} from "@/db/schema";
import { formatDuration } from "./format";
import { newId } from "./ids";
import { setting } from "./settings";

/**
 * An alert's life: triggered, maybe acknowledged, resolved. While it is
 * open, later triggers with the same key count onto it instead of opening
 * another, the way PagerDuty's dedup_key and Opsgenie's alias work. These
 * functions change the record and its timeline; telling people is
 * src/lib/alert-paging.ts.
 */

/** The scope of a page's own monitors' alerts; a source's is its id. */
export const MONITOR_SCOPE = "monitor";

/** Past this many triggers on one alert the timeline stops noting each, as Opsgenie's does. */
export const LOGGED_TRIGGERS = 100;

/** Opsgenie's limits, which PagerDuty's are inside of. */
export const SUMMARY_MAX = 1024;
export const DEDUP_KEY_MAX = 512;
export const AFFECTED_MAX = 512;
export const NOTE_MAX = 25_000;

export interface Actor {
  /** How the timeline names them: "Ana in the dashboard", "Pushover". */
  by: string;
  userId?: string | null;
}

export interface TriggerInput {
  pageId: string;
  sourceId: string | null;
  monitorId?: string | null;
  scope: string;
  /** The sender's key; null makes one up, so the alert stands alone. */
  dedupKey: string | null;
  summary: string;
  severity: AlertSeverity;
  affected?: string | null;
  details?: Record<string, unknown> | null;
  via: AlertVia;
  /** The sender, as the timeline names it. */
  by: string;
  now: number;
}

/** Text cut to a limit, the last character an ellipsis when cut. */
export function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** The most of a sender's details an alert keeps, as JSON. */
export const DETAILS_MAX = 16_384;

/**
 * The sender's details as stored: whole when they fit in DETAILS_MAX,
 * else the description, the first links and the fields that fit, with a
 * note that the rest was left out. Null when there are none.
 */
export function boundDetails(
  details: Record<string, unknown> | null | undefined,
): string | null {
  if (!details || Object.keys(details).length === 0) return null;
  const json = JSON.stringify(details);
  if (json.length <= DETAILS_MAX) return json;
  const out: Record<string, unknown> = {
    cut: "The sender's details were over 16 KB; the rest was left out.",
  };
  if (typeof details.description === "string")
    out.description = cut(details.description, 4000);
  if (Array.isArray(details.links)) out.links = details.links.slice(0, 5);
  if (JSON.stringify(out).length > DETAILS_MAX) delete out.links;
  const fields = details.details;
  if (fields && typeof fields === "object" && !Array.isArray(fields)) {
    const kept: Record<string, string> = {};
    for (const [k, v] of Object.entries(fields as Record<string, unknown>)) {
      kept[cut(k, 100)] = cut(
        typeof v === "string" ? v : (JSON.stringify(v) ?? ""),
        500,
      );
      if (JSON.stringify({ ...out, details: kept }).length > DETAILS_MAX) {
        delete kept[cut(k, 100)];
        break;
      }
    }
    out.details = kept;
  }
  return JSON.stringify(out);
}

export function alertById(db: Db, id: string): Alert | undefined {
  return db.select().from(alert).where(eq(alert.id, id)).get();
}

/** The open alert a key names in a scope, if there is one. */
export function openAlert(
  db: Db,
  scope: string,
  dedupKey: string,
): Alert | undefined {
  return db
    .select()
    .from(alert)
    .where(
      and(
        eq(alert.scope, scope),
        eq(alert.dedupKey, dedupKey),
        isNull(alert.resolvedAt),
      ),
    )
    .get();
}

/** The newest alert a key named in a scope, open or not. */
export function latestAlert(
  db: Db,
  scope: string,
  dedupKey: string,
): Alert | undefined {
  return db
    .select()
    .from(alert)
    .where(and(eq(alert.scope, scope), eq(alert.dedupKey, dedupKey)))
    .orderBy(desc(alert.createdAt), desc(alert.number))
    .get();
}

export function alertByNumber(
  db: Db,
  pageId: string,
  n: number,
): Alert | undefined {
  return db
    .select()
    .from(alert)
    .where(and(eq(alert.pageId, pageId), eq(alert.number, n)))
    .get();
}

export function logAlert(
  db: Db,
  alertId: string,
  kind: AlertLogRow["kind"],
  actor: Actor | null,
  at: number,
  body: string | null = null,
): void {
  db.insert(alertLog)
    .values({
      alertId,
      at,
      kind,
      by: actor?.by ?? null,
      userId: actor?.userId ?? null,
      body,
    })
    .run();
}

/**
 * A trigger: opens an alert, or counts onto the open one with the same
 * key. `created` says which, since only a new alert pages anyone.
 */
export function triggerAlert(
  db: Db,
  input: TriggerInput,
): { alert: Alert; created: boolean } {
  const summary = cut(input.summary.trim() || "Alert", SUMMARY_MAX);
  return db.transaction((tx) => {
    const key = input.dedupKey ? cut(input.dedupKey, DEDUP_KEY_MAX) : null;
    const open = key ? openAlert(tx, input.scope, key) : undefined;
    if (open) {
      const n = open.count + 1;
      tx.update(alert)
        .set({ count: n, lastTriggeredAt: input.now })
        .where(eq(alert.id, open.id))
        .run();
      if (n <= LOGGED_TRIGGERS)
        logAlert(
          tx,
          open.id,
          "retriggered",
          { by: input.by },
          input.now,
          summary === open.summary ? null : summary,
        );
      return {
        alert: { ...open, count: n, lastTriggeredAt: input.now },
        created: false,
      };
    }
    const id = newId();
    const number =
      (tx
        .select({ n: max(alert.number) })
        .from(alert)
        .where(eq(alert.pageId, input.pageId))
        .get()?.n ?? 0) + 1;
    tx.insert(alert)
      .values({
        id,
        pageId: input.pageId,
        sourceId: input.sourceId,
        monitorId: input.monitorId ?? null,
        number,
        dedupKey: key ?? id,
        scope: input.scope,
        status: "triggered",
        severity: input.severity,
        summary,
        affected: input.affected ? cut(input.affected, AFFECTED_MAX) : null,
        details: boundDetails(input.details),
        via: input.via,
        createdAt: input.now,
        lastTriggeredAt: input.now,
      })
      .run();
    logAlert(tx, id, "triggered", { by: input.by }, input.now);
    const row = alertById(tx, id);
    if (!row) throw new Error("alert vanished");
    return { alert: row, created: true };
  });
}

/**
 * Acknowledges a triggered or snoozed alert, or one whose acknowledgement
 * ran out and is not yet put back, until `until` when the acknowledgement
 * runs out (null for good). Undefined when it was acknowledged or
 * resolved already.
 */
export function acknowledgeAlert(
  db: Db,
  alertId: string,
  actor: Actor,
  now: number,
  until: number | null = null,
): Alert | undefined {
  const changed = db
    .update(alert)
    .set({
      status: "acknowledged",
      acknowledgedAt: now,
      acknowledgedBy: actor.by,
      ackUntil: until,
      snoozed: false,
    })
    .where(
      and(
        eq(alert.id, alertId),
        or(
          eq(alert.status, "triggered"),
          and(
            eq(alert.status, "acknowledged"),
            or(eq(alert.snoozed, true), lte(alert.ackUntil, now)),
          ),
        ),
      ),
    )
    .run().changes;
  if (changed === 0) return undefined;
  logAlert(db, alertId, "acknowledged", actor, now);
  return alertById(db, alertId);
}

/** How long a snooze may last: a week. */
export const SNOOZE_MAX_MINUTES = 7 * 24 * 60;

/**
 * Snoozes an open alert: nobody is paged or reminded until the snooze
 * runs out, when it is put back to triggered if still open. Unlike an
 * acknowledgement it says nobody has taken it. Undefined when it was
 * resolved or the minutes are out of range.
 */
export function snoozeAlert(
  db: Db,
  alertId: string,
  minutes: number,
  actor: Actor,
  now: number,
): Alert | undefined {
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > SNOOZE_MAX_MINUTES)
    return undefined;
  const changed = db
    .update(alert)
    .set({
      status: "acknowledged",
      acknowledgedAt: sql`coalesce(${alert.acknowledgedAt}, ${now})`,
      acknowledgedBy: actor.by,
      ackUntil: now + minutes * 60_000,
      snoozed: true,
    })
    .where(and(eq(alert.id, alertId), ne(alert.status, "resolved")))
    .run().changes;
  if (changed === 0) return undefined;
  logAlert(
    db,
    alertId,
    "snoozed",
    actor,
    now,
    `For ${formatDuration(minutes * 60_000)}.`,
  );
  return alertById(db, alertId);
}

/**
 * Puts an acknowledged alert back to triggered. Its repeats start over
 * from now, as if it had just been sent. With `ranOut`, only when its
 * acknowledgement or snooze ran out by then: one renewed meanwhile stays.
 */
export function unacknowledgeAlert(
  db: Db,
  alertId: string,
  actor: Actor,
  now: number,
  ranOut: number | null = null,
): Alert | undefined {
  const changed = db
    .update(alert)
    .set({
      status: "triggered",
      acknowledgedAt: null,
      acknowledgedBy: null,
      ackUntil: null,
      snoozed: false,
      notifiedAt: now,
    })
    .where(
      and(
        eq(alert.id, alertId),
        eq(alert.status, "acknowledged"),
        ranOut === null ? undefined : lte(alert.ackUntil, ranOut),
      ),
    )
    .run().changes;
  if (changed === 0) return undefined;
  logAlert(db, alertId, "unacknowledged", actor, now);
  return alertById(db, alertId);
}

/**
 * Gives an alert in a group its first alert's acknowledgement: the same
 * time limit, snoozed or not. A triggered one is acknowledged and says so
 * in its timeline; one acknowledged already only takes the time limit.
 */
export function followAcknowledgement(
  db: Db,
  member: Alert,
  leader: Alert,
  actor: Actor,
  now: number,
): void {
  if (member.status === "triggered") {
    const changed = db
      .update(alert)
      .set({
        status: "acknowledged",
        acknowledgedAt: now,
        acknowledgedBy: actor.by,
        ackUntil: leader.ackUntil,
        snoozed: leader.snoozed,
      })
      .where(and(eq(alert.id, member.id), eq(alert.status, "triggered")))
      .run().changes;
    if (changed > 0)
      logAlert(
        db,
        member.id,
        leader.snoozed ? "snoozed" : "acknowledged",
        actor,
        now,
        `With #${leader.number}.`,
      );
    return;
  }
  if (
    member.status === "acknowledged" &&
    (member.ackUntil !== leader.ackUntil || member.snoozed !== leader.snoozed)
  )
    db.update(alert)
      .set({ ackUntil: leader.ackUntil, snoozed: leader.snoozed })
      .where(and(eq(alert.id, member.id), eq(alert.status, "acknowledged")))
      .run();
}

/** Resolves an open alert. Undefined when it was resolved already. */
export function resolveAlert(
  db: Db,
  alertId: string,
  actor: Actor,
  now: number,
  note: string | null = null,
): Alert | undefined {
  const changed = db
    .update(alert)
    .set({ status: "resolved", resolvedAt: now, resolvedBy: actor.by })
    .where(and(eq(alert.id, alertId), ne(alert.status, "resolved")))
    .run().changes;
  if (changed === 0) return undefined;
  logAlert(
    db,
    alertId,
    "resolved",
    actor,
    now,
    note ? cut(note, NOTE_MAX) : null,
  );
  return alertById(db, alertId);
}

export function addAlertNote(
  db: Db,
  alertId: string,
  note: string,
  actor: Actor,
  now: number,
): boolean {
  const text = note.trim();
  if (text === "" || !alertById(db, alertId)) return false;
  logAlert(db, alertId, "note", actor, now, cut(text, NOTE_MAX));
  return true;
}

/** Changes what an alert says, as Opsgenie's message and description updates do. */
export function rewordAlert(
  db: Db,
  alertId: string,
  change: { summary?: string; description?: string },
  actor: Actor,
  now: number,
): boolean {
  const row = alertById(db, alertId);
  if (!row) return false;
  const details = row.details
    ? (JSON.parse(row.details) as Record<string, unknown>)
    : {};
  const summary =
    change.summary !== undefined && change.summary.trim() !== ""
      ? cut(change.summary.trim(), SUMMARY_MAX)
      : row.summary;
  const description =
    change.description !== undefined
      ? cut(change.description, 15_000)
      : details.description;
  // Alertmanager sends both again with every notification; only a change
  // is a change.
  if (summary === row.summary && description === details.description)
    return true;
  if (description !== undefined) details.description = description;
  db.update(alert)
    .set({
      summary,
      details: Object.keys(details).length > 0 ? JSON.stringify(details) : null,
    })
    .where(eq(alert.id, alertId))
    .run();
  logAlert(
    db,
    alertId,
    "note",
    actor,
    now,
    summary !== row.summary
      ? `Message changed to: ${cut(summary, 200)}`
      : "Description changed.",
  );
  return true;
}

export function alertTimeline(db: Db, alertId: string): AlertLogRow[] {
  return db
    .select()
    .from(alertLog)
    .where(eq(alertLog.alertId, alertId))
    .orderBy(asc(alertLog.at), asc(alertLog.id))
    .all();
}

export type AlertFilter = "open" | "resolved";

/**
 * Alerts on some pages, newest first: the open ones (triggered before
 * acknowledged; those in another's group are shown under it), or the
 * resolved ones.
 */
export function listAlerts(
  db: Db,
  pageIds: string[],
  filter: AlertFilter,
  limit = 100,
): Alert[] {
  if (pageIds.length === 0) return [];
  return db
    .select()
    .from(alert)
    .where(
      and(
        inArray(alert.pageId, pageIds),
        filter === "open"
          ? and(isNull(alert.resolvedAt), isNull(alert.groupedInto))
          : isNotNull(alert.resolvedAt),
      ),
    )
    .orderBy(
      ...(filter === "open"
        ? [sql`CASE ${alert.status} WHEN 'triggered' THEN 0 ELSE 1 END`]
        : []),
      desc(filter === "open" ? alert.createdAt : alert.resolvedAt),
    )
    .limit(limit)
    .all();
}

/**
 * How many alerts are open on each page, triggered and acknowledged apart;
 * a group counts once.
 */
export function openCounts(
  db: Db,
  pageIds: string[],
): Map<string, { triggered: number; acknowledged: number }> {
  const out = new Map<string, { triggered: number; acknowledged: number }>();
  if (pageIds.length === 0) return out;
  const rows = db
    .select({
      pageId: alert.pageId,
      status: alert.status,
      n: sql<number>`count(*)`,
    })
    .from(alert)
    .where(
      and(
        inArray(alert.pageId, pageIds),
        isNull(alert.resolvedAt),
        isNull(alert.groupedInto),
      ),
    )
    .groupBy(alert.pageId, alert.status)
    .all();
  for (const r of rows) {
    const c = out.get(r.pageId) ?? { triggered: 0, acknowledged: 0 };
    if (r.status === "triggered") c.triggered = r.n;
    if (r.status === "acknowledged") c.acknowledged = r.n;
    out.set(r.pageId, c);
  }
  return out;
}

/**
 * How many open alerts nobody has acknowledged: a group counts once, and
 * an alert held by maintenance waits for its window, so it is not counted.
 * The one figure the sidebar, the band and the Alerts tab give.
 */
export function unacknowledgedCount(db: Db, pageIds: string[]): number {
  if (pageIds.length === 0) return 0;
  return (
    db
      .select({ n: count() })
      .from(alert)
      .where(
        and(
          inArray(alert.pageId, pageIds),
          eq(alert.status, "triggered"),
          isNull(alert.resolvedAt),
          isNull(alert.groupedInto),
          isNull(alert.heldByMaintenance),
        ),
      )
      .get()?.n ?? 0
  );
}

/** How long Opsgenie's request answers are kept; alerts have a setting. */
export const REQUEST_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The daily prune: old resolved alerts and old request answers. */
export function pruneAlerts(db: Db, now: number): number {
  const alerts = db
    .delete(alert)
    .where(
      and(
        isNotNull(alert.resolvedAt),
        lt(alert.resolvedAt, now - setting("recordDays") * DAY_MS),
      ),
    )
    .run().changes;
  const requests = db
    .delete(alertRequest)
    .where(lt(alertRequest.at, now - REQUEST_DAYS * DAY_MS))
    .run().changes;
  return alerts + requests;
}

/** The open alert of a monitor, if its outage opened one. */
export function monitorAlert(db: Db, monitorId: string): Alert | undefined {
  return openAlert(db, MONITOR_SCOPE, monitorId);
}

/**
 * Acknowledged alerts whose acknowledgement or snooze has run out, oldest
 * first. An alert in a group follows the alert it joined instead, and one
 * held by maintenance waits for the window to end.
 */
export function expiredAcknowledgements(db: Db, now: number): Alert[] {
  return db
    .select()
    .from(alert)
    .where(
      and(
        // Written out so the partial index alert_ack_until_idx is used.
        sql`${alert.status} = 'acknowledged'`,
        isNotNull(alert.ackUntil),
        lte(alert.ackUntil, now),
        isNull(alert.groupedInto),
        isNull(alert.heldByMaintenance),
      ),
    )
    .orderBy(asc(alert.ackUntil))
    .limit(200)
    .all();
}

/** The open alerts that joined an alert, oldest first. */
export function groupMembers(db: Db, leaderId: string): Alert[] {
  return db
    .select()
    .from(alert)
    .where(and(eq(alert.groupedInto, leaderId), isNull(alert.resolvedAt)))
    .orderBy(asc(alert.createdAt), asc(alert.number))
    .all();
}

/** How many open alerts joined each of some alerts. */
export function groupCounts(db: Db, leaderIds: string[]): Map<string, number> {
  const out = new Map<string, number>();
  if (leaderIds.length === 0) return out;
  for (const r of db
    .select({ id: alert.groupedInto, n: sql<number>`count(*)` })
    .from(alert)
    .where(and(inArray(alert.groupedInto, leaderIds), isNull(alert.resolvedAt)))
    .groupBy(alert.groupedInto)
    .all())
    if (r.id) out.set(r.id, r.n);
  return out;
}

/** A source's open alerts, for resolving them when the source is removed. */
export function openSourceAlerts(db: Db, sourceId: string): Alert[] {
  return db
    .select()
    .from(alert)
    .where(and(eq(alert.scope, sourceId), isNull(alert.resolvedAt)))
    .all();
}
