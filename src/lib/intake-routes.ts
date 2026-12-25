import { getDrizzle } from "@/db";
import type { Alert } from "@/db/schema";
import {
  accepted,
  acceptedV1,
  changeAccepted,
  invalidEvent,
  readChangeEvent,
  readEventV1,
  readEventV2,
  throttled,
  throttledV1,
  unrecognized,
} from "./intake-pagerduty";
import {
  ACTION_NAMES,
  data,
  failure,
  genieKey,
  identifierType,
  pong,
  processing,
  readActionBody,
  readCreate,
  requestId,
  tooMany,
  unauthenticated,
  unprocessable,
} from "./intake-opsgenie";
import {
  applyByKey,
  applyTo,
  applyTrigger,
  findByIdentifier,
  heartbeatByName,
  intakeOpen,
  readJsonBody,
  readOnlyAnswer,
  recordRequest,
  requestOf,
  senderName,
  takeIntake,
} from "./intake";
import { addAlertNote, rewordAlert } from "./alert-records";
import { readSentry } from "./intake-sentry";
import { bumpDataVersion } from "./data-version";
import { recordDeploy } from "./deploys";
import { recordPing } from "./heartbeats";
import { sourceByKey, type SourceOwner } from "./on-call";

/**
 * The intake endpoints' handlers, one per path a sender knows. The routes
 * under src/app/api/intake are thin; api.<root> serves them at PagerDuty's
 * and Opsgenie's own paths (src/proxy.ts).
 */

const NOT_ACTIVE = "On-call is turned off on this StatOSS server";

/** PagerDuty Events API v2: POST /v2/enqueue. */
export async function pagerDutyV2(request: Request): Promise<Response> {
  const now = Date.now();
  const body = await readJsonBody(request);
  if (!body.ok) return unrecognized();
  const read = readEventV2(body.value);
  if ("errors" in read) return invalidEvent(read.errors);
  const e = read.event;
  const db = getDrizzle();
  const owner = sourceByKey(db, e.routingKey);
  if (!owner)
    return invalidEvent(["'routing_key' is not a StatOSS source key"]);
  const open = intakeOpen();
  if (open === "read-only") return readOnlyAnswer();
  if (open === "off" && e.action === "trigger")
    return invalidEvent([NOT_ACTIVE]);
  const wait = takeIntake(owner.source.id, now);
  if (wait !== null) return throttled(wait);
  if (e.action === "trigger") {
    const { alert } = applyTrigger(
      db,
      owner,
      {
        dedupKey: e.dedupKey,
        summary: e.summary ?? "",
        severity: e.severity ?? "critical",
        affected: e.source ?? null,
        details: e.details ?? {},
        via: "pagerduty",
      },
      now,
    );
    return accepted(alert.dedupKey);
  }
  applyByKey(
    db,
    owner,
    e.action,
    e.dedupKey!,
    {
      by: senderName(owner, "pagerduty"),
    },
    now,
  );
  return accepted(e.dedupKey!);
}

/** PagerDuty Events API v1: POST /generic/2010-04-15/create_event.json. */
export async function pagerDutyV1(request: Request): Promise<Response> {
  const now = Date.now();
  const body = await readJsonBody(request);
  if (!body.ok) return invalidEvent(["Event object is invalid"]);
  const read = readEventV1(body.value);
  if ("errors" in read) return invalidEvent(read.errors);
  const e = read.event;
  const db = getDrizzle();
  const owner = sourceByKey(db, e.routingKey);
  if (!owner) return invalidEvent(["Service key is not a StatOSS source key"]);
  const open = intakeOpen();
  if (open === "read-only") return readOnlyAnswer();
  if (open === "off" && e.action === "trigger")
    return invalidEvent([NOT_ACTIVE]);
  if (takeIntake(owner.source.id, now) !== null) return throttledV1();
  if (e.action === "trigger") {
    const { alert } = applyTrigger(
      db,
      owner,
      {
        dedupKey: e.dedupKey,
        summary: e.summary ?? "",
        severity: "critical",
        affected: e.source || null,
        details: e.details ?? {},
        via: "pagerduty-v1",
      },
      now,
    );
    return acceptedV1(alert.dedupKey);
  }
  applyByKey(
    db,
    owner,
    e.action,
    e.dedupKey!,
    {
      by: senderName(owner, "pagerduty-v1"),
    },
    now,
  );
  return acceptedV1(e.dedupKey!);
}

