import { z } from "zod";
import { withScheme } from "./address";
import { monitor, MONITOR_TYPES } from "@/db/schema";
import {
  monitorHomeChoice,
  monitorLatencyChoice,
  regionNamed,
} from "./locations";
import { normalizeVendorUrl } from "./vendor-catalog";
import {
  DEFAULT_CERTIFICATE_WARN_DAYS,
  DEFAULT_DOMAIN_WARN_DAYS,
  DNS_TYPES,
  headerLines,
  headerValueError,
  isHeaderName,
  LATENCY_TYPES,
  MAX_SLOW_THRESHOLD_MS,
  METHODS,
  parseHeaderLines,
  REMOTE_TYPES,
} from "./monitor-types";
import { allRegions } from "./regions";
import { setting } from "./settings";
import { readRegionThresholds } from "./slow-thresholds";

/**
 * Reads a monitor out of a form or an API body. The dashboard form and
 * the API accept the same fields with the same rules, so both go through
 * here; only the way the fields arrive differs.
 */

/** Where field values come from: a FormData, or a JSON object. */
export interface FieldSource {
  /** The value of one field, or null when it is missing. */
  get(name: string): string | null;
  /** What makes the body unreadable as a monitor before any field is. */
  error?: string;
}

export function fromFormData(formData: FormData): FieldSource {
  return {
    get: (name) => {
      const v = formData.get(name);
      return typeof v === "string" ? v : null;
    },
  };
}

/** JSON values become strings the way a form would send them. */
export function fromJson(body: Record<string, unknown>): FieldSource {
  return {
    get: (name) => {
      const v = body[name];
      if (v === undefined || v === null) return null;
      if (typeof v === "boolean") return v ? "on" : "";
      if (typeof v === "object") return JSON.stringify(v);
      return String(v);
    },
  };
}

const emptyToNull = (v: string) => (v.trim() === "" ? null : v.trim());

export function firstIssue(error: z.ZodError): string {
  return error.issues[0]?.message ?? "Check the form and try again.";
}

const urlSchema = z
  .string()
  .trim()
  .transform(withScheme)
  .pipe(z.url("Enter a full URL, starting with http:// or https://."))
  .refine(
    (u) => /^https?:\/\//i.test(u),
    "Only http and https URLs can be checked.",
  );

const HOSTNAME =
  /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
const IPV6 = /^[0-9a-f:]+$/i;

/** A pasted URL where a hostname goes is taken for its hostname. */
function hostOf(value: string): string {
  const trimmed = value.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed;
  try {
    return new URL(trimmed).hostname;
  } catch {
    return trimmed;
  }
}

const hostSchema = z
  .string()
  .trim()
  .transform(hostOf)
  .pipe(z.string().toLowerCase())
  .pipe(z.string().min(1, "Enter a hostname."))
  .refine(
    (h) => HOSTNAME.test(h) || IPV6.test(h),
    "Enter a hostname such as db.example.com.",
  );

const optionalInt = (min: number, max: number) =>
  z
    .string()
    .trim()
    .transform((v) => (v === "" ? null : Number(v)))
    .pipe(z.number().int().min(min).max(max).nullable());

const commonSchema = z.object({
  name: z.string().trim().min(1, "Give the monitor a name.").max(80),
  type: z.enum(MONITOR_TYPES, {
    error: `type has to be one of ${MONITOR_TYPES.join(", ")}.`,
  }),
  groupName: z.string().max(60).transform(emptyToNull),
  // Anything over the check timeout would never trip: the check is a
  // failure by then, not a slow success.
  slowThresholdMs: optionalInt(1, MAX_SLOW_THRESHOLD_MS),
});

const httpSchema = z.object({
  url: urlSchema,
  expectStatus: optionalInt(100, 599),
  method: z.enum(METHODS, {
    error: `method has to be one of ${METHODS.join(", ")}.`,
  }),
  headers: z
    .string()
    .max(4000)
    .transform((text, ctx) => {
      const parsed = parseHeaderLines(text);
      if (parsed.error !== undefined) {
        ctx.addIssue({ code: "custom", message: parsed.error });
        return z.NEVER;
      }
      return Object.keys(parsed.headers).length === 0
        ? null
        : JSON.stringify(parsed.headers);
    }),
  body: z
    .string()
    .max(10_000)
    .transform((v) => (v === "" ? null : v)),
  keyword: z.string().max(200).transform(emptyToNull),
  keywordMode: z.enum(["present", "absent"], {
    error: "keywordMode has to be present or absent.",
  }),
});

const portSchema = z
  .string()
  .trim()
  .transform((v) => (v === "" ? null : Number(v)))
  .pipe(z.number().int().min(1, "Enter a port.").max(65535));

