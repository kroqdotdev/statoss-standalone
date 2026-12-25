import { serverLimits } from "./server-limits";
import { getDrizzle } from "@/db";
import {
  ApiError,
  callerPage,
  stringList,
  incidentMonitors,
  incidentResource,
  monitorResource,
  reminders,
  requireWrite,
  retryAfterSeconds,
  timestamp,
  type Caller,
} from "./api";
import { auditKey } from "./audit";
import { incidentView } from "./incidents";
import {
  deleteIncidentRecord,
  editIncidentRecord,
  endMaintenanceNow,
  pageIncident,
  postIncidentUpdate,
  publishIncident,
  stopRepeating,
} from "./incident-ops";
import {
  checkNowMessage,
  manualRunLimited,
  runMonitorNow,
} from "./manual-check";
import {
  fromJsonOver,
  monitorToFields,
  parseMonitorForm,
} from "./monitor-form";
import {
  archiveMonitorRow,
  createMonitor,
  deleteMonitorRow,
  moveMonitorTo,
  orderMonitors,
  pageMonitor,
  restoreMonitorRow,
  updateMonitorRow,
} from "./monitor-ops";

/**
 * Changing and removing a page's monitors and incidents through the API,
 * for the REST routes and the MCP tools alike.
 */

function monitorOf(caller: Caller, pageId: string, monitorId: string) {
  const page = callerPage(caller, pageId);
  const row = pageMonitor(getDrizzle(), page.id, monitorId);
  if (!row)
    throw new ApiError(404, "No such monitor on this page.", "not_found");
  return { page, row };
}

/**
 * A monitor body as the form reads it. Answers call the group `group`, so
 * a body may send that as well as `groupName`; both at once must agree.
 * `position` and `archived` are not form fields and are taken out
 * (positionOf, archivedOf).
 */
export function monitorBody(
  body: Record<string, unknown>,
): Record<string, unknown> {
  const rest = { ...body };
  const group = rest.group;
  delete rest.group;
  delete rest.position;
  delete rest.archived;
  if (group === undefined) return rest;
  if (rest.groupName !== undefined && rest.groupName !== group)
    throw new ApiError(
      400,
      "group and groupName are the same field; send one of them.",
      "bad_request",
    );
  return { ...rest, groupName: group };
}

/** `position` from a body: a place in the page's order from 0, or undefined. */
export function positionOf(body: Record<string, unknown>): number | undefined {
  const p = body.position;
  if (p === undefined || p === null) return undefined;
  if (typeof p !== "number" || !Number.isInteger(p) || p < 0)
    throw new ApiError(
      400,
      "position is a whole number from 0, the monitor's place in the page's order.",
      "bad_request",
    );
  return p;
}

/** `archived` from a body: true archives, false restores, undefined leaves it. */
export function archivedOf(body: Record<string, unknown>): boolean | undefined {
  const a = body.archived;
  if (a === undefined || a === null) return undefined;
  if (typeof a !== "boolean")
    throw new ApiError(400, "archived is true or false.", "bad_request");
  return a;
}

/** Adds a monitor: at the end of the page's order, or at `position`. */
export function createMonitorFor(
  caller: Caller,
  request: Request | null,
  pageId: string,
  body: Record<string, unknown>,
) {
  requireWrite(caller);
  const page = callerPage(caller, pageId);
  const position = positionOf(body);
  const parsed = parseMonitorForm(fromJsonOver(monitorBody(body), {}));
  if (parsed.error !== undefined)
    throw new ApiError(400, parsed.error, "bad_request");
  const result = createMonitor(
    getDrizzle(),
    page,
    serverLimits(),
    parsed.values,
    Date.now(),
  );
  if ("error" in result) throw new ApiError(422, result.error, "limit_reached");
  let made = result.monitor;
  if (position !== undefined) {
    moveMonitorTo(getDrizzle(), page.id, made.id, position);
    made = pageMonitor(getDrizzle(), page.id, made.id) ?? made;
  }
  auditKey(
    caller,
    request,
    "monitor.created",
    { type: "monitor", id: made.id, label: made.name },
    page.name,
  );
  return monitorResource(made, caller);
}

/**
 * Sets the order of a page's monitors, and with it the order of its
 * groups: `monitorIds` (every monitor, once each) or `groups` (group
 * names, null for no group). See orderMonitors.
 */
export function orderMonitorsFor(
  caller: Caller,
  request: Request | null,
  pageId: string,
  body: Record<string, unknown>,
) {
  requireWrite(caller);
  const page = callerPage(caller, pageId);
  const monitorIds = stringList(body.monitorIds, "monitorIds");
  let groups: (string | null)[] | undefined;
  if (body.groups !== undefined && body.groups !== null) {
    if (
      !Array.isArray(body.groups) ||
      !body.groups.every((g) => g === null || typeof g === "string")
    )
      throw new ApiError(
        400,
        "groups has to be a list of group names, null for the monitors in no group.",
        "bad_request",
      );
    groups = body.groups as (string | null)[];
  }
  const now = Date.now();
  const result = orderMonitors(getDrizzle(), page.id, { monitorIds, groups });
  if ("error" in result) throw new ApiError(400, result.error, "bad_request");
  if (result.changed)
    auditKey(
      caller,
      request,
      "monitors.reordered",
      { type: "page", id: page.id, label: page.name },
      monitorIds !== undefined ? "by monitor" : "by group",
    );
  return result.monitors.map((m) => monitorResource(m, caller, now));
}