/** PagerDuty change events: POST /v2/change/enqueue, a deploy marker on the page. */
export async function pagerDutyChange(request: Request): Promise<Response> {
  const now = Date.now();
  const body = await readJsonBody(request);
  if (!body.ok) return unrecognized();
  const read = readChangeEvent(body.value);
  if ("errors" in read) return invalidEvent(read.errors);
  const e = read.event;
  const db = getDrizzle();
  const owner = sourceByKey(db, e.routingKey);
  if (!owner)
    return invalidEvent(["'routing_key' is not a StatOSS source key"]);
  const open = intakeOpen();
  if (open === "read-only") return readOnlyAnswer();
  if (open === "off") return invalidEvent([NOT_ACTIVE]);
  const wait = takeIntake(owner.source.id, now);
  if (wait !== null) return throttled(wait);
  const marked = recordDeploy(
    db,
    owner.page.id,
    {
      version: e.summary.slice(0, 80),
      url: e.link && e.link.length <= 500 ? e.link : null,
      note: e.source
        ? `${owner.source.name}: ${e.source}`.slice(0, 500)
        : owner.source.name.slice(0, 500),
      // A change from further back than a marker keeps, or ahead of the
      // clock, is marked when it arrived.
      ts:
        e.timestamp !== null &&
        e.timestamp <= now &&
        e.timestamp > now - 364 * 86_400_000
          ? e.timestamp
          : now,
    },
    now,
  );
  if ("error" in marked) return invalidEvent([marked.error]);
  bumpDataVersion();
  return changeAccepted();
}

/** The source an Opsgenie request's key names, or the answer to give instead. */
function opsgenieOwner(
  request: Request,
  startedAt: number,
  /** Acting on alerts already open is taken from a team without on-call. */
  whileOff = false,
): SourceOwner | Response {
  const key = genieKey(request);
  const owner = key ? sourceByKey(getDrizzle(), key) : null;
  if (!owner) return unauthenticated(startedAt);
  const open = intakeOpen();
  if (open === "read-only") return readOnlyAnswer();
  if (open === "off" && !whileOff) return failure(402, NOT_ACTIVE, startedAt);
  const wait = takeIntake(owner.source.id, startedAt);
  if (wait !== null) return tooMany(startedAt, wait);
  return owner;
}

/** Opsgenie: POST /v2/alerts. */
export async function opsgenieCreate(request: Request): Promise<Response> {
  const startedAt = Date.now();
  const owner = opsgenieOwner(request, startedAt);
  if (owner instanceof Response) return owner;
  const body = await readJsonBody(request);
  if (!body.ok)
    return body.tooBig
      ? failure(413, "Request is too big.", startedAt)
      : failure(400, "Request body is not valid JSON.", startedAt);
  const read = readCreate(body.value);
  if ("errors" in read) return unprocessable(startedAt, read.errors);
  const a = read.alert;
  const db = getDrizzle();
  const id = requestId();
  const { alert, created } = applyTrigger(
    db,
    owner,
    {
      dedupKey: a.alias,
      summary: a.message,
      severity: a.severity,
      affected: a.entity,
      details: a.details,
      via: "opsgenie",
      note: a.note,
    },
    startedAt,
    senderName(owner, "opsgenie", a.user),
  );
  recordRequest(
    db,
    owner,
    id,
    {
      action: ACTION_NAMES.create,
      ok: true,
      status: created ? "Created alert" : "Alert count increased",
      alert,
    },
    startedAt,
  );
  return processing(id, startedAt);
}

type Act = "acknowledge" | "unacknowledge" | "close" | "notes";

function isAct(action: string): action is Act {
  return (
    action === "acknowledge" ||
    action === "unacknowledge" ||
    action === "close" ||
    action === "notes"
  );
}

const DONE: Record<Act, string> = {
  acknowledge: "Acknowledged",
  unacknowledge: "Unacknowledged",
  close: "Closed",
  notes: "Added note",
};

const ALREADY: Record<Exclude<Act, "notes">, string> = {
  acknowledge: "Alert is not open or is acknowledged already",
  unacknowledge: "Alert is not acknowledged",
  close: "Alert is already closed",
};