/** The columns a monitor form fills in, whatever its type. */
export type MonitorValues = Pick<
  typeof monitor.$inferInsert,
  | "name"
  | "type"
  | "url"
  | "groupName"
  | "slowThresholdMs"
  | "expectStatus"
  | "method"
  | "headers"
  | "body"
  | "keyword"
  | "keywordMode"
  | "port"
  | "dnsType"
  | "dnsExpect"
  | "warnDays"
  | "heartbeatPeriodSeconds"
  | "heartbeatGraceSeconds"
  | "vendorUrl"
  | "vendorComponent"
  | "latencyLocations"
  | "pinnedRegion"
  | "homePlaces"
  | "slowThresholds"
  | "intervalSeconds"
>;

/** The longest a monitor's own interval can be: a day. */
export const MAX_MONITOR_INTERVAL_SECONDS = 86_400;

/**
 * A monitor's own interval as given: "" is the server's (null), else whole
 * seconds from the server's interval to a day. An interval shorter than
 * the server's would change nothing, so it is refused rather than kept.
 */
export function readMonitorInterval(
  given: string,
): { value: number | null } | { error: string } {
  const text = given.trim();
  if (text === "") return { value: null };
  const n = Number(text);
  const least = setting("checkIntervalSeconds");
  if (!Number.isInteger(n) || n < least || n > MAX_MONITOR_INTERVAL_SECONDS)
    return {
      error: `intervalSeconds has to be whole seconds from ${least}, the server's interval, to ${MAX_MONITOR_INTERVAL_SECONDS}, or empty for the server's.`,
    };
  // The server's own is no choice of the monitor's: it follows the setting.
  return { value: n === least ? null : n };
}

const str = (v: string | null) => v ?? "";

/** Stands in for a name not typed, until the address has been read. */
const UNNAMED = "unnamed";

/**
 * The name a monitor gets when none is typed: the host it checks, as the
 * form shows it in the empty field. Empty for types without an address.
 */
function nameFromAddress(values: MonitorValues): string {
  if (values.type === "http") {
    try {
      return new URL(values.url).hostname.slice(0, 80);
    } catch {
      return "";
    }
  }
  return ["tcp", "dns", "ping", "certificate", "domain"].includes(
    values.type ?? "",
  )
    ? values.url.slice(0, 80)
    : "";
}

/**
 * Reads a monitor form or an API body. A monitor with an address and no
 * name is named after its host, once the address itself has been read.
 */
export function parseMonitorForm(
  f: FieldSource,
): { values: MonitorValues; error?: undefined } | { error: string } {
  if (f.error !== undefined) return { error: f.error };
  const typedName = str(f.get("name")).trim();
  const result = parseMonitorFields({
    get: (name) => (name === "name" ? typedName || UNNAMED : f.get(name)),
  });
  if (result.error !== undefined || typedName !== "") return result;
  const name = nameFromAddress(result.values);
  if (name === "") return { error: "Give the monitor a name." };
  return { values: { ...result.values, name } };
}

/**
 * Reads a monitor form. The type decides which fields count; the rest
 * are stored as their defaults so a type change leaves nothing stale.
 */