/**
 * Any field the create call takes; the type itself cannot change.
 * `position` moves the monitor to that place in the page's order.
 */
export function updateMonitorFor(
  caller: Caller,
  request: Request | null,
  pageId: string,
  monitorId: string,
  body: Record<string, unknown>,
) {
  requireWrite(caller);
  const { page, row } = monitorOf(caller, pageId, monitorId);
  if (body.type !== undefined && body.type !== row.type)
    throw new ApiError(
      400,
      "A monitor's type cannot change. Make a new one.",
      "bad_request",
    );
  const position = positionOf(body);
  const archived = archivedOf(body);
  // Checked before anything is written: an archived monitor that stays
  // archived has no place on the page to move to.
  if (position !== undefined && (archived ?? row.archivedAt !== null))
    throw new ApiError(
      409,
      "An archived monitor has no place on the page. Send archived false to restore it.",
      "conflict",
    );
  const parsed = parseMonitorForm(
    fromJsonOver(monitorBody(body), monitorToFields(row)),
  );
  if (parsed.error !== undefined)
    throw new ApiError(400, parsed.error, "bad_request");
  const limits = serverLimits();
  const target = { type: "monitor", id: row.id, label: row.name };
  // Restored first, so a page with no room changes nothing at all.
  if (archived === false && row.archivedAt !== null) {
    const back = restoreMonitorRow(getDrizzle(), page, limits, row);
    if ("error" in back) throw new ApiError(422, back.error, "limit_reached");
    auditKey(caller, request, "monitor.restored", target, page.name);
  }
  const only = Object.keys(body).every((k) => k === "archived");
  let fresh = only
    ? (pageMonitor(getDrizzle(), page.id, row.id) ?? row)
    : updateMonitorRow(getDrizzle(), row, parsed.values);
  if (position !== undefined) {
    moveMonitorTo(getDrizzle(), page.id, row.id, position);
    fresh = pageMonitor(getDrizzle(), page.id, row.id) ?? fresh;
  }
  if (!only)
    auditKey(
      caller,
      request,
      "monitor.changed",
      { ...target, label: fresh.name },
      page.name,
    );
  if (archived === true && fresh.archivedAt === null) {
    fresh = archiveMonitorRow(getDrizzle(), fresh, Date.now());
    auditKey(
      caller,
      request,
      "monitor.archived",
      { ...target, label: fresh.name },
      page.name,
    );
  }
  return monitorResource(fresh, caller);
}

/** Removes a monitor; an automatic incident on it is resolved first. */
export function deleteMonitorFor(
  caller: Caller,
  request: Request | null,
  pageId: string,
  monitorId: string,
): void {
  requireWrite(caller);
  const { page, row } = monitorOf(caller, pageId, monitorId);
  deleteMonitorRow(getDrizzle(), row);
  auditKey(
    caller,
    request,
    "monitor.deleted",
    { type: "monitor", id: row.id, label: row.name },
    page.name,
  );
}

/**
 * Runs one check on a monitor now and records it. The dashboard's Check
 * now button has the same limit, twelve presses a minute for the account.
 */
export async function checkMonitorFor(
  caller: Caller,
  pageId: string,
  monitorId: string,
) {
  requireWrite(caller);
  const { page, row } = monitorOf(caller, pageId, monitorId);
  if (manualRunLimited(caller.userId))
    throw new ApiError(
      429,
      "Too many checks in a row. Try again in a minute.",
      "rate_limited",
      {
        "retry-after": String(
          retryAfterSeconds(`manual:${caller.userId}`, Date.now()),
        ),
      },
    );
  const ran = await runMonitorNow(
    getDrizzle(),
    page.userId,
    serverLimits(),
    row,
  );
  if ("error" in ran) throw new ApiError(409, ran.error, "conflict");
  const { latest } = ran;
  // Read again: the check has just changed its state.
  const fresh = pageMonitor(getDrizzle(), page.id, row.id) ?? row;
  return {
    monitor: monitorResource(fresh, caller),
    check: latest
      ? {
          at: new Date(latest.ts).toISOString(),
          ok: latest.ok === 1,
          statusCode: latest.statusCode,
          latencyMs: latest.latencyMs,
          error: latest.error,
          message: checkNowMessage(latest),
        }
      : null,
  };
}

// ---------------------------------------------------------------------------
// Incidents

function incidentOf(caller: Caller, pageId: string, incidentId: string) {
  const page = callerPage(caller, pageId);
  const row = pageIncident(getDrizzle(), page.id, incidentId);
  if (!row)
    throw new ApiError(404, "No such incident on this page.", "not_found");
  return { page, row };
}