/** Opsgenie: POST /v2/alerts/{identifier}/{acknowledge|unacknowledge|close|notes}. */
export async function opsgenieAction(
  request: Request,
  identifier: string,
  action: string,
): Promise<Response> {
  const startedAt = Date.now();
  if (!isAct(action)) return failure(404, "Not found.", startedAt);
  const owner = opsgenieOwner(request, startedAt, true);
  if (owner instanceof Response) return owner;
  const type = identifierType(request.url);
  if (!type)
    return unprocessable(startedAt, {
      identifierType: "Should be one of [id, tiny, alias]",
    });
  const body = await readJsonBody(request, {});
  if (!body.ok)
    return failure(400, "Request body is not valid JSON.", startedAt);
  const extra = readActionBody(body.value);
  if (action === "notes" && !extra.note)
    return unprocessable(startedAt, { note: "Note can not be empty." });
  const db = getDrizzle();
  const id = requestId();
  const target = findByIdentifier(db, owner, identifier, type);
  const record = (ok: boolean, status: string, alert?: Alert) =>
    recordRequest(
      db,
      owner,
      id,
      { action: ACTION_NAMES[action], ok, status, alert },
      startedAt,
    );
  if (!target) {
    record(false, "Alert does not exist");
    return processing(id, startedAt);
  }
  const actor = { by: senderName(owner, "opsgenie", extra.user) };
  if (action === "notes") {
    addAlertNote(db, target.id, extra.note!, actor, startedAt);
    record(true, DONE.notes, target);
    return processing(id, startedAt);
  }
  const changed = applyTo(
    db,
    target,
    action === "close" ? "resolve" : action,
    actor,
    startedAt,
    extra.note,
  );
  record(
    changed !== undefined,
    changed ? DONE[action] : ALREADY[action],
    target,
  );
  return processing(id, startedAt);
}

/** Opsgenie: PUT /v2/alerts/{identifier}/message and /description. */
export async function opsgenieUpdate(
  request: Request,
  identifier: string,
  field: string,
): Promise<Response> {
  const startedAt = Date.now();
  if (field !== "message" && field !== "description")
    return failure(404, "Not found.", startedAt);
  const owner = opsgenieOwner(request, startedAt, true);
  if (owner instanceof Response) return owner;
  const type = identifierType(request.url);
  if (!type)
    return unprocessable(startedAt, {
      identifierType: "Should be one of [id, tiny, alias]",
    });
  const body = await readJsonBody(request, {});
  const value =
    body.ok && typeof body.value === "object" && body.value !== null
      ? (body.value as Record<string, unknown>)[field]
      : undefined;
  if (typeof value !== "string" || (field === "message" && value.trim() === ""))
    return unprocessable(startedAt, {
      [field]:
        field === "message"
          ? "Message can not be empty."
          : "Description should be a string.",
    });
  const db = getDrizzle();
  const id = requestId();
  const target = findByIdentifier(db, owner, identifier, type);
  const actor = { by: senderName(owner, "opsgenie") };
  const ok = target
    ? rewordAlert(
        db,
        target.id,
        field === "message" ? { summary: value } : { description: value },
        actor,
        startedAt,
      )
    : false;
  recordRequest(
    db,
    owner,
    id,
    {
      action: ACTION_NAMES[field],
      ok,
      status: ok ? "Updated" : "Alert does not exist",
      alert: target,
    },
    startedAt,
  );
  return processing(id, startedAt);
}

/** Opsgenie's word for an alert's priority, from our severity. */
const PRIORITY = { critical: "P1", error: "P2", warning: "P3", info: "P5" };

/** An alert as Opsgenie's GET /v2/alerts/{identifier} gives it. */
export function opsgenieView(a: Alert, sourceName: string) {
  const details = a.details
    ? (JSON.parse(a.details) as Record<string, unknown>)
    : {};
  const iso = (t: number | null) =>
    t === null ? undefined : new Date(t).toISOString();
  return {
    id: a.id,
    tinyId: String(a.number),
    alias: a.dedupKey,
    message: a.summary,
    status: a.status === "resolved" ? "closed" : "open",
    acknowledged: a.status === "acknowledged" || a.acknowledgedAt !== null,
    isSeen: a.acknowledgedAt !== null,
    tags: Array.isArray(details.tags) ? details.tags : [],
    snoozed: false,
    count: a.count,
    lastOccurredAt: iso(a.lastTriggeredAt),
    createdAt: iso(a.createdAt),
    updatedAt: iso(
      Math.max(a.lastTriggeredAt, a.acknowledgedAt ?? 0, a.resolvedAt ?? 0),
    ),
    source: typeof details.source === "string" ? details.source : sourceName,
    owner: "",
    priority:
      typeof details.priority === "string"
        ? details.priority
        : PRIORITY[a.severity],
    responders: [],
    integration: { id: a.sourceId ?? "", name: sourceName, type: "API" },
    report: {
      ...(a.acknowledgedAt !== null
        ? {
            ackTime: a.acknowledgedAt - a.createdAt,
            acknowledgedBy: a.acknowledgedBy ?? "",
          }
        : {}),
      ...(a.resolvedAt !== null
        ? {
            closeTime: a.resolvedAt - a.createdAt,
            closedBy: a.resolvedBy ?? "",
          }
        : {}),
    },
    entity: a.affected ?? "",
    description:
      typeof details.description === "string" ? details.description : "",
    details:
      details.details && typeof details.details === "object"
        ? details.details
        : {},
  };
}