function parseMonitorFields(
  f: FieldSource,
): { values: MonitorValues; error?: undefined } | { error: string } {
  const common = commonSchema.safeParse({
    name: f.get("name"),
    type: str(f.get("type")) || "http",
    groupName: str(f.get("groupName")),
    slowThresholdMs: str(f.get("slowThresholdMs")),
  });
  if (!common.success) return { error: firstIssue(common.error) };
  const { type } = common.data;
  const values: MonitorValues = {
    name: common.data.name,
    type,
    url: "",
    groupName: common.data.groupName,
    slowThresholdMs: LATENCY_TYPES.has(type)
      ? common.data.slowThresholdMs
      : null,
    expectStatus: null,
    method: "GET",
    headers: null,
    body: null,
    keyword: null,
    keywordMode: "present",
    port: null,
    dnsType: null,
    dnsExpect: null,
    warnDays: null,
    heartbeatPeriodSeconds: null,
    heartbeatGraceSeconds: null,
    vendorUrl: null,
    vendorComponent: null,
  };
  // Left out, the saved choice stays: the form shows it only on plans with
  // locations, and an API call may not mention it.
  const latency = f.get("latencyLocations");
  if (latency !== null && LATENCY_TYPES.has(type)) {
    const choice = monitorLatencyChoice(latency);
    if ("error" in choice) return { error: choice.error };
    values.latencyLocations = choice.value;
  }
  // Left out likewise; a type without a response time keeps none.
  const regional = readRegionThresholds((name) => f.get(name));
  if (regional.error !== undefined) return { error: regional.error };
  if (!LATENCY_TYPES.has(type)) values.slowThresholds = null;
  else if (regional.value !== undefined) values.slowThresholds = regional.value;
  // Left out likewise; "" checks from every region.
  const pinned = f.get("pinnedRegion");
  if (pinned !== null && REMOTE_TYPES.has(type)) {
    // By its key or by the name it goes by: "Office" is "office".
    const region = pinned.trim() === "" ? null : regionNamed(pinned);
    if (pinned.trim() !== "" && region === null)
      return {
        error: `pinnedRegion has to be one of ${allRegions().join(", ")}, or empty for every region.`,
      };
    values.pinnedRegion = region;
  }
  // Left out likewise; "" is the server's interval.
  const interval = f.get("intervalSeconds");
  if (interval !== null && REMOTE_TYPES.has(type)) {
    const read = readMonitorInterval(interval);
    if ("error" in read) return { error: read.error };
    values.intervalSeconds = read.value;
  }
  // Left out likewise; "" follows the page.
  const home = f.get("homePlaces");
  if (home !== null && REMOTE_TYPES.has(type)) {
    const choice = monitorHomeChoice(home);
    if ("error" in choice) return { error: choice.error };
    values.homePlaces = choice.value;
  }
  switch (type) {
    case "http": {
      const parsed = httpSchema.safeParse({
        url: f.get("url"),
        expectStatus: str(f.get("expectStatus")),
        method: str(f.get("method")).toUpperCase() || "GET",
        headers: str(f.get("headers")),
        body: str(f.get("body")),
        keyword: str(f.get("keyword")),
        keywordMode: str(f.get("keywordMode")) || "present",
      });
      if (!parsed.success) return { error: firstIssue(parsed.error) };
      Object.assign(values, parsed.data);
      return { values };
    }
    case "tcp": {
      const host = hostSchema.safeParse(f.get("host"));
      if (!host.success) return { error: firstIssue(host.error) };
      const port = portSchema.safeParse(str(f.get("port")));
      if (!port.success) return { error: "Enter a port from 1 to 65535." };
      const greeting = str(f.get("keyword")).trim();
      if (greeting.length > 200)
        return { error: "Keep the greeting text to 200 characters." };
      values.url = host.data;
      values.port = port.data;
      values.keyword = greeting === "" ? null : greeting;
      return { values };
    }
    case "dns": {
      const host = hostSchema.safeParse(f.get("host"));
      if (!host.success) return { error: firstIssue(host.error) };
      const dnsType = str(f.get("dnsType")).toUpperCase() || "A";
      if (!DNS_TYPES.includes(dnsType)) return { error: "Pick a record type." };
      const expect = str(f.get("dnsExpect")).trim();
      if (expect.length > 500)
        return { error: "Keep the expected answer to 500 characters." };
      values.url = host.data;
      values.dnsType = dnsType;
      values.dnsExpect = expect === "" ? null : expect;
      return { values };
    }
    case "ping": {
      const host = hostSchema.safeParse(f.get("host"));
      if (!host.success) return { error: firstIssue(host.error) };
      values.url = host.data;
      return { values };
    }
    case "certificate": {
      const host = hostSchema.safeParse(f.get("host"));
      if (!host.success) return { error: firstIssue(host.error) };
      const port = optionalInt(1, 65535).safeParse(str(f.get("port")));
      if (!port.success) return { error: "Enter a port from 1 to 65535." };
      const warn = optionalInt(1, 365).safeParse(str(f.get("warnDays")));
      if (!warn.success) return { error: "Warn between 1 and 365 days ahead." };
      values.url = host.data;
      values.port = port.data ?? 443;
      values.warnDays = warn.data ?? DEFAULT_CERTIFICATE_WARN_DAYS;
      return { values };
    }
    case "domain": {
      const host = hostSchema.safeParse(f.get("host"));
      if (!host.success) return { error: firstIssue(host.error) };
      if (!host.data.includes("."))
        return { error: "Enter a domain such as example.com." };
      const warn = optionalInt(1, 365).safeParse(str(f.get("warnDays")));
      if (!warn.success) return { error: "Warn between 1 and 365 days ahead." };
      values.url = host.data;
      values.warnDays = warn.data ?? DEFAULT_DOMAIN_WARN_DAYS;
      return { values };
    }
    case "heartbeat": {
      const period = optionalInt(1, 60 * 24 * 31).safeParse(
        str(f.get("periodMinutes")),
      );
      const grace = optionalInt(0, 60 * 24 * 7).safeParse(
        str(f.get("graceMinutes")),
      );
      if (!period.success || period.data === null)
        return { error: "Say how often the ping is expected, in minutes." };
      if (!grace.success) return { error: "Grace is a number of minutes." };
      values.heartbeatPeriodSeconds = period.data * 60;
      values.heartbeatGraceSeconds = (grace.data ?? 0) * 60;
      return { values };
    }
    case "component": {
      const given = str(f.get("vendorUrl")).trim();
      if (given === "") return { values };
      const vendorUrl = normalizeVendorUrl(given);
      if (vendorUrl === null)
        return {
          error:
            "Enter the vendor's status page, such as www.githubstatus.com.",
        };
      const component = str(f.get("vendorComponent")).trim();
      if (component.length > 200)
        return { error: "Keep the component name to 200 characters." };
      values.vendorUrl = vendorUrl;
      values.vendorComponent = component === "" ? null : component;
      return { values };
    }
  }
}

