import type { AlertSeverity } from "@/db/schema";

/**
 * PagerDuty's Events API, read the way PagerDuty reads it, so anything
 * that sends to events.pagerduty.com can send here instead by changing
 * the URL: v2 alert events (/v2/enqueue), v2 change events
 * (/v2/change/enqueue) and the older v1 (create_event.json). The answers
 * have PagerDuty's shapes and status codes too, since senders read them:
 * a 400 is not tried again, a 429 is.
 * https://developer.pagerduty.com/docs/events-api-v2-overview
 */

export type PagerDutyAction = "trigger" | "acknowledge" | "resolve";

export interface PagerDutyEvent {
  routingKey: string;
  action: PagerDutyAction;
  /** Null on a trigger without one: the alert stands alone. */
  dedupKey: string | null;
  /** Trigger only. */
  summary?: string;
  source?: string;
  severity?: AlertSeverity;
  /** The rest, kept on the alert as the sender sent it. */
  details?: Record<string, unknown>;
}

export interface ChangeEvent {
  routingKey: string;
  summary: string;
  source: string | null;
  timestamp: number | null;
  link: string | null;
}

/** PagerDuty's limits: 255 for the key, 1,024 for the summary. */
const DEDUP_MAX = 255;
const SUMMARY_MAX = 1024;
/** 512 KB a request. */
export const BODY_MAX = 512 * 1024;

const SEVERITIES: readonly string[] = ["critical", "error", "warning", "info"];
const ACTIONS: readonly string[] = ["trigger", "acknowledge", "resolve"];

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

const HEADERS = { "cache-control": "no-store" };

/** 202 Accepted with the key, as PagerDuty answers. */
export function accepted(dedupKey: string): Response {
  return Response.json(
    { status: "success", message: "Event processed", dedup_key: dedupKey },
    { status: 202, headers: HEADERS },
  );
}

export function invalidEvent(errors: string[]): Response {
  return Response.json(
    { status: "invalid event", message: "Event object is invalid", errors },
    { status: 400, headers: HEADERS },
  );
}

export function unrecognized(): Response {
  return Response.json(
    {
      status: "Unrecognized object",
      message: "Event object format is unrecognized",
      errors: ["JSON parse error"],
    },
    { status: 400, headers: HEADERS },
  );
}

export function throttled(retryAfterSeconds: number): Response {
  return Response.json(
    {
      status: "throttle event",
      message:
        "Requests for this service are arriving too quickly. Please retry later.",
    },
    {
      status: 429,
      headers: { ...HEADERS, "retry-after": String(retryAfterSeconds) },
    },
  );
}

/** Reads a v2 alert event, or says what is wrong with it in PagerDuty's words. */
export function readEventV2(
  body: unknown,
): { event: PagerDutyEvent } | { errors: string[] } {
  if (!isObject(body)) return { errors: ["Event object is invalid"] };
  const errors: string[] = [];
  const routingKey = str(body.routing_key);
  if (!routingKey) errors.push("'routing_key' is missing or blank");
  const action = str(body.event_action);
  if (!action || !ACTIONS.includes(action)) {
    errors.push(
      "'event_action' is invalid (must be one of: trigger, acknowledge, resolve)",
    );
    // Which other fields are needed depends on the action.
    return { errors };
  }
  const rawKey = body.dedup_key;
  const dedupKey =
    typeof rawKey === "string" && rawKey !== ""
      ? rawKey
      : typeof rawKey === "number"
        ? String(rawKey)
        : null;
  if (dedupKey !== null && dedupKey.length > DEDUP_MAX)
    errors.push(`'dedup_key' must be ${DEDUP_MAX} characters or fewer`);
  if (action === "acknowledge" || action === "resolve") {
    if (!dedupKey) errors.push("'dedup_key' is missing or blank");
    if (errors.length > 0) return { errors };
    return {
      event: {
        routingKey: routingKey!,
        action: action as PagerDutyAction,
        dedupKey,
      },
    };
  }
  const payload = body.payload;
  if (!isObject(payload)) {
    errors.push("'payload' is missing or not an object");
    return { errors };
  }
  const summary = str(payload.summary);
  if (!summary || summary.trim() === "")
    errors.push("'payload.summary' is missing or blank");
  const source = str(payload.source);
  if (!source || source.trim() === "")
    errors.push("'payload.source' is missing or blank");
  const severity = str(payload.severity);
  if (!severity || !SEVERITIES.includes(severity))
    errors.push(
      "'payload.severity' is invalid (must be one of: critical, error, warning, info)",
    );
  if (errors.length > 0) return { errors };
  const details: Record<string, unknown> = {};
  for (const k of ["component", "group", "class", "timestamp"] as const)
    if (typeof payload[k] === "string" && payload[k] !== "")
      details[k] = payload[k];
  if (payload.custom_details !== undefined)
    details.details = isObject(payload.custom_details)
      ? payload.custom_details
      : { details: payload.custom_details };
  if (Array.isArray(body.links)) details.links = body.links.slice(0, 20);
  if (Array.isArray(body.images)) details.images = body.images.slice(0, 20);
  for (const k of ["client", "client_url"] as const)
    if (typeof body[k] === "string") details[k] = body[k];
  return {
    event: {
      routingKey: routingKey!,
      action: "trigger",
      dedupKey,
      summary: summary!.slice(0, SUMMARY_MAX),
      source: source!,
      severity: severity as AlertSeverity,
      details,
    },
  };
}