/** Opsgenie: GET /v2/alerts/{identifier}. */
export async function opsgenieGet(
  request: Request,
  identifier: string,
): Promise<Response> {
  const startedAt = Date.now();
  const owner = opsgenieOwner(request, startedAt, true);
  if (owner instanceof Response) return owner;
  const type = identifierType(request.url);
  if (!type)
    return unprocessable(startedAt, {
      identifierType: "Should be one of [id, tiny, alias]",
    });
  const target = findByIdentifier(getDrizzle(), owner, identifier, type);
  if (!target) return failure(404, "Alert does not exist", startedAt);
  return data(opsgenieView(target, owner.source.name), startedAt);
}

/** Opsgenie: GET /v2/alerts/requests/{requestId}. */
export async function opsgenieRequest(
  request: Request,
  id: string,
): Promise<Response> {
  const startedAt = Date.now();
  const owner = opsgenieOwner(request, startedAt, true);
  if (owner instanceof Response) return owner;
  const row = requestOf(getDrizzle(), owner, id);
  if (!row)
    return failure(
      404,
      "Request not found. It might not be processed, yet.",
      startedAt,
    );
  return data(
    {
      success: row.ok,
      action: row.action,
      processedAt: new Date(row.at).toISOString(),
      integrationId: owner.source.id,
      isSuccess: row.ok,
      status: row.status,
      alertId: row.alertId ?? "",
      alias: row.alias ?? "",
    },
    startedAt,
  );
}

/**
 * Opsgenie heartbeats: /v2/heartbeats/{name}/ping, any method. The
 * heartbeat monitor of that name on the source's page counts it. Like
 * Opsgenie, the answer is the same whether it names one or not.
 */
export async function opsgeniePing(
  request: Request,
  name: string,
): Promise<Response> {
  const startedAt = Date.now();
  const owner = opsgenieOwner(request, startedAt);
  if (owner instanceof Response) return owner;
  const db = getDrizzle();
  const found = heartbeatByName(db, owner, name);
  if (found) recordPing(db, found.id, startedAt);
  return pong(startedAt);
}

function sentryAnswer(status: number, message: string): Response {
  return Response.json(
    { message },
    { status, headers: { "cache-control": "no-store" } },
  );
}

/**
 * Sentry's webhooks: POST api.<root>/sentry/{key}. The key in the path is
 * the source's; Sentry tries again on anything but a 2xx, so what we do
 * not page about is still a 200.
 */
export async function sentryWebhook(
  request: Request,
  key: string,
): Promise<Response> {
  const now = Date.now();
  const db = getDrizzle();
  const owner = sourceByKey(db, key);
  if (!owner) return sentryAnswer(404, "Unknown source.");
  const open = intakeOpen();
  if (open === "read-only") return readOnlyAnswer();

  const wait = takeIntake(owner.source.id, now);
  if (wait !== null) {
    const res = sentryAnswer(429, "Too many events. Try again shortly.");
    res.headers.set("retry-after", String(wait));
    return res;
  }
  const body = await readJsonBody(request);
  if (!body.ok)
    return sentryAnswer(body.tooBig ? 413 : 400, "The body is not JSON.");
  const read = readSentry(
    request.headers.get("sentry-hook-resource"),
    body.value,
  );
  if ("error" in read) return sentryAnswer(400, read.error);
  if (open === "off" && read.kind === "trigger")
    return sentryAnswer(402, NOT_ACTIVE);
  if (read.kind === "trigger")
    applyTrigger(
      db,
      owner,
      {
        dedupKey: read.dedupKey,
        summary: read.summary,
        severity: read.severity,
        affected: read.affected,
        details: read.details,
        via: "sentry",
      },
      now,
    );
  else if (read.kind === "resolve")
    applyByKey(
      db,
      owner,
      "resolve",
      read.dedupKey,
      { by: senderName(owner, "sentry") },
      now,
    );
  return sentryAnswer(
    200,
    read.kind === "ignore" ? "Nothing to do." : "Taken.",
  );
}