/** A saved monitor as the form fields that would recreate it, for merging a partial update over. */
export function monitorToFields(
  m: Pick<
    typeof monitor.$inferSelect,
    | "name"
    | "type"
    | "url"
    | "groupName"
    | "slowThresholdMs"
    | "expectStatus"
    | "method"
    | "headers"
    | "body"
    | "keyword"
    | "keywordMode"
    | "port"
    | "dnsType"
    | "dnsExpect"
    | "warnDays"
    | "heartbeatPeriodSeconds"
    | "heartbeatGraceSeconds"
    | "vendorUrl"
    | "vendorComponent"
  >,
): Record<string, string> {
  const str = (v: string | number | null) => (v === null ? "" : String(v));
  return {
    name: m.name,
    type: m.type,
    url: m.type === "http" ? m.url : "",
    host: m.type === "http" ? "" : m.url,
    groupName: str(m.groupName),
    // Rows saved before the cap are clamped, so an unrelated edit still saves.
    slowThresholdMs: str(
      m.slowThresholdMs === null
        ? null
        : Math.min(m.slowThresholdMs, MAX_SLOW_THRESHOLD_MS),
    ),
    expectStatus: str(m.expectStatus),
    method: m.method,
    headers: headerLines(m.headers),
    body: str(m.body),
    keyword: str(m.keyword),
    keywordMode: m.keywordMode,
    port: str(m.port),
    dnsType: str(m.dnsType),
    dnsExpect: str(m.dnsExpect),
    warnDays: str(m.warnDays),
    vendorUrl: str(m.vendorUrl),
    vendorComponent: str(m.vendorComponent),
    // latencyLocations, pinnedRegion and homePlaces are left out: a field not sent
    // keeps the saved choice as it is, even one naming a location since
    // retired.
    periodMinutes:
      m.heartbeatPeriodSeconds === null
        ? ""
        : String(Math.round(m.heartbeatPeriodSeconds / 60)),
    graceMinutes:
      m.heartbeatGraceSeconds === null
        ? ""
        : String(Math.round(m.heartbeatGraceSeconds / 60)),
  };
}

/**
 * A headers object as the form's "Name: value" lines. Each name and value
 * is checked on its own first, so a line break in a value cannot become a
 * header of its own.
 */
function headerObjectLines(
  headers: object,
): { text: string; error?: undefined } | { text?: undefined; error: string } {
  if (Array.isArray(headers))
    return { error: "headers has to be an object of names and values." };
  const lines: string[] = [];
  for (const [name, raw] of Object.entries(headers)) {
    if (!isHeaderName(name))
      return {
        error: `"${name}" is not a header name. Use letters, digits and hyphens.`,
      };
    if (typeof raw !== "string" && typeof raw !== "number")
      return { error: `The ${name} header's value has to be a string.` };
    const value = String(raw).trim();
    const error = headerValueError(name, value);
    if (error !== undefined) return { error };
    lines.push(`${name}: ${value}`);
  }
  return { text: lines.join("\n") };
}

/**
 * Field values from an API body laid over a saved monitor, so a PATCH
 * can send only what changes. A headers object becomes "Name: value" lines.
 */
export function fromJsonOver(
  body: Record<string, unknown>,
  base: Record<string, string>,
): FieldSource {
  const headers =
    typeof body.headers === "object" && body.headers !== null
      ? headerObjectLines(body.headers)
      : null;
  const json = fromJson({
    ...body,
    ...(headers?.text !== undefined ? { headers: headers.text } : {}),
  });
  return {
    error: headers?.error,
    get: (name) => {
      // An explicit null clears the field, the way it does on pages and
      // incidents; a field left out keeps its saved value.
      if (name in body && body[name] === null) return "";
      const given = json.get(name);
      return given !== null ? given : (base[name] ?? null);
    },
  };
}