/**
 * Reads a v1 event (service_key, event_type, incident_key, description).
 * v1 has no severity; its alerts page as critical.
 * https://developer.pagerduty.com/docs/send-v1-event
 */
export function readEventV1(
  body: unknown,
): { event: PagerDutyEvent } | { errors: string[] } {
  if (!isObject(body)) return { errors: ["Event object is invalid"] };
  const errors: string[] = [];
  const routingKey = str(body.service_key);
  if (!routingKey)
    errors.push("Service key is the wrong length (should be 32 characters)");
  const action = str(body.event_type);
  if (!action || !ACTIONS.includes(action))
    errors.push(
      "event_type is invalid (must be one of: trigger acknowledge resolve)",
    );
  const dedupKey =
    typeof body.incident_key === "string" && body.incident_key !== ""
      ? body.incident_key
      : null;
  if (dedupKey !== null && dedupKey.length > DEDUP_MAX)
    errors.push("incident_key is too long");
  const description = str(body.description);
  if (action === "trigger" && (!description || description.trim() === ""))
    errors.push("Description is missing or blank");
  if ((action === "acknowledge" || action === "resolve") && !dedupKey)
    errors.push("Incident key is missing or blank");
  if (errors.length > 0) return { errors };
  if (action !== "trigger")
    return {
      event: {
        routingKey: routingKey!,
        action: action as PagerDutyAction,
        dedupKey,
      },
    };
  const details: Record<string, unknown> = {};
  if (body.details !== undefined)
    details.details = isObject(body.details)
      ? body.details
      : { details: body.details };
  if (Array.isArray(body.contexts)) details.links = body.contexts.slice(0, 20);
  for (const k of ["client", "client_url"] as const)
    if (typeof body[k] === "string") details[k] = body[k];
  return {
    event: {
      routingKey: routingKey!,
      action: "trigger",
      dedupKey,
      summary: description!.slice(0, SUMMARY_MAX),
      source: str(body.client) ?? "",
      severity: "critical",
      details,
    },
  };
}

/** v1 answers 200, and names the key incident_key. */
export function acceptedV1(incidentKey: string): Response {
  return Response.json(
    {
      status: "success",
      message: "Event processed",
      incident_key: incidentKey,
    },
    { status: 200, headers: HEADERS },
  );
}

/** v1 is throttled with a 403. */
export function throttledV1(): Response {
  return Response.json(
    { status: "throttle event", message: "Too many requests" },
    { status: 403, headers: HEADERS },
  );
}

/** A change event, which becomes a deploy marker on the source's page. */
export function readChangeEvent(
  body: unknown,
): { event: ChangeEvent } | { errors: string[] } {
  if (!isObject(body)) return { errors: ["Event object is invalid"] };
  const errors: string[] = [];
  const routingKey = str(body.routing_key);
  if (!routingKey) errors.push("'routing_key' is missing or blank");
  const payload = body.payload;
  if (!isObject(payload)) {
    errors.push("'payload' is missing or not an object");
    return { errors };
  }
  const summary = str(payload.summary);
  if (!summary || summary.trim() === "")
    errors.push("'payload.summary' is missing or blank");
  if (errors.length > 0) return { errors };
  const ts =
    typeof payload.timestamp === "string" ? Date.parse(payload.timestamp) : NaN;
  const links = Array.isArray(body.links) ? body.links : [];
  const first = links.find(
    (l): l is { href: string } =>
      isObject(l) && typeof l.href === "string" && /^https?:\/\//i.test(l.href),
  );
  return {
    event: {
      routingKey: routingKey!,
      summary: summary!.trim().slice(0, SUMMARY_MAX),
      source: str(payload.source) ?? null,
      timestamp: Number.isFinite(ts) ? ts : null,
      link: first ? first.href : null,
    },
  };
}

export function changeAccepted(): Response {
  return Response.json(
    { status: "success", message: "Change event processed" },
    { status: 202, headers: HEADERS },
  );
}
