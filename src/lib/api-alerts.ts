import { getDrizzle } from "@/db";
import type { Alert } from "@/db/schema";
import { alertDashboardUrl } from "./alert-paging";
import {
  addAlertNote,
  alertById,
  alertTimeline,
  SNOOZE_MAX_MINUTES,
  type AlertFilter,
} from "./alert-records";
import { ApiError, callerPage, requireWrite, type Caller } from "./api";
import { alertActor, auditKey } from "./audit";
import { applyTo, snoozeTo } from "./intake";
import { onCallOn } from "./on-call";
import {
  alertRow,
  alertRows,
  readDetails,
  type AlertRow,
} from "./on-call-views";

/**
 * Alerts in the REST API and the keyed MCP endpoint: list a page's,
 * read one with its timeline, acknowledge, unacknowledge, resolve, snooze. Only
 * for teams with on-call; to any other key the paths do not exist.
 */

const iso = (t: number | null) =>
  t === null ? null : new Date(t).toISOString();

/**
 * An alert as the API sends it; `internal` says its page is a project's
 * on-call page (src/lib/on-call-page.ts) rather than a status page.
 */
export function alertResource(row: AlertRow, internal = false) {
  return {
    id: row.id,
    pageId: row.pageId,
    internal,
    number: row.number,
    status: row.status,
    severity: row.severity,
    summary: row.summary,
    affected: row.affected,
    from: row.from,
    count: row.count,
    createdAt: iso(row.createdAt),
    acknowledgedAt: iso(row.acknowledgedAt),
    acknowledgedBy: row.acknowledgedBy,
    resolvedAt: iso(row.resolvedAt),
    resolvedBy: row.resolvedBy,
    /** When the acknowledgement or snooze runs out; null for good. */
    acknowledgedUntil: iso(row.ackUntil),
    snoozed: row.snoozed,
    heldByMaintenance: row.held,
    groupedInto: row.groupedInto,
    grouped: row.grouped,
    url: alertDashboardUrl(row),
  };
}

/** The page a caller may see, when its team has on-call; else a 404. */
export function alertPage(caller: Caller, pageId: string) {
  if (!onCallOn())
    throw new ApiError(404, "On-call is not on for this account.", "not_found");
  return callerPage(caller, pageId, true);
}

export function listPageAlerts(
  caller: Caller,
  pageId: string,
  status: unknown,
) {
  const page = alertPage(caller, pageId);
  const filter: AlertFilter =
    status === undefined || status === null || status === "open"
      ? "open"
      : status === "resolved"
        ? "resolved"
        : (() => {
            throw new ApiError(
              400,
              "status is open or resolved.",
              "bad_request",
            );
          })();
  return alertRows(getDrizzle(), [page.id], filter, 100).map((r) =>
    alertResource(r, page.internal),
  );
}

function pageAlert(
  caller: Caller,
  pageId: string,
  alertId: string,
): { row: Alert; internal: boolean } {
  const page = alertPage(caller, pageId);
  const row = alertById(getDrizzle(), alertId);
  if (!row || row.pageId !== page.id)
    throw new ApiError(404, "No such alert on this page.", "not_found");
  return { row, internal: page.internal };
}

export function getPageAlert(caller: Caller, pageId: string, alertId: string) {
  const db = getDrizzle();
  const { row, internal } = pageAlert(caller, pageId, alertId);
  const details = readDetails(row.details);
  return {
    ...alertResource(alertRow(db, row), internal),
    dedupKey: row.dedupKey,
    via: row.via,
    details,
    timeline: alertTimeline(db, row.id).map((l) => ({
      at: iso(l.at),
      kind: l.kind,
      by: l.by,
      body: l.body,
    })),
  };
}

const AUDITS = {
  acknowledge: "alert.acknowledged",
  unacknowledge: "alert.unacknowledged",
  resolve: "alert.resolved",
  snooze: "alert.snoozed",
} as const;

/**
 * Acknowledges, unacknowledges, resolves or snoozes (for `minutes`, 1 to
 * a week); a 409 when the alert was past that already.
 */
export function actOnPageAlert(
  caller: Caller,
  request: Request | null,
  pageId: string,
  alertId: string,
  act: string,
  note: string | null = null,
  minutes: unknown = undefined,
) {
  requireWrite(caller);
  if (
    act !== "acknowledge" &&
    act !== "unacknowledge" &&
    act !== "resolve" &&
    act !== "snooze"
  )
    throw new ApiError(404, "Not found.", "not_found");
  if (
    act === "snooze" &&
    (typeof minutes !== "number" ||
      !Number.isInteger(minutes) ||
      minutes < 1 ||
      minutes > SNOOZE_MAX_MINUTES)
  )
    throw new ApiError(
      400,
      `minutes is a whole number from 1 to ${SNOOZE_MAX_MINUTES}.`,
      "bad_request",
    );
  const db = getDrizzle();
  const { row, internal } = pageAlert(caller, pageId, alertId);
  const actor = alertActor(caller);
  const now = Date.now();
  let changed: Alert | undefined;
  if (act === "snooze") {
    changed = snoozeTo(db, row, minutes as number, actor, now);
    if (changed && note) addAlertNote(db, row.id, note, actor, now);
  } else changed = applyTo(db, row, act, actor, now, note);
  if (!changed)
    throw new ApiError(
      409,
      act === "resolve" || act === "snooze"
        ? "It was resolved already."
        : act === "acknowledge"
          ? "It is acknowledged or resolved already."
          : "It is not acknowledged.",
      "conflict",
    );
  auditKey(caller, request, AUDITS[act], {
    type: "alert",
    id: row.id,
    label: `#${row.number} ${row.summary}`,
  });
  return alertResource(alertRow(db, changed), internal);
}