function resourceOf(id: string) {
  const view = incidentView(getDrizzle(), id);
  return view ? incidentResource(view) : null;
}

/** Title, impact, the window, the monitors, the post-mortem. Posts nothing. */
export function updateIncidentFor(
  caller: Caller,
  request: Request | null,
  pageId: string,
  incidentId: string,
  body: Record<string, unknown>,
) {
  requireWrite(caller);
  const { page, row } = incidentOf(caller, pageId, incidentId);
  // "repeat": null stops the repeating entry the window was planned from;
  // sent again, it changes nothing.
  if (body.repeat !== undefined) {
    if (body.repeat !== null)
      throw new ApiError(
        400,
        "A repeat can only be stopped here: send repeat null.",
        "bad_request",
      );
    if (row.seriesId === null)
      throw new ApiError(400, "That window does not repeat.", "bad_request");
    if (!("error" in stopRepeating(getDrizzle(), row, Date.now())))
      auditKey(
        caller,
        request,
        "maintenance.stopped",
        { type: "incident", id: row.id, label: row.title },
        page.name,
      );
  }
  // On-call: "internal": false puts an internal incident on the page and
  // tells subscribers unless "notify" is false. There is no way back. Any
  // edit in the same request is made first, so what is mailed is final.
  if (body.internal !== undefined && typeof body.internal !== "boolean")
    throw new ApiError(400, "internal is true or false.", "bad_request");
  if (body.internal === true && !row.internal)
    throw new ApiError(
      400,
      "An incident on the page cannot be made internal.",
      "bad_request",
    );
  const publishing = body.internal === false && row.internal;
  const publish = () => {
    const fresh = pageIncident(getDrizzle(), page.id, row.id);
    if (!fresh) throw new ApiError(404, "No such incident.", "not_found");
    const published = publishIncident(
      getDrizzle(),
      page,
      fresh,
      { notify: body.notify !== false },
      Date.now(),
    );
    if ("error" in published)
      throw new ApiError(409, published.error, "conflict");
    auditKey(
      caller,
      request,
      "incident.published",
      { type: "incident", id: row.id, label: fresh.title },
      page.name,
    );
  };
  if (Object.keys(body).every((k) => k === "internal" || k === "notify")) {
    if (publishing) publish();
    return resourceOf(row.id);
  }
  const result = editIncidentRecord(getDrizzle(), page, row, {
    title: body.title === undefined ? undefined : String(body.title),
    impact: body.impact === undefined ? undefined : String(body.impact),
    startsAt: timestamp(body.startsAt, "startsAt"),
    endsAt: timestamp(body.endsAt, "endsAt"),
    remind: reminders(body),
    ...incidentMonitors(body),
    postmortem:
      body.postmortem === undefined
        ? undefined
        : body.postmortem === null
          ? null
          : String(body.postmortem),
  });
  if ("error" in result) throw new ApiError(400, result.error, "bad_request");
  if (publishing) publish();
  auditKey(
    caller,
    request,
    body.postmortem !== undefined &&
      Object.keys(body).every((k) => k === "postmortem")
      ? "postmortem.saved"
      : "incident.edited",
    {
      type: "incident",
      id: row.id,
      label: body.title === undefined ? row.title : String(body.title),
    },
    page.name,
  );
  return resourceOf(row.id);
}

/** Removes an incident or a maintenance window with its updates. */
export function deleteIncidentFor(
  caller: Caller,
  request: Request | null,
  pageId: string,
  incidentId: string,
): void {
  requireWrite(caller);
  const { page, row } = incidentOf(caller, pageId, incidentId);
  deleteIncidentRecord(getDrizzle(), row);
  auditKey(
    caller,
    request,
    "incident.deleted",
    { type: "incident", id: row.id, label: row.title },
    page.name,
  );
}

/**
 * Posts an update. On an incident, status "resolved" closes it. On a
 * maintenance window, status "completed" ends it now.
 */
export function postUpdateFor(
  caller: Caller,
  request: Request | null,
  pageId: string,
  incidentId: string,
  body: Record<string, unknown>,
) {
  requireWrite(caller);
  const { page, row } = incidentOf(caller, pageId, incidentId);
  const db = getDrizzle();
  const now = Date.now();
  const ending = row.kind === "maintenance" && body.status === "completed";
  const result = ending
    ? endMaintenanceNow(db, page, row, now, body.notify !== false)
    : postIncidentUpdate(
        db,
        page,
        row,
        {
          status: body.status === undefined ? undefined : String(body.status),
          message: String(body.message ?? ""),
          notify: body.notify !== false,
        },
        now,
      );
  if ("error" in result) throw new ApiError(400, result.error, "bad_request");
  auditKey(
    caller,
    request,
    ending ? "maintenance.ended" : "incident.updated",
    { type: "incident", id: row.id, label: row.title },
    page.name,
  );
  return resourceOf(row.id);
}
