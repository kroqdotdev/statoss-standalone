import {
  DEFAULT_CERTIFICATE_WARN_DAYS,
  DEFAULT_DOMAIN_WARN_DAYS,
  DEFAULT_TIMEOUT_MS,
  DNS_TYPES,
} from "../../prober/constants.mjs";
import type { MonitorType } from "@/db/schema";

/**
 * What the dashboard knows about monitor types: names, hints, which
 * ones run over the network, which ones have a response time. Nothing
 * here touches Node, so the forms in the browser can import it; the
 * checks themselves live in checker.ts.
 */

export { DEFAULT_CERTIFICATE_WARN_DAYS, DEFAULT_DOMAIN_WARN_DAYS, DNS_TYPES };

/**
 * The highest slow threshold a monitor can have. A check that takes
 * longer than the timeout is a failure, not a slow success, so anything
 * above it could never trip.
 */
export const MAX_SLOW_THRESHOLD_MS = DEFAULT_TIMEOUT_MS - 1;

/** The request methods a monitor can use. */
export const METHODS = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
] as const;
export type Method = (typeof METHODS)[number];

/** What each type is called in the dashboard. */
export const TYPE_LABELS: Record<MonitorType, string> = {
  http: "HTTP",
  tcp: "TCP port",
  dns: "DNS",
  ping: "Ping",
  certificate: "Certificate",
  domain: "Domain expiry",
  heartbeat: "Heartbeat",
  component: "Component",
};

/** Certificate ports where the check speaks SMTP and asks for STARTTLS first. */
export const SMTP_STARTTLS_PORTS: ReadonlySet<number> = new Set([
  25, 587, 2525,
]);

/** One line on what each type does, for the type picker. */
export const TYPE_HINTS: Record<MonitorType, string> = {
  http: "Requests a URL and expects a 2xx, or a status and keyword you choose.",
  tcp: "Opens a connection to a host and port, and can expect text in the server's greeting.",
  dns: "Looks a name up and expects records back.",
  ping: "Sends one ICMP echo to a host.",
  certificate:
    "Checks the TLS certificate and fails before it expires. Ports 25, 587 and 2525 use SMTP's STARTTLS.",
  domain: "Asks the registry when the domain expires and fails before it does.",
  heartbeat:
    "Your job pings a URL on a schedule; two checks in a row without a ping mark it down.",
  component: "No check. You set its state by hand, or an incident does.",
};

/** Types the scheduler runs against the network, and asks the prober to confirm. */
export const REMOTE_TYPES: ReadonlySet<MonitorType> = new Set([
  "http",
  "tcp",
  "dns",
  "ping",
  "certificate",
  "domain",
]);

/** Types whose response time means something and can be slow. */
export const LATENCY_TYPES: ReadonlySet<MonitorType> = new Set([
  "http",
  "tcp",
  "dns",
  "ping",
]);

/**
 * How often a type runs at most, whatever the server's interval. A registry
 * or a certificate does not change by the minute, and RDAP servers rate
 * limit callers who ask as if it did.
 */
export const TYPE_MIN_INTERVAL_SECONDS: Partial<Record<MonitorType, number>> = {
  certificate: 60 * 60,
  domain: 6 * 60 * 60,
};

/**
 * How often a monitor of this type is checked on a server with that
 * interval: the server's, the type's, or the monitor's own when that is
 * longer (monitor.interval_seconds), whichever is least often.
 */
export function checkIntervalSeconds(
  type: MonitorType,
  planIntervalSeconds: number,
  ownIntervalSeconds: number | null = null,
): number {
  return Math.max(
    planIntervalSeconds,
    TYPE_MIN_INTERVAL_SECONDS[type] ?? 0,
    ownIntervalSeconds ?? 0,
  );
}

/**
 * Whether a monitor's checks have stopped arriving: three intervals with
 * no result, and five minutes at the least, so one slow tick is not
 * "late". A stored state is shown whatever its age; this is what says
 * how old it is. Heartbeats keep their own clock and components have none.
 */
export function checkLate(
  type: MonitorType,
  lastCheckedAt: number | null,
  planIntervalSeconds: number,
  now: number,
  /** The monitor's own interval, when it has one (monitor.interval_seconds). */
  ownIntervalSeconds: number | null = null,
): boolean {
  if (lastCheckedAt === null || type === "component" || type === "heartbeat")
    return false;
  const interval = checkIntervalSeconds(
    type,
    planIntervalSeconds,
    ownIntervalSeconds,
  );
  return now - lastCheckedAt > Math.max(3 * interval, 5 * 60) * 1000;
}

/** The columns on a monitor row that describe the check. */
export interface RequestColumns {
  type: MonitorType;
  url: string;
  method: string;
  headers: string | null;
  body: string | null;
  expectStatus: number | null;
  keyword: string | null;
  keywordMode: "present" | "absent";
  port: number | null;
  dnsType: string | null;
  dnsExpect: string | null;
  warnDays: number | null;
}

/** Parses the stored headers JSON. A broken value means no headers. */
export function parseHeaders(json: string | null): Record<string, string> {
  if (!json) return {};
  try {
    const value: unknown = JSON.parse(json);
    if (typeof value !== "object" || value === null || Array.isArray(value))
      return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(value))
      if (typeof v === "string") out[k] = v;
    return out;
  } catch {
    return {};
  }
}

/**
 * Turns "Name: value" lines into a headers object, or reports the first
 * line that is not one. Blank lines are skipped.
 */
export function parseHeaderLines(
  text: string,
): { headers: Record<string, string>; error?: undefined } | { error: string } {
  const headers: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "") continue;
    const colon = line.indexOf(":");
    const name = colon > 0 ? line.slice(0, colon).trim() : "";
    if (!isHeaderName(name))
      return {
        error: `"${line}" is not a header. Write one per line as Name: value.`,
      };
    const value = line.slice(colon + 1).trim();
    const error = headerValueError(name, value);
    if (error !== undefined) return { error };
    headers[name] = value;
  }
  return { headers };
}

/** Whether a header name can be sent: letters, digits and hyphens. */
export function isHeaderName(name: string): boolean {
  return /^[A-Za-z0-9-]+$/.test(name);
}

/** Why a header's value cannot be sent, if it cannot. */
export function headerValueError(
  name: string,
  value: string,
): string | undefined {
  // What fetch can send: tabs and bytes up to 255, no other controls.
  return /^[\t\x20-\x7e\x80-\xff]*$/.test(value)
    ? undefined
    : `The ${name} header has a character a header cannot carry, such as a curly quote or a line break.`;
}

/** "Name: value" lines for the form, from the stored JSON. */
export function headerLines(json: string | null): string {
  return Object.entries(parseHeaders(json))
    .map(([k, v]) => `${k}: ${v}`)
    .join("\n");
}

/** What the check points at, in words: the URL, "host:port", "A example.com". */
export function describeTarget(
  m: Pick<RequestColumns, "type" | "url" | "port" | "dnsType">,
): string {
  switch (m.type) {
    case "tcp":
      return `${m.url}:${m.port ?? ""}`;
    case "dns":
      return `${m.dnsType ?? "A"} ${m.url}`;
    case "certificate":
      return m.port && m.port !== 443 ? `${m.url}:${m.port}` : m.url;
    case "heartbeat":
      return "expects a ping";
    case "component":
      return "set by hand";
    default:
      return m.url;
  }
}
