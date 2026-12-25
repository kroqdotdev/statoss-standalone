import { randomUUID } from "node:crypto";
import type { AlertSeverity } from "@/db/schema";

/**
 * Opsgenie's Alert API, read the way Opsgenie reads it, so anything that
 * sends to api.opsgenie.com (Alertmanager, Grafana, Zabbix, the SDKs) can
 * send here by changing the base URL. Every change answers 202 with a
 * request id, which the sender may look up afterwards.
 * https://docs.opsgenie.com/docs/alert-api
 */

const HEADERS = { "cache-control": "no-store" };

/** Opsgenie's limits. */
export const ALIAS_MAX = 512;
export const DESCRIPTION_MAX = 15_000;
export const ENTITY_MAX = 512;
export const NOTE_MAX = 25_000;
const TAGS_MAX = 20;
const TAG_MAX = 50;
const DETAILS_MAX = 8000;

export function requestId(): string {
  return randomUUID();
}

/** Seconds since the request began, as Opsgenie's "took". */
function took(startedAt: number): number {
  return Math.max(0, (Date.now() - startedAt) / 1000);
}

/** The key from "Authorization: GenieKey <key>", Basic with the key as the password, or ?apiKey=. */
export function genieKey(request: Request): string | null {
  const auth = request.headers.get("authorization")?.trim() ?? "";
  const genie = /^GenieKey\s+(\S+)$/i.exec(auth);
  if (genie) return genie[1];
  const basic = /^Basic\s+(\S+)$/i.exec(auth);
  if (basic) {
    try {
      const decoded = Buffer.from(basic[1], "base64").toString("utf8");
      const key = decoded.slice(decoded.indexOf(":") + 1);
      return key || null;
    } catch {
      return null;
    }
  }
  return new URL(request.url).searchParams.get("apiKey");
}

export function processing(id: string, startedAt: number): Response {
  return Response.json(
    {
      result: "Request will be processed",
      took: took(startedAt),
      requestId: id,
    },
    { status: 202, headers: HEADERS },
  );
}

export function failure(
  status: number,
  message: string,
  startedAt: number,
  errors?: Record<string, string>,
): Response {
  return Response.json(
    {
      message,
      ...(errors ? { errors } : {}),
      took: took(startedAt),
      requestId: requestId(),
    },
    { status, headers: HEADERS },
  );
}

export function unauthenticated(startedAt: number): Response {
  return failure(401, "Could not authenticate", startedAt);
}

export function unprocessable(
  startedAt: number,
  errors: Record<string, string>,
): Response {
  return failure(
    422,
    "Request body is not processable. Please check the errors.",
    startedAt,
    errors,
  );
}

export function tooMany(startedAt: number, retryAfter: number): Response {
  const res = failure(
    429,
    "You are making too many requests! To avoid errors, we recommend you limit requests.",
    startedAt,
  );
  res.headers.set("retry-after", String(retryAfter));
  return res;
}

export function pong(startedAt: number): Response {
  return Response.json(
    {
      result: "PONG - Heartbeat received",
      took: took(startedAt),
      requestId: requestId(),
    },
    { status: 202, headers: HEADERS },
  );
}

export function data(body: unknown, startedAt: number): Response {
  return Response.json(
    { data: body, took: took(startedAt), requestId: requestId() },
    { status: 200, headers: HEADERS },
  );
}

/** P1 to P5 as PagerDuty's severities; P3 is Opsgenie's default. */
export function severityOf(priority: string | undefined): AlertSeverity {
  switch (priority) {
    case "P1":
      return "critical";
    case "P2":
      return "error";
    case "P4":
    case "P5":
      return "info";
    default:
      return "warning";
  }
}

export interface OpsgenieAlert {
  message: string;
  alias: string | null;
  entity: string | null;
  severity: AlertSeverity;
  /** User and note on the create, for the timeline. */
  user: string | null;
  note: string | null;
  details: Record<string, unknown>;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

/** Reads a create request, or what is wrong with it in Opsgenie's words. */
export function readCreate(
  body: unknown,
): { alert: OpsgenieAlert } | { errors: Record<string, string> } {
  if (!isObject(body))
    return { errors: { message: "Message can not be empty." } };
  const message = str(body.message)?.trim();
  if (!message) return { errors: { message: "Message can not be empty." } };
  // Alertmanager sends an empty priority when none is set: Opsgenie's default.
  const priority = str(body.priority) || undefined;
  if (priority !== undefined && !/^P[1-5]$/.test(priority))
    return {
      errors: { priority: "Priority should be one of [P1, P2, P3, P4, P5]" },
    };
  const alias = str(body.alias)?.trim() || null;
  if (alias && alias.length > ALIAS_MAX)
    return {
      errors: {
        alias: `Alias can not be longer than ${ALIAS_MAX} characters.`,
      },
    };
  const details: Record<string, unknown> = {};
  const description = str(body.description);
  if (description) details.description = description.slice(0, DESCRIPTION_MAX);
  if (Array.isArray(body.tags))
    details.tags = body.tags
      .filter((t): t is string => typeof t === "string")
      .slice(0, TAGS_MAX)
      .map((t) => t.slice(0, TAG_MAX));
  if (isObject(body.details)) {
    const json = JSON.stringify(body.details);
    if (json.length <= DETAILS_MAX) details.details = body.details;
  }
  if (priority) details.priority = priority;
  const source = str(body.source);
  if (source) details.source = source.slice(0, 100);
  if (Array.isArray(body.actions))
    details.actions = body.actions
      .filter((a): a is string => typeof a === "string")
      .slice(0, 10);
  if (Array.isArray(body.responders))
    details.responders = body.responders.slice(0, 50);
  return {
    alert: {
      message,
      alias,
      entity: str(body.entity)?.slice(0, ENTITY_MAX) || null,
      severity: severityOf(priority),
      user: str(body.user)?.slice(0, 100) || null,
      note: str(body.note)?.slice(0, NOTE_MAX) || null,
      details,
    },
  };
}

/** The user, source and note an action request may carry. */
export function readActionBody(body: unknown): {
  user: string | null;
  source: string | null;
  note: string | null;
} {
  if (!isObject(body)) return { user: null, source: null, note: null };
  return {
    user: str(body.user)?.slice(0, 100) || null,
    source: str(body.source)?.slice(0, 100) || null,
    note: str(body.note)?.slice(0, NOTE_MAX) || null,
  };
}

export type IdentifierType = "id" | "tiny" | "alias";

/** ?identifierType=, which defaults to id. Null when it is none of the three. */
export function identifierType(url: string): IdentifierType | null {
  const given = new URL(url).searchParams.get("identifierType") ?? "id";
  return given === "id" || given === "tiny" || given === "alias" ? given : null;
}

/** Opsgenie's word for each action, in the request records. */
export const ACTION_NAMES = {
  create: "Create",
  acknowledge: "Acknowledge",
  unacknowledge: "UnAcknowledge",
  close: "Close",
  notes: "AddNote",
  message: "UpdateMessage",
  description: "UpdateDescription",
} as const;
